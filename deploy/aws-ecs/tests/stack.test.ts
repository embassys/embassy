/**
 * The security properties of the synthesized templates (D63): the database
 * is private, in isolated subnets, TLS-only, encrypted and protected; the
 * server runs as its own role and gets every secret from Secrets Manager;
 * the load balancer serves HTTPS only behind WAF.
 */
import { readFileSync } from 'node:fs';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { describe, expect, test } from 'vite-plus/test';
import { buildApp } from '../src/app.ts';
import { parseConfig, type EmbassyConfig } from '../src/config.ts';
import { ADMIN_USER, APP_ROLE, RDS_CA_BUNDLE } from '../src/embassy-stack.ts';
import { COUNT_ONLY } from '../src/firewall.ts';

const example = JSON.parse(
  readFileSync(new URL('../embassy.config.example.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

function config(overrides: Record<string, unknown> = {}): EmbassyConfig {
  return parseConfig({ ...example, ...overrides });
}

type Resource = { Type: string; Properties?: Record<string, unknown>; [key: string]: unknown };

function resources(template: Template, type: string): Resource[] {
  return Object.values(template.findResources(type)) as Resource[];
}

const ARN = 'arn:aws:acm:eu-north-1:123456789012:certificate/0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b';
const built = buildApp(config({ certificateArn: ARN, account: '123456789012' }));
const template = Template.fromStack(built.embassy);
const text = JSON.stringify(template.toJSON());

describe('database', () => {
  test('is not public, sits in the isolated subnets and requires TLS', () => {
    template.hasResourceProperties('AWS::RDS::DBInstance', {
      PubliclyAccessible: false,
      StorageEncrypted: true,
      KmsKeyId: Match.anyValue(),
      DeletionProtection: true,
      BackupRetentionPeriod: 14,
      CACertificateIdentifier: 'rds-ca-rsa2048-g1',
      Engine: 'postgres',
    });
    template.hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: 'Snapshot',
      UpdateReplacePolicy: 'Snapshot',
    });
    template.hasResourceProperties('AWS::RDS::DBParameterGroup', {
      Parameters: Match.objectLike({ 'rds.force_ssl': '1', ssl_min_protocol_version: 'TLSv1.2' }),
    });

    // The subnet group's subnets are the ones whose route table has no route out.
    const [group] = resources(template, 'AWS::RDS::DBSubnetGroup');
    const subnetIds = (group!.Properties!.SubnetIds as { Ref: string }[]).map((ref) => ref.Ref);
    expect(subnetIds).toHaveLength(2);
    const json = template.toJSON() as { Resources: Record<string, Resource> };
    for (const id of subnetIds) {
      expect(json.Resources[id]!.Properties!.MapPublicIpOnLaunch).toBe(false);
      const association = Object.values(json.Resources).find(
        (r) =>
          r.Type === 'AWS::EC2::SubnetRouteTableAssociation' &&
          (r.Properties!.SubnetId as { Ref: string }).Ref === id,
      )!;
      const table = (association.Properties!.RouteTableId as { Ref: string }).Ref;
      const routes = Object.values(json.Resources).filter(
        (r) =>
          r.Type === 'AWS::EC2::Route' &&
          (r.Properties!.RouteTableId as { Ref: string }).Ref === table,
      );
      expect(routes, `${id} has no route out`).toEqual([]);
    }
  });

  test('admits only the server tasks', () => {
    const groups = template.findResources('AWS::EC2::SecurityGroup', {
      Properties: { GroupDescription: 'Embassy database: the server tasks only' },
    });
    const [database] = Object.keys(groups);
    expect(database).toBeDefined();
    const ingress = [
      ...resources(template, 'AWS::EC2::SecurityGroupIngress').map((r) => r.Properties!),
      ...(((groups[database!] as Resource).Properties!.SecurityGroupIngress as Record<
        string,
        unknown
      >[]) ?? []),
    ].filter((rule) => JSON.stringify(rule.GroupId ?? {}).includes(database!) || !rule.GroupId);
    expect(ingress.length).toBeGreaterThan(0);
    for (const rule of ingress) {
      expect(rule.CidrIp).toBeUndefined();
      expect(rule.SourceSecurityGroupId).toBeDefined();
      expect(rule.FromPort).toBe(5432);
    }
  });

  test('the deletion protection setting reaches the database and the load balancer', () => {
    const off = Template.fromStack(
      buildApp(
        config({
          certificateArn: ARN,
          database: { ...(example.database as object), deletionProtection: false },
        }),
      ).embassy,
    );
    off.hasResourceProperties('AWS::RDS::DBInstance', { DeletionProtection: false });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([
        { Key: 'deletion_protection.enabled', Value: 'true' },
      ]),
    });
    expect(built.embassy.terminationProtection).toBe(true);
  });
});

