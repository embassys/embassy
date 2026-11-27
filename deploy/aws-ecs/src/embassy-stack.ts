/**
 * `<name>`: everything that runs the server in one account and region (D63).
 *
 * - A VPC with public subnets for the load balancer and the tasks and
 *   isolated subnets, with no route out, for the database. No NAT gateway
 *   unless `network.natGateways` asks for one; then the tasks run in private
 *   subnets behind it.
 * - RDS PostgreSQL in the isolated subnets: not public, TLS required
 *   (`rds.force_ssl`), encrypted with the stack's KMS key, backed up, and
 *   protected from deletion unless turned off.
 * - The server as an ECS Fargate service (ARM64) running the repository's
 *   Docker image from ECR, behind an internet-facing load balancer that
 *   serves HTTPS only for the configured domain, with AWS WAF in front.
 * - Before the service updates, each deploy that changes the image runs a
 *   one-off `setup` task, `node server.mjs setup-database`, as the database's
 *   owner: the migrations, under their advisory lock, and the server's own
 *   role, which may only read and write rows. A Lambda function behind a CDK
 *   trigger starts it and fails the deploy unless it exits with 0. Only that
 *   task's execution role can read the owner's secret; the server's task
 *   definition does not name it. The server runs as its own role, so it
 *   cannot drop the trigger that keeps the audit trail append-only. Both
 *   connect with TLS checked against AWS's RDS certificate authorities
 *   (`sslrootcert`, in the image) and the host name.
 * - `EMBASSY_SECRET` is generated in Secrets Manager and reaches the server
 *   only as an ECS secret; the database passwords likewise.
 * - The hourly job (D30) as an ECS task started by EventBridge Scheduler.
 * - Logs, alarms to an SNS topic, and optionally AWS Backup.
 */
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as backup from 'aws-cdk-lib/aws-backup';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as rds from 'aws-cdk-lib/aws-rds';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as scheduler from 'aws-cdk-lib/aws-scheduler';
import * as schedulerTargets from 'aws-cdk-lib/aws-scheduler-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as triggers from 'aws-cdk-lib/triggers';
import type { Construct } from 'constructs';
import type { EmbassyConfig } from './config.ts';
import { Firewall } from './firewall.ts';
import { Monitoring } from './monitoring.ts';
import { setupRunnerCode } from './runner-code.ts';
import { SETUP_CONTAINER } from './setup-runner.ts';

/** The port the server listens on in its container. */
export const SERVER_PORT = 3000;
/** The database, its owner (RDS's master user) and the server's own role. */
export const DATABASE_NAME = 'embassy';
export const ADMIN_USER = 'embassy_admin';
export const APP_ROLE = 'embassy_app';
/** Where the image keeps AWS's RDS certificate authorities (see the Dockerfile). */
export const RDS_CA_BUNDLE = '/app/certs/rds-global-bundle.pem';

const ARM64 = {
  cpuArchitecture: ecs.CpuArchitecture.ARM64,
  operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
};

export interface EmbassyStackProps extends StackProps {
  config: EmbassyConfig;
  /** The certificate stack's; without it, `certificateArn`'s. */
  certificate?: acm.ICertificate;
}

export class EmbassyStack extends Stack {
  /** Where every alarm goes; the baseline stack sends its findings here too. */
  readonly alarms: sns.Topic;

