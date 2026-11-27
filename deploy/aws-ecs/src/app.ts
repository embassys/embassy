/**
 * The CDK app: `<name>-registry`, `<name>-certificate` (only without
 * `certificateArn`) and `<name>`, in the configured account and region, and
 * with `baseline`, `<name>-baseline` there and `<name>-budget` in us-east-1.
 */
import { App, type AppProps, Tags } from 'aws-cdk-lib';
import { BaselineStack } from './baseline.ts';
import { BUDGET_REGION, BudgetStack } from './budget.ts';
import { CertificateStack } from './certificate.ts';
import type { EmbassyConfig } from './config.ts';
import { EmbassyStack } from './embassy-stack.ts';
import { RegistryStack } from './registry.ts';

/**
 * CDK feature flags this app is written for, set here rather than in
 * `cdk.json` so the tests synthesize exactly what `cdk synth` does.
 */
export const FLAGS = {
  '@aws-cdk/core:enablePartitionLiterals': true,
  '@aws-cdk/core:defaultCrossStackReferences': 'strong',
  // CloudFormation's own checks (cfn-lint rules) fail the synthesis instead of warning.
  '@aws-cdk/core:validateAgainstDefaultRules': true,
  '@aws-cdk/core:validateSnapshotRemovalPolicy': true,
  '@aws-cdk/aws-iam:minimizePolicies': true,
  '@aws-cdk/aws-kms:aliasNameRef': true,
  '@aws-cdk/aws-ecs:arnFormatIncludesClusterName': true,
  '@aws-cdk/aws-ecs:disableEcsImdsBlocking': true,
  '@aws-cdk/aws-ecs:reduceEc2FargateCloudWatchPermissions': true,
  '@aws-cdk/aws-ec2:restrictDefaultSecurityGroup': true,
  '@aws-cdk/aws-elasticloadbalancingv2:albDualstackWithoutPublicIpv4SecurityGroupRulesDefault': true,
  '@aws-cdk/aws-s3:createDefaultLoggingPolicy': true,
  '@aws-cdk/aws-s3:serverAccessLogsUseBucketPolicy': true,
  '@aws-cdk/aws-secretsmanager:useAttachedSecretResourcePolicyForSecretTargetAttachments': true,
  '@aws-cdk/aws-route53-targets:loadBalancerAliasTargetMissingDualStackPrefix': true,
};

export interface EmbassyApp {
  app: App;
  registry: RegistryStack;
  certificate?: CertificateStack;
  embassy: EmbassyStack;
  baseline?: BaselineStack;
  budget?: BudgetStack;
}

export function buildApp(config: EmbassyConfig, props: AppProps = {}): EmbassyApp {
  const app = new App({ ...props, context: { ...FLAGS, ...props.context } });
  const env = { region: config.region, ...(config.account ? { account: config.account } : {}) };
  const common = { env, analyticsReporting: false };

  const registry = new RegistryStack(app, `${config.name}-registry`, config, {
    ...common,
    description: `Embassy ${config.name}: the image repository`,
  });
  const certificateStack = config.certificateArn
    ? undefined
    : new CertificateStack(app, `${config.name}-certificate`, config, {
        ...common,
        description: `Embassy ${config.name}: the certificate for ${config.domain}`,
      });
  const embassy = new EmbassyStack(app, config.name, {
    ...common,
    description: `Embassy ${config.name}: the server on ECS Fargate and RDS PostgreSQL`,
    config,
    ...(certificateStack ? { certificate: certificateStack.certificate } : {}),
    terminationProtection: config.database.deletionProtection,
  });
  // The repository, and the image pushed to it, come first.
  embassy.addStackDependency(registry);

  const baseline = config.baseline
    ? new BaselineStack(app, `${config.name}-baseline`, {
        ...common,
        description: `Embassy ${config.name}: the account's CloudTrail, GuardDuty and Access Analyzer`,
        config,
        baseline: config.baseline,
        alarms: embassy.alarms,
      })
    : undefined;
  const budget = config.baseline
    ? new BudgetStack(app, `${config.name}-budget`, {
        analyticsReporting: false,
        env: { ...env, region: BUDGET_REGION },
        description: `Embassy ${config.name}: the account's monthly budget`,
        config,
        baseline: config.baseline,
      })
    : undefined;

  Tags.of(app).add('project', 'embassy');
  Tags.of(app).add('embassy:deployment', config.name);
  return {
    app,
    registry,
    ...(certificateStack ? { certificate: certificateStack } : {}),
    embassy,
    ...(baseline ? { baseline } : {}),
    ...(budget ? { budget } : {}),
  };
}