const json = template.toJSON() as { Resources: Record<string, Resource> };

function taskDefinition(family: string) {
  const [task] = resources(template, 'AWS::ECS::TaskDefinition').filter(
    (r) => r.Properties!.Family === family,
  );
  const containers = task!.Properties!.ContainerDefinitions as Record<string, unknown>[];
  return {
    task: task!,
    containers,
    container: (name: string) => containers.find((c) => c.Name === name)!,
  };
}

/** The logical IDs that hold the database owner's password: its secret and the attachment ECS reads. */
const ownerSecretIds = Object.entries(json.Resources)
  .filter(
    ([, r]) =>
      (r.Type === 'AWS::SecretsManager::Secret' &&
        JSON.stringify(r.Properties!.GenerateSecretString ?? {}).includes(ADMIN_USER)) ||
      r.Type === 'AWS::SecretsManager::SecretTargetAttachment',
  )
  .map(([id]) => id);

/** The policies attached to the role a task definition names. */
function policiesOf(task: Resource, property: 'TaskRoleArn' | 'ExecutionRoleArn'): Resource[] {
  const role = (task.Properties![property] as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0]!;
  return resources(template, 'AWS::IAM::Policy').filter((p) =>
    (p.Properties!.Roles as { Ref: string }[]).some((r) => r.Ref === role),
  );
}