  constructor(scope: Construct, id: string, { config, certificate, ...props }: EmbassyStackProps) {
    super(scope, id, props);
    const { name } = config;
    if (!certificate && !config.certificateArn)
      throw new Error('Name a certificate: certificateArn, or the certificate stack.');
    const served =
      certificate ??
      acm.Certificate.fromCertificateArn(this, 'Certificate', config.certificateArn!);

    // One key for what the stack keeps: the database, secrets, logs and alarms.
    const key = new kms.Key(this, 'Key', {
      alias: `alias/${name}`,
      description: `Embassy ${name}: database, secrets, logs and alarms`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'CloudWatchLogs',
        principals: [new iam.ServicePrincipal(`logs.${this.region}.amazonaws.com`)],
        actions: [
          'kms:Encrypt*',
          'kms:Decrypt*',
          'kms:ReEncrypt*',
          'kms:GenerateDataKey*',
          'kms:Describe*',
        ],
        resources: ['*'],
        conditions: {
          ArnLike: {
            'kms:EncryptionContext:aws:logs:arn': `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:*`,
          },
        },
      }),
    );
    key.addToResourcePolicy(
      new iam.PolicyStatement({
        sid: 'AlarmsAndEventsToTheTopic',
        principals: [
          new iam.ServicePrincipal('cloudwatch.amazonaws.com'),
          new iam.ServicePrincipal('events.amazonaws.com'),
        ],
        actions: ['kms:Decrypt', 'kms:GenerateDataKey*'],
        resources: ['*'],
      }),
    );

