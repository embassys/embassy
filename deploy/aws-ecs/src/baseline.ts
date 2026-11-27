/**
 * `<name>-baseline`, only with `baseline` in the configuration: the account's
 * own security and spend checks, which Envoy's stacks create too. CloudTrail
 * for every region (log files encrypted with a key of this stack and
 * validated), GuardDuty, IAM Access Analyzer, and EventBridge rules that send
 * what needs a person (severe GuardDuty findings, new Access Analyzer
 * findings, any use of the root user, CloudTrail stopped or changed) to the
 * server stack's alarm topic. The monthly budget that comes with it is
 * `BudgetStack` (`./budget.ts`), in us-east-1.
 *
 * GuardDuty allows one detector per account and region, and an account may
 * already have a trail or an analyzer, so it is off by default
 * (docs/deploy-aws-ecs.md).
 */
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as accessanalyzer from 'aws-cdk-lib/aws-accessanalyzer';
import * as cloudtrail from 'aws-cdk-lib/aws-cloudtrail';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as guardduty from 'aws-cdk-lib/aws-guardduty';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3 from 'aws-cdk-lib/aws-s3';
import type * as sns from 'aws-cdk-lib/aws-sns';
import type { Construct } from 'constructs';
import type { EmbassyConfig } from './config.ts';

export interface BaselineStackProps extends StackProps {
  config: EmbassyConfig;
  baseline: NonNullable<EmbassyConfig['baseline']>;
  /** The server stack's alarm topic. */
  alarms: sns.ITopic;
}

export class BaselineStack extends Stack {
  constructor(
    scope: Construct,
    id: string,
    { config, baseline, alarms, ...props }: BaselineStackProps,
  ) {
    super(scope, id, props);
    const { name } = config;

    const key = new kms.Key(this, 'TrailKey', {
      alias: `alias/${name}-cloudtrail`,
      description: `Embassy ${name}: CloudTrail log files`,
      enableKeyRotation: true,
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const bucket = new s3.Bucket(this, 'TrailBucket', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      versioned: true,
      lifecycleRules: [
        {
          expiration: Duration.days(baseline.trailDays),
          noncurrentVersionExpiration: Duration.days(30),
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const trail = new cloudtrail.Trail(this, 'Trail', {
      trailName: name,
      bucket,
      encryptionKey: key,
      enableFileValidation: true,
      isMultiRegionTrail: true,
      includeGlobalServiceEvents: true,
    });

    new guardduty.CfnDetector(this, 'GuardDuty', {
      enable: true,
      findingPublishingFrequency: 'FIFTEEN_MINUTES',
      features: [{ name: 'RDS_LOGIN_EVENTS', status: 'ENABLED' }],
    });
    new accessanalyzer.CfnAnalyzer(this, 'AccessAnalyzer', { type: 'ACCOUNT', analyzerName: name });

    const notify = (
      id: string,
      description: string,
      eventPattern: events.EventPattern,
      text: string,
    ) =>
      new events.Rule(this, id, {
        ruleName: `${name}-${id}`,
        description,
        eventPattern,
        targets: [new targets.SnsTopic(alarms, { message: events.RuleTargetInput.fromText(text) })],
      });
    notify(
      'GuardDutyFinding',
      'GuardDuty findings of severity 7 and above',
      {
        source: ['aws.guardduty'],
        detailType: ['GuardDuty Finding'],
        detail: { severity: [{ numeric: ['>=', 7] }] },
      },
      `Embassy ${name}: GuardDuty reports ${events.EventField.fromPath('$.detail.type')} (severity ${events.EventField.fromPath('$.detail.severity')}): ${events.EventField.fromPath('$.detail.title')}`,
    );
    notify(
      'AccessAnalyzerFinding',
      'IAM Access Analyzer found access from outside the account',
      {
        source: ['aws.access-analyzer'],
        detailType: ['Access Analyzer Finding'],
        detail: { status: ['ACTIVE'] },
      },
      `Embassy ${name}: IAM Access Analyzer found outside access to ${events.EventField.fromPath('$.detail.resource')}.`,
    );
    notify(
      'RootActivity',
      'Any use of the root user',
      {
        detailType: ['AWS Console Sign In via CloudTrail', 'AWS API Call via CloudTrail'],
        detail: { userIdentity: { type: ['Root'] } },
      },
      `Embassy ${name}: the root user was used (${events.EventField.fromPath('$.detail.eventName')}).`,
    );
    notify(
      'TrailChanged',
      'CloudTrail stopped, deleted or changed',
      {
        source: ['aws.cloudtrail'],
        detailType: ['AWS API Call via CloudTrail'],
        detail: { eventName: ['StopLogging', 'DeleteTrail', 'UpdateTrail', 'PutEventSelectors'] },
      },
      `Embassy ${name}: CloudTrail was changed (${events.EventField.fromPath('$.detail.eventName')} by ${events.EventField.fromPath('$.detail.userIdentity.arn')}).`,
    );

    new CfnOutput(this, 'TrailArn', { value: trail.trailArn });
    new CfnOutput(this, 'TrailBucketName', { value: bucket.bucketName });
  }
}