describe('server', () => {
  const { task: serverTask, containers, container } = taskDefinition('embassy');

  test('runs on ARM64 Fargate from the ECR repository', () => {
    expect(serverTask!.Properties!.RuntimePlatform).toEqual({
      CpuArchitecture: 'ARM64',
      OperatingSystemFamily: 'LINUX',
    });
    expect(serverTask!.Properties!.RequiresCompatibilities).toEqual(['FARGATE']);
    expect(JSON.stringify(container('server').Image)).toContain('embassy:v1');
  });

  test('connects as its own role with TLS checked against the RDS certificate authorities', () => {
    const env = container('server').Environment as { Name: string; Value: unknown }[];
    const url = JSON.stringify(env.find((e) => e.Name === 'DATABASE_URL')!.Value);
    expect(url).toContain(`postgres://${APP_ROLE}@`);
    expect(url).toContain(`sslmode=verify-full&sslrootcert=${RDS_CA_BUNDLE}`);
    expect(url).not.toContain(ADMIN_USER);
    expect(containers.map((c) => c.Name)).toEqual(['server']);
  });

  test("never names the database owner's secret, nor can its roles read it", () => {
    expect(ownerSecretIds.length).toBeGreaterThanOrEqual(2);
    const definition = JSON.stringify(serverTask);
    const policies = JSON.stringify([
      ...policiesOf(serverTask, 'ExecutionRoleArn'),
      ...policiesOf(serverTask, 'TaskRoleArn'),
    ]);
    for (const id of ownerSecretIds) {
      expect(definition).not.toContain(id);
      expect(policies).not.toContain(id);
    }
    expect(definition).not.toContain(ADMIN_USER);
  });

  test('gets every secret from Secrets Manager, none in plain variables', () => {
    const secretNames = (name: string) =>
      (container(name).Secrets as { Name: string; ValueFrom: unknown }[]).map((s) => s.Name);
    expect(secretNames('server').sort()).toEqual(['EMBASSY_SECRET', 'PGPASSWORD']);
    const all = [...containers, ...taskDefinition('embassy-setup').containers];
    for (const c of all) {
      for (const { Name } of (c.Environment as { Name: string }[]) ?? [])
        expect(Name).not.toMatch(/SECRET|PASSWORD|TOKEN|KEY/);
    }
    // Each names a secret of this stack (by ARN, with a JSON key where one is picked).
    for (const c of all)
      for (const s of c.Secrets as { ValueFrom: unknown }[]) {
        const [id] = JSON.stringify(s.ValueFrom).match(/(?<="Ref":")[^"]+/) ?? [];
        expect(json.Resources[id!]?.Type, JSON.stringify(s.ValueFrom)).toBe(
          'AWS::SecretsManager::Secret',
        );
      }
    // Generated by Secrets Manager, encrypted with the stack's key, never written in the template.
    const secrets = resources(template, 'AWS::SecretsManager::Secret');
    expect(secrets).toHaveLength(3);
    for (const secret of secrets) {
      expect(secret.Properties!.GenerateSecretString).toBeDefined();
      expect(secret.Properties!.SecretString).toBeUndefined();
      expect(secret.Properties!.KmsKeyId).toBeDefined();
    }
    template.hasResource('AWS::SecretsManager::Secret', {
      Properties: { GenerateSecretString: Match.objectLike({ GenerateStringKey: 'current' }) },
      DeletionPolicy: 'Retain',
    });
  });

  test('the previous secret is passed only while rotating', () => {
    const rotating = Template.fromStack(
      buildApp(config({ certificateArn: ARN, secretRotation: true })).embassy,
    );
    expect(JSON.stringify(rotating.toJSON())).toContain('EMBASSY_SECRET_PREVIOUS');
    expect(text).not.toContain('EMBASSY_SECRET_PREVIOUS');
  });

  test('its role calls no AWS API, and only the execution role reads the secrets', () => {
    const roleRef = (serverTask!.Properties!.TaskRoleArn as { 'Fn::GetAtt': string[] })[
      'Fn::GetAtt'
    ][0];
    const policies = resources(template, 'AWS::IAM::Policy').filter((p) =>
      JSON.stringify(p.Properties!.Roles).includes(roleRef!),
    );
    expect(policies).toEqual([]);
  });

  test('tasks admit only the load balancer and have read-only file systems', () => {
    for (const c of containers) expect(c.ReadonlyRootFilesystem).toBe(true);
    const ingress = resources(template, 'AWS::EC2::SecurityGroupIngress').map((r) => r.Properties!);
    const toServer = ingress.filter((rule) => rule.FromPort === 3000);
    expect(toServer).toHaveLength(1);
    expect(toServer[0]!.SourceSecurityGroupId).toBeDefined();
    expect(toServer[0]!.CidrIp).toBeUndefined();
  });

  test('without a NAT gateway the tasks run in public subnets with addresses; with one, in private subnets', () => {
    template.hasResourceProperties('AWS::ECS::Service', {
      NetworkConfiguration: {
        AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: 'ENABLED' }),
      },
      DeploymentConfiguration: Match.objectLike({
        DeploymentCircuitBreaker: { Enable: true, Rollback: true },
      }),
    });
    template.resourceCountIs('AWS::EC2::NatGateway', 0);
    const withNat = Template.fromStack(
      buildApp(config({ certificateArn: ARN, network: { natGateways: 1 } })).embassy,
    );
    withNat.resourceCountIs('AWS::EC2::NatGateway', 1);
    withNat.hasResourceProperties('AWS::ECS::Service', {
      NetworkConfiguration: {
        AwsvpcConfiguration: Match.objectLike({ AssignPublicIp: 'DISABLED' }),
      },
    });
  });
});