    // Network.
    const nat = config.network.natGateways;
    const vpc = new ec2.Vpc(this, 'Vpc', {
      vpcName: name,
      ipAddresses: ec2.IpAddresses.cidr(config.network.cidr),
      availabilityZones: config.availabilityZones,
      natGateways: nat,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        ...(nat > 0
          ? [{ name: 'app', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 24 }]
          : []),
        { name: 'data', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    const taskSubnets: ec2.SubnetSelection = {
      subnetType: nat > 0 ? ec2.SubnetType.PRIVATE_WITH_EGRESS : ec2.SubnetType.PUBLIC,
    };
    const assignPublicIp = nat === 0;

    const loadBalancerGroup = new ec2.SecurityGroup(this, 'LoadBalancerSecurityGroup', {
      vpc,
      description: 'Embassy load balancer: HTTPS, and HTTP that redirects to it',
      allowAllOutbound: false,
    });
    loadBalancerGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    loadBalancerGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP, redirected');
    const serverGroup = new ec2.SecurityGroup(this, 'ServerSecurityGroup', {
      vpc,
      description: 'Embassy server tasks: the load balancer only; out to HTTPS and the database',
      allowAllOutbound: false,
    });
    serverGroup.addIngressRule(
      loadBalancerGroup,
      ec2.Port.tcp(SERVER_PORT),
      'From the load balancer',
    );
    loadBalancerGroup.addEgressRule(serverGroup, ec2.Port.tcp(SERVER_PORT), 'To the server');
    // Google, central, ECR, Secrets Manager and CloudWatch Logs are all HTTPS.
    serverGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS out');
    const databaseGroup = new ec2.SecurityGroup(this, 'DatabaseSecurityGroup', {
      vpc,
      description: 'Embassy database: the server tasks only',
      allowAllOutbound: false,
    });
    databaseGroup.addIngressRule(serverGroup, ec2.Port.tcp(5432), 'PostgreSQL from the server');
    serverGroup.addEgressRule(databaseGroup, ec2.Port.tcp(5432), 'To the database');
    const jobsGroup = new ec2.SecurityGroup(this, 'JobsSecurityGroup', {
      vpc,
      description: 'Embassy hourly job: HTTPS out only',
      allowAllOutbound: false,
    });
    jobsGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS out');
    const setupGroup = new ec2.SecurityGroup(this, 'SetupSecurityGroup', {
      vpc,
      description: 'Embassy database setup: out to HTTPS and the database only',
      allowAllOutbound: false,
    });
    // ECR, Secrets Manager and CloudWatch Logs.
    setupGroup.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS out');
    setupGroup.addEgressRule(databaseGroup, ec2.Port.tcp(5432), 'To the database');
    databaseGroup.addIngressRule(setupGroup, ec2.Port.tcp(5432), 'PostgreSQL from the setup');

    // Database.
    const version =
      config.database.postgresVersion === '16'
        ? rds.PostgresEngineVersion.VER_16
        : rds.PostgresEngineVersion.VER_17;
    const engine = rds.DatabaseInstanceEngine.postgres({ version });
    const parameters = new rds.ParameterGroup(this, 'DatabaseParameters', {
      engine,
      description: 'Embassy: TLS only, SCRAM passwords',
      parameters: {
        'rds.force_ssl': '1',
        ssl_min_protocol_version: 'TLSv1.2',
        password_encryption: 'scram-sha-256',
      },
    });
    // Kept with the database's final snapshot: a restored snapshot keeps this user's password.
    const adminSecret = new rds.DatabaseSecret(this, 'DatabaseAdminSecret', {
      username: ADMIN_USER,
      encryptionKey: key,
    });
    adminSecret.applyRemovalPolicy(RemovalPolicy.RETAIN);
    const instanceIdentifier = name;
    const databaseLogs = new logs.LogGroup(this, 'DatabaseLogs', {
      logGroupName: `/aws/rds/instance/${instanceIdentifier}/postgresql`,
      retention: config.logRetentionDays as logs.RetentionDays,
      encryptionKey: key,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const database = new rds.DatabaseInstance(this, 'Database', {
      instanceIdentifier,
      engine,
      instanceType: new ec2.InstanceType(config.database.instanceType),
      vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [databaseGroup],
      publiclyAccessible: false,
      credentials: rds.Credentials.fromSecret(adminSecret),
      databaseName: DATABASE_NAME,
      parameterGroup: parameters,
      storageType: rds.StorageType.GP3,
      allocatedStorage: config.database.allocatedStorageGiB,
      maxAllocatedStorage: config.database.maxAllocatedStorageGiB,
      storageEncrypted: true,
      storageEncryptionKey: key,
      multiAz: config.database.multiAz,
      backupRetention: Duration.days(config.database.backupRetentionDays),
      preferredBackupWindow: '01:00-02:00',
      preferredMaintenanceWindow: 'sun:02:30-sun:03:30',
      deletionProtection: config.database.deletionProtection,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      autoMinorVersionUpgrade: true,
      // A change of postgresVersion upgrades in place (docs/deploy-aws-ecs.md).
      allowMajorVersionUpgrade: true,
      caCertificate: rds.CaCertificate.RDS_CA_RSA2048_G1,
      copyTagsToSnapshot: true,
      cloudwatchLogsExports: ['postgresql'],
      iamAuthentication: false,
    });
    database.node.addDependency(databaseLogs);

    // Secrets: generated by Secrets Manager, never in a template or a plain variable.
    const embassySecret = new secretsmanager.Secret(this, 'EmbassySecret', {
      description:
        "EMBASSY_SECRET: the server's master key and setup code (current) and, during a rotation, the one before (previous)",
      encryptionKey: key,
      generateSecretString: {
        secretStringTemplate: '{}',
        generateStringKey: 'current',
        passwordLength: 48,
        excludePunctuation: true,
      },
      // Without it the database cannot be opened.
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const appPassword = new secretsmanager.Secret(this, 'DatabaseAppPassword', {
      description: `Password of ${APP_ROLE}, the server's database role; set on every start`,
      encryptionKey: key,
      generateSecretString: { passwordLength: 40, excludePunctuation: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Server.
    const cluster = new ecs.Cluster(this, 'Cluster', {
      clusterName: name,
      vpc,
      containerInsightsV2: ecs.ContainerInsights.DISABLED,
    });
    const logGroup = new logs.LogGroup(this, 'Logs', {
      logGroupName: `/embassy/${name}`,
      retention: config.logRetentionDays as logs.RetentionDays,
      encryptionKey: key,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const repository = ecr.Repository.fromRepositoryName(this, 'Repository', name);
    const image = ecs.ContainerImage.fromEcrRepository(repository, config.imageTag);
    const databaseUrl = (user: string) =>
      `postgres://${user}@${database.dbInstanceEndpointAddress}:5432/${DATABASE_NAME}?sslmode=verify-full&sslrootcert=${RDS_CA_BUNDLE}`;

    const serverRole = new iam.Role(this, 'ServerRole', {
      assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      description: `Embassy ${name} server: calls no AWS API`,
    });
    const task = new ecs.FargateTaskDefinition(this, 'ServerTask', {
      family: name,
      cpu: config.task.cpu,
      memoryLimitMiB: config.task.memoryMiB,
      runtimePlatform: ARM64,
      taskRole: serverRole,
    });
    task.addContainer('server', {
      containerName: 'server',
      image,
      essential: true,
      environment: {
        ...config.environment,
        ...(config.centralUrl ? { CENTRAL_URL: config.centralUrl } : {}),
        // Every setting from the environment (D66), the address from the domain.
        ...(config.headless
          ? {
              EMBASSY_PUBLIC_URL: `https://${config.domain}`,
              ...config.headless.environment,
              EMBASSY_HEADLESS: '1',
            }
          : {}),
        PORT: String(SERVER_PORT),
        DATABASE_URL: databaseUrl(APP_ROLE),
      },
      secrets: {
        ...Object.fromEntries(
          Object.entries(config.headless?.secrets ?? {}).map(([variable, source]) => [
            variable,
            ecs.Secret.fromSecretsManager(
              secretsmanager.Secret.fromSecretCompleteArn(this, `Headless${variable}`, source.arn),
              source.field,
            ),
          ]),
        ),
        EMBASSY_SECRET: ecs.Secret.fromSecretsManager(embassySecret, 'current'),
        // Only while rotating (docs/deploy-aws-ecs.md): ECS refuses a key the secret lacks.
        ...(config.secretRotation
          ? { EMBASSY_SECRET_PREVIOUS: ecs.Secret.fromSecretsManager(embassySecret, 'previous') }
          : {}),
        PGPASSWORD: ecs.Secret.fromSecretsManager(appPassword),
      },
      portMappings: [{ containerPort: SERVER_PORT, name: 'http' }],
      readonlyRootFilesystem: true,
      stopTimeout: Duration.seconds(30),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'server', logGroup }),
    });

    // The database setup: a one-off task with its own roles. Only its execution
    // role reads the owner's secret.
    const setupTask = new ecs.FargateTaskDefinition(this, 'SetupTask', {
      family: `${name}-setup`,
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: ARM64,
      taskRole: new iam.Role(this, 'SetupRole', {
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        description: `Embassy ${name} database setup: calls no AWS API`,
      }),
    });
    setupTask.addContainer(SETUP_CONTAINER, {
      containerName: SETUP_CONTAINER,
      image,
      command: ['node', 'server.mjs', 'setup-database'],
      environment: {
        DATABASE_ADMIN_URL: databaseUrl(ADMIN_USER),
        EMBASSY_APP_ROLE: APP_ROLE,
      },
      secrets: {
        PGPASSWORD: ecs.Secret.fromSecretsManager(adminSecret, 'password'),
        EMBASSY_APP_ROLE_PASSWORD: ecs.Secret.fromSecretsManager(appPassword),
      },
      readonlyRootFilesystem: true,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'setup', logGroup }),
    });
    const setupSubnets = vpc.selectSubnets(taskSubnets).subnetIds;
    const runner = new lambda.Function(this, 'SetupRunner', {
      description: `Embassy ${name}: runs the database setup task and waits for it`,
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(setupRunnerCode()),
      timeout: Duration.minutes(15),
      memorySize: 256,
      environment: {
        CLUSTER: cluster.clusterName,
        TASK_DEFINITION: setupTask.taskDefinitionArn,
        SUBNETS: setupSubnets.join(','),
        SECURITY_GROUP: setupGroup.securityGroupId,
        ASSIGN_PUBLIC_IP: assignPublicIp ? 'ENABLED' : 'DISABLED',
        // A new image makes a new version of this function, which runs the trigger again.
        IMAGE_TAG: config.imageTag,
      },
      logGroup: new logs.LogGroup(this, 'SetupRunnerLogs', {
        retention: config.logRetentionDays as logs.RetentionDays,
        encryptionKey: key,
        removalPolicy: RemovalPolicy.DESTROY,
      }),
    });
    runner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:RunTask'],
        resources: [setupTask.taskDefinitionArn],
        conditions: { ArnEquals: { 'ecs:cluster': cluster.clusterArn } },
      }),
    );
    runner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ecs:DescribeTasks', 'ecs:StopTask'],
        resources: [`arn:${this.partition}:ecs:${this.region}:${this.account}:task/${name}/*`],
      }),
    );
    runner.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['iam:PassRole'],
        resources: [setupTask.taskRole.roleArn, setupTask.obtainExecutionRole().roleArn],
      }),
    );
    const setupOnDeploy = new triggers.Trigger(this, 'SetupOnDeploy', {
      handler: runner,
      timeout: Duration.minutes(15),
      invocationType: triggers.InvocationType.REQUEST_RESPONSE,
      executeOnHandlerChange: true,
      // The network, the database and the task exist first.
      executeAfter: [vpc, database, setupTask, setupGroup, databaseGroup, logGroup],
    });

    const service = new ecs.FargateService(this, 'Service', {
      serviceName: name,
      cluster,
      taskDefinition: task,
      desiredCount: config.task.desiredCount,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      circuitBreaker: { enable: true, rollback: true },
      vpcSubnets: taskSubnets,
      assignPublicIp,
      securityGroups: [serverGroup],
      healthCheckGracePeriod: Duration.seconds(120),
      enableExecuteCommand: false,
      platformVersion: ecs.FargatePlatformVersion.LATEST,
      propagateTags: ecs.PropagatedTagSource.SERVICE,
    });
    // The service updates only once the setup succeeded.
    setupOnDeploy.executeBefore(service);
    if (config.task.maxCount > config.task.desiredCount) {
      service
        .autoScaleTaskCount({
          minCapacity: config.task.desiredCount,
          maxCapacity: config.task.maxCount,
        })
        .scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });
    }

    // Load balancer: HTTPS for the domain only; HTTP only redirects.
    const loadBalancer = new elbv2.ApplicationLoadBalancer(this, 'LoadBalancer', {
      loadBalancerName: name,
      vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      securityGroup: loadBalancerGroup,
      dropInvalidHeaderFields: true,
      // A tool call may wait a minute for its owner's answer with nothing sent.
      idleTimeout: Duration.seconds(120),
      deletionProtection: config.database.deletionProtection,
    });
    if (config.accessLogDays > 0) {
      const accessLogs = new s3.Bucket(this, 'AccessLogs', {
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
        lifecycleRules: [{ expiration: Duration.days(config.accessLogDays) }],
        removalPolicy: RemovalPolicy.RETAIN,
      });
      loadBalancer.logAccessLogs(accessLogs, 'load-balancer');
    }
    const target = new elbv2.ApplicationTargetGroup(this, 'Target', {
      vpc,
      port: SERVER_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      deregistrationDelay: Duration.seconds(30),
      // Started, not ready (D247): a task whose start failed leaves the rotation and is
      // replaced, but a database every task shares going away replaces none of them.
      healthCheck: {
        path: '/started',
        healthyHttpCodes: '200',
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
      targets: [
        service.loadBalancerTarget({ containerName: 'server', containerPort: SERVER_PORT }),
      ],
    });
    const https = loadBalancer.addListener('Https', {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [served],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      open: false,
      // Requests for any other host (the load balancer's own name) get nothing.
      defaultAction: elbv2.ListenerAction.fixedResponse(404, {
        contentType: 'text/plain',
        messageBody: 'Not found',
      }),
    });
    https.addAction('Server', {
      priority: 10,
      conditions: [elbv2.ListenerCondition.hostHeaders([config.domain])],
      action: elbv2.ListenerAction.forward([target]),
    });
    loadBalancer.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: false,
      defaultAction: elbv2.ListenerAction.redirect({
        protocol: 'HTTPS',
        port: '443',
        permanent: true,
      }),
    });

    new Firewall(this, 'Firewall', {
      name,
      resourceArn: loadBalancer.loadBalancerArn,
      requestsPer5Minutes: config.firewall.requestsPer5Minutes,
      logDays: config.firewall.logDays,
      key,
    });

    if (config.hostedZone) {
      const zone = route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
        hostedZoneId: config.hostedZone.id,
        zoneName: config.hostedZone.name,
      });
      new route53.ARecord(this, 'AddressRecord', {
        zone,
        recordName: config.domain,
        target: route53.RecordTarget.fromAlias(new route53Targets.LoadBalancerTarget(loadBalancer)),
      });
    }

    // The hourly job (D30): a small task that calls /jobs/run on the public address.
    const jobsTask = new ecs.FargateTaskDefinition(this, 'JobsTask', {
      family: `${name}-jobs`,
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: ARM64,
      taskRole: new iam.Role(this, 'JobsRole', {
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
        description: `Embassy ${name} hourly job: calls no AWS API`,
      }),
    });
    jobsTask.addContainer('jobs', {
      containerName: 'jobs',
      image,
      command: ['node', 'server.mjs', 'run-jobs'],
      environment: { EMBASSY_JOBS_URL: `https://${config.domain}/jobs/run` },
      readonlyRootFilesystem: true,
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'jobs', logGroup }),
    });
    new scheduler.Schedule(this, 'JobsSchedule', {
      scheduleName: `${name}-jobs`,
      description: "Runs Embassy's scheduled job every hour",
      schedule: scheduler.ScheduleExpression.rate(Duration.hours(1)),
      target: new schedulerTargets.EcsRunFargateTask(cluster, {
        taskDefinition: jobsTask,
        vpcSubnets: taskSubnets,
        assignPublicIp,
        securityGroups: [jobsGroup],
        retryAttempts: 2,
        maxEventAge: Duration.minutes(30),
      }),
    });

    // Alarms.
    const alarms = new sns.Topic(this, 'Alarms', { topicName: `${name}-alarms`, masterKey: key });
    this.alarms = alarms;
    if (config.alarmEmail)
      alarms.addSubscription(new subscriptions.EmailSubscription(config.alarmEmail));
    new Monitoring(this, 'Monitoring', {
      name,
      topic: alarms,
      logGroup,
      loadBalancer,
      target,
      service,
      cluster,
      database,
      jobsFamily: jobsTask.family,
    });

    if (config.backup) {
      const vault = new backup.BackupVault(this, 'BackupVault', {
        backupVaultName: name,
        encryptionKey: key,
        removalPolicy: RemovalPolicy.RETAIN,
      });
      const plan = new backup.BackupPlan(this, 'BackupPlan', { backupPlanName: name });
      plan.addRule(
        new backup.BackupPlanRule({
          ruleName: 'daily',
          backupVault: vault,
          scheduleExpression: events.Schedule.cron({ hour: '3', minute: '0' }),
          deleteAfter: Duration.days(config.backup.retentionDays),
        }),
      );
      plan.addSelection('Database', {
        resources: [backup.BackupResource.fromRdsDatabaseInstance(database)],
      });
    }

    new CfnOutput(this, 'Address', {
      description: 'Open this to set up the server, once the domain points at the load balancer.',
      value: `https://${config.domain}/app/setup`,
    });
    new CfnOutput(this, 'LoadBalancerDnsName', {
      description: `Point ${config.domain} here (a CNAME, or an alias in Route 53).`,
      value: loadBalancer.loadBalancerDnsName,
    });
    new CfnOutput(this, 'EmbassySecretArn', {
      description: 'EMBASSY_SECRET; read its "current" value once for /app/setup and keep it.',
      value: embassySecret.secretArn,
    });
    new CfnOutput(this, 'DatabaseEndpoint', { value: database.dbInstanceEndpointAddress });
    new CfnOutput(this, 'ClusterName', { value: cluster.clusterName });
    new CfnOutput(this, 'ServiceName', { value: service.serviceName });
    new CfnOutput(this, 'SetupRunnerName', {
      description: 'Invoke it to run the database setup outside a deploy (docs/deploy-aws-ecs.md).',
      value: runner.functionName,
    });
    new CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
    new CfnOutput(this, 'AlarmTopicArn', { value: alarms.topicArn });
  }
}