describe('database setup', () => {
  const { task, containers, container } = taskDefinition('embassy-setup');

  test('is a one-off task of its own that connects as the owner with verified TLS', () => {
    expect(containers.map((c) => c.Name)).toEqual(['setup']);
    expect(container('setup').Command).toEqual(['node', 'server.mjs', 'setup-database']);
    expect(container('setup').ReadonlyRootFilesystem).toBe(true);
    const env = JSON.stringify(container('setup').Environment);
    expect(env).toContain(`postgres://${ADMIN_USER}@`);
    expect(env).toContain(`sslmode=verify-full&sslrootcert=${RDS_CA_BUNDLE}`);
    expect((container('setup').Secrets as { Name: string }[]).map((s) => s.Name).sort()).toEqual([
      'EMBASSY_APP_ROLE_PASSWORD',
      'PGPASSWORD',
    ]);
    // Only its execution role reads the owner's secret; its task role calls no AWS API.
    const execution = JSON.stringify(policiesOf(task, 'ExecutionRoleArn'));
    expect(ownerSecretIds.some((id) => execution.includes(id))).toBe(true);
    expect(policiesOf(task, 'TaskRoleArn')).toEqual([]);
    for (const other of resources(template, 'AWS::ECS::TaskDefinition').filter((t) => t !== task))
      for (const id of ownerSecretIds) expect(JSON.stringify(other)).not.toContain(id);
  });

  test('runs on every new image before the service updates, and a failure fails the deploy', () => {
    const [trigger] = Object.entries(json.Resources).filter(
      ([, r]) => r.Type === 'Custom::Trigger',
    );
    expect(trigger).toBeDefined();
    const [triggerId, triggerResource] = trigger!;
    expect(triggerResource.Properties!.InvocationType).toBe('RequestResponse');
    const service = Object.values(json.Resources).find((r) => r.Type === 'AWS::ECS::Service')!;
    expect(service.DependsOn).toContain(triggerId);
    // The trigger calls a version of the runner, which changes with the image tag.
    template.hasResourceProperties('AWS::Lambda::Function', {
      Runtime: 'nodejs24.x',
      Handler: 'index.handler',
      Timeout: 900,
      Environment: {
        Variables: Match.objectLike({ IMAGE_TAG: 'v1', ASSIGN_PUBLIC_IP: 'ENABLED' }),
      },
    });
    const next = Template.fromStack(
      buildApp(config({ certificateArn: ARN, imageTag: 'v2' })).embassy,
    ).toJSON() as { Resources: Record<string, Resource> };
    const versions = (all: Record<string, Resource>) =>
      Object.keys(all).filter((id) => all[id]!.Type === 'AWS::Lambda::Version');
    expect(versions(json.Resources)).toHaveLength(1);
    expect(versions(next.Resources)).not.toEqual(versions(json.Resources));
  });

  test('the runner may only start the setup task, follow it and pass its roles', () => {
    const runner = Object.values(json.Resources).find(
      (r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r).includes('IMAGE_TAG'),
    )!;
    const role = (runner.Properties!.Role as { 'Fn::GetAtt': string[] })['Fn::GetAtt'][0]!;
    const statements = resources(template, 'AWS::IAM::Policy')
      .filter((p) => (p.Properties!.Roles as { Ref: string }[]).some((r) => r.Ref === role))
      .flatMap(
        (p) => (p.Properties!.PolicyDocument as { Statement: Record<string, unknown>[] }).Statement,
      );
    expect(statements.flatMap((s) => s.Action as string | string[]).sort()).toEqual([
      'ecs:DescribeTasks',
      'ecs:RunTask',
      'ecs:StopTask',
      'iam:PassRole',
    ]);
    const run = statements.find((s) => s.Action === 'ecs:RunTask')!;
    expect(JSON.stringify(run.Resource)).toContain('SetupTask');
    expect(run.Condition).toBeDefined();
  });

  test('the database admits the server and the setup only', () => {
    const rules = resources(template, 'AWS::EC2::SecurityGroupIngress')
      .map((r) => r.Properties!)
      .filter((rule) => rule.FromPort === 5432);
    expect(rules).toHaveLength(2);
    const sources = JSON.stringify(rules.map((r) => r.SourceSecurityGroupId));
    expect(sources).toContain('ServerSecurityGroup');
    expect(sources).toContain('SetupSecurityGroup');
  });
});

describe('load balancer', () => {
  test('serves HTTPS with a modern policy, the configured certificate and the domain only', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Protocol: 'HTTPS',
      Port: 443,
      SslPolicy: 'ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09',
      Certificates: [{ CertificateArn: ARN }],
      DefaultActions: [Match.objectLike({ Type: 'fixed-response' })],
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', {
      Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['embassy.example.com'] } }],
      Actions: [Match.objectLike({ Type: 'forward' })],
    });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      Scheme: 'internet-facing',
      LoadBalancerAttributes: Match.arrayWith([
        { Key: 'routing.http.drop_invalid_header_fields.enabled', Value: 'true' },
      ]),
    });
  });

  test('HTTP only redirects to HTTPS', () => {
    const listeners = resources(template, 'AWS::ElasticLoadBalancingV2::Listener');
    expect(listeners).toHaveLength(2);
    const http = listeners.find((l) => l.Properties!.Protocol === 'HTTP')!;
    expect(http.Properties!.DefaultActions).toEqual([
      {
        Type: 'redirect',
        RedirectConfig: { Protocol: 'HTTPS', Port: '443', StatusCode: 'HTTP_301' },
      },
    ]);
    // Nothing forwards plain HTTP to the server.
    for (const rule of resources(template, 'AWS::ElasticLoadBalancingV2::ListenerRule'))
      expect(JSON.stringify(rule.Properties!.ListenerArn)).toContain('Https');
  });

  test('checks that the server started, at /started (D247)', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/started',
      Port: 3000,
      TargetType: 'ip',
    });
  });

  test('has WAF with AWS managed rules and a limit per address attached', () => {
    template.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL',
      DefaultAction: { Allow: {} },
      Rules: Match.arrayWith([
        Match.objectLike({
          Name: 'RequestsPerAddress',
          Action: { Block: {} },
          Statement: {
            RateBasedStatement: Match.objectLike({ Limit: 1500, AggregateKeyType: 'IP' }),
          },
        }),
        Match.objectLike({ Name: 'AWSManagedRulesAmazonIpReputationList' }),
        Match.objectLike({
          Name: 'AWSManagedRulesCommonRuleSet',
          Statement: {
            ManagedRuleGroupStatement: Match.objectLike({
              RuleActionOverrides: COUNT_ONLY.map((name) => ({
                Name: name,
                ActionToUse: { Count: {} },
              })),
            }),
          },
        }),
        Match.objectLike({ Name: 'AWSManagedRulesKnownBadInputsRuleSet' }),
      ]),
    });
    const [association] = resources(template, 'AWS::WAFv2::WebACLAssociation');
    expect(JSON.stringify(association!.Properties!.ResourceArn)).toContain('LoadBalancer');
  });
});

describe('operations', () => {
  test('the hourly job is an ECS task that EventBridge Scheduler starts', () => {
    template.hasResourceProperties('AWS::Scheduler::Schedule', {
      ScheduleExpression: 'rate(1 hour)',
      Target: Match.objectLike({
        EcsParameters: Match.objectLike({ LaunchType: 'FARGATE' }),
      }),
    });
    template.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Family: 'embassy-jobs',
      ContainerDefinitions: [
        Match.objectLike({
          Command: ['node', 'server.mjs', 'run-jobs'],
          Environment: [
            { Name: 'EMBASSY_JOBS_URL', Value: 'https://embassy.example.com/jobs/run' },
          ],
        }),
      ],
    });
  });

  test('logs are encrypted and kept as configured; alarms go to an encrypted topic', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', {
      LogGroupName: '/embassy/embassy',
      RetentionInDays: 30,
      KmsKeyId: Match.anyValue(),
    });
    template.hasResourceProperties('AWS::SNS::Topic', { KmsMasterKeyId: Match.anyValue() });
    template.hasResourceProperties('AWS::SNS::Subscription', {
      Protocol: 'email',
      Endpoint: 'ops@example.com',
    });
    expect(resources(template, 'AWS::CloudWatch::Alarm').length).toBeGreaterThanOrEqual(8);
    template.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
  });

  test('AWS Backup and the GitHub deploy role are added only when configured', () => {
    template.resourceCountIs('AWS::Backup::BackupPlan', 0);
    Template.fromStack(built.registry).resourceCountIs('AWS::IAM::Role', 0);
    const full = buildApp(
      config({
        certificateArn: ARN,
        backup: { retentionDays: 35 },
        github: { repository: 'embassys/embassy', environment: 'production' },
      }),
    );
    const embassy = Template.fromStack(full.embassy);
    embassy.resourceCountIs('AWS::Backup::BackupPlan', 1);
    embassy.hasResourceProperties('AWS::Backup::BackupVault', {
      EncryptionKeyArn: Match.anyValue(),
    });
    const registry = Template.fromStack(full.registry);
    registry.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:embassys/embassy:environment:production',
              },
            },
          }),
        ],
      },
    });
  });

  test('the repository keeps tags immutable and scans images', () => {
    Template.fromStack(built.registry).hasResourceProperties('AWS::ECR::Repository', {
      RepositoryName: 'embassy',
      ImageTagMutability: 'IMMUTABLE',
      ImageScanningConfiguration: { ScanOnPush: true },
    });
  });
});

describe('certificate and configuration', () => {
  test('without a certificate ARN a DNS-validated certificate stack is added', () => {
    const app = buildApp(config());
    expect(app.certificate).toBeDefined();
    Template.fromStack(app.certificate!).hasResourceProperties(
      'AWS::CertificateManager::Certificate',
      {
        DomainName: 'embassy.example.com',
        ValidationMethod: 'DNS',
      },
    );
    expect(built.certificate).toBeUndefined();
  });

  test('a Route 53 zone validates the certificate and gets the address record', () => {
    const app = buildApp(config({ hostedZone: { id: 'Z123EXAMPLE', name: 'example.com' } }));
    Template.fromStack(app.certificate!).hasResourceProperties(
      'AWS::CertificateManager::Certificate',
      {
        DomainValidationOptions: [
          { DomainName: 'embassy.example.com', HostedZoneId: 'Z123EXAMPLE' },
        ],
      },
    );
    Template.fromStack(app.embassy).hasResourceProperties('AWS::Route53::RecordSet', {
      Name: 'embassy.example.com.',
      Type: 'A',
    });
  });

  test('settings that would put a secret or a reserved variable in the environment are refused', () => {
    for (const environment of [
      { EMBASSY_SECRET: 'x' },
      { DATABASE_URL: 'x' },
      { PGPASSWORD: 'x' },
      { PORT: '1' },
    ])
      expect(() => config({ environment })).toThrow('may not set');
    expect(() => config({ availabilityZones: ['us-east-1a', 'us-east-1b'] })).toThrow('not in');
    expect(() => config({ logRetentionDays: 31 })).toThrow('must be one of');
    expect(() => config({ extra: true })).toThrow();
    expect(config({ environment: { LOG_LEVEL: 'debug' } }).environment).toEqual({
      LOG_LEVEL: 'debug',
    });
  });

  test('headless runs every setting from the environment, secrets from Secrets Manager', () => {
    const secret = 'arn:aws:secretsmanager:eu-north-1:123456789012:secret:embassy/headless-AbC123';
    const headless = buildApp(
      config({
        certificateArn: ARN,
        account: '123456789012',
        headless: {
          environment: {
            EMBASSY_OIDC_LABEL: 'Acme',
            EMBASSY_OIDC_ISSUER: 'https://auth.example.com',
          },
          secrets: {
            EMBASSY_OIDC_CLIENT_SECRET: { arn: secret, field: 'oidc' },
            EMBASSY_CENTRAL_API_KEY: { arn: secret, field: 'central' },
          },
        },
      }),
    );
    const server = Template.fromStack(headless.embassy).toJSON() as {
      Resources: Record<string, Resource>;
    };
    const definition = Object.values(server.Resources).find(
      (r) =>
        r.Type === 'AWS::ECS::TaskDefinition' &&
        JSON.stringify(r.Properties).includes('"Name":"server"'),
    )!;
    const container = (
      definition.Properties!.ContainerDefinitions as {
        Environment: { Name: string; Value: string }[];
        Secrets: { Name: string; ValueFrom: unknown }[];
      }[]
    )[0]!;
    const env = Object.fromEntries(container.Environment.map((e) => [e.Name, e.Value]));
    expect(env).toMatchObject({
      EMBASSY_HEADLESS: '1',
      EMBASSY_PUBLIC_URL: `https://${example.domain as string}`,
      EMBASSY_OIDC_LABEL: 'Acme',
    });
    expect(JSON.stringify(container.Environment)).not.toContain('SECRET"');
    const secrets = Object.fromEntries(container.Secrets.map((e) => [e.Name, e.ValueFrom]));
    expect(secrets.EMBASSY_OIDC_CLIENT_SECRET).toBe(`${secret}:oidc::`);
    expect(secrets.EMBASSY_CENTRAL_API_KEY).toBe(`${secret}:central::`);
    for (const environment of [
      { EMBASSY_OIDC_CLIENT_SECRET: 'x' },
      { EMBASSY_SECRET: 'x' },
      { EMBASSY_HEADLESS: '0' },
    ])
      expect(() => config({ headless: { environment } })).toThrow('may not set');
    expect(() =>
      config({ headless: { secrets: { EMBASSY_CENTRAL_API_KEY: { arn: 'nope' } } } }),
    ).toThrow();
    // Without it, nothing headless reaches the server.
    expect(text).not.toContain('EMBASSY_HEADLESS');
  });

  test('no template holds a secret value or a password', () => {
    for (const stack of [built.registry, built.embassy]) {
      const json = JSON.stringify(Template.fromStack(stack).toJSON());
      expect(json).not.toMatch(/MasterUserPassword"\s*:\s*"/);
      expect(json).not.toMatch(/"SecretString"/);
    }
    expect(text).toContain('MasterUserPassword');
    expect(text).toMatch(/resolve:secretsmanager/);
  });
});

describe('optional request logs and account baseline', () => {
  test('access logs are off by default, and on go to an encrypted, private bucket kept as configured', () => {
    template.resourceCountIs('AWS::S3::Bucket', 0);
    const on = Template.fromStack(
      buildApp(config({ certificateArn: ARN, accessLogDays: 14 })).embassy,
    );
    on.hasResourceProperties('AWS::S3::Bucket', {
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } },
        ],
      },
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      LifecycleConfiguration: {
        Rules: [Match.objectLike({ ExpirationInDays: 14, Status: 'Enabled' })],
      },
    });
    on.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([{ Key: 'access_logs.s3.enabled', Value: 'true' }]),
    });
    expect(() => config({ accessLogDays: 400 })).toThrow();
  });

  test('the baseline stack is added only when configured', () => {
    expect(built.baseline).toBeUndefined();
    expect(built.budget).toBeUndefined();
    expect(() => config({ alarmEmail: undefined, baseline: { monthlyBudgetUsd: 150 } })).toThrow(
      'budgetEmail',
    );
  });

  test('the baseline has an encrypted, validated trail, GuardDuty, Access Analyzer, a budget and alarms to the topic', () => {
    const app = buildApp(config({ certificateArn: ARN, baseline: { monthlyBudgetUsd: 150 } }));
    const baseline = Template.fromStack(app.baseline!);
    baseline.hasResourceProperties('AWS::CloudTrail::Trail', {
      IsMultiRegionTrail: true,
      IncludeGlobalServiceEvents: true,
      EnableLogFileValidation: true,
      KMSKeyId: Match.anyValue(),
      IsLogging: true,
    });
    baseline.hasResourceProperties('AWS::KMS::Key', { EnableKeyRotation: true });
    baseline.hasResourceProperties('AWS::S3::Bucket', {
      PublicAccessBlockConfiguration: Match.objectLike({ BlockPublicAcls: true }),
    });
    baseline.hasResourceProperties('AWS::GuardDuty::Detector', { Enable: true });
    baseline.hasResourceProperties('AWS::AccessAnalyzer::Analyzer', { Type: 'ACCOUNT' });
    const budget = Template.fromStack(app.budget!);
    expect(app.budget!.region).toBe('us-east-1');
    budget.hasResourceProperties('AWS::Budgets::Budget', {
      Budget: Match.objectLike({ BudgetLimit: { Amount: 150, Unit: 'USD' }, TimeUnit: 'MONTHLY' }),
      NotificationsWithSubscribers: Match.arrayWith([
        Match.objectLike({
          Subscribers: [{ SubscriptionType: 'EMAIL', Address: 'ops@example.com' }],
        }),
      ]),
    });
    const rules = Object.values(baseline.findResources('AWS::Events::Rule')) as Resource[];
    expect(rules.map((r) => String(r.Properties!.Name)).sort((a, b) => a.localeCompare(b))).toEqual(
      [
        'embassy-AccessAnalyzerFinding',
        'embassy-GuardDutyFinding',
        'embassy-RootActivity',
        'embassy-TrailChanged',
      ],
    );
    // Each goes to the server stack's alarm topic.
    for (const rule of rules)
      expect(JSON.stringify(rule.Properties!.Targets)).toMatch(/Alarms|ImportValue/);
  });
});
