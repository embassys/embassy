/**
 * What tells the operator something is wrong, all to one SNS topic: the
 * server answering errors or not at all, a failed start, a database running
 * out of room, a deploy ECS rolled back, and a container that exited with an
 * error (the database setup, the hourly job or the server).
 */
import { Duration } from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as actions from 'aws-cdk-lib/aws-cloudwatch-actions';
import type * as ecs from 'aws-cdk-lib/aws-ecs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as logs from 'aws-cdk-lib/aws-logs';
import type * as rds from 'aws-cdk-lib/aws-rds';
import type * as sns from 'aws-cdk-lib/aws-sns';
import { Construct } from 'constructs';

export interface MonitoringProps {
  name: string;
  topic: sns.ITopic;
  logGroup: logs.ILogGroup;
  loadBalancer: elbv2.ApplicationLoadBalancer;
  target: elbv2.ApplicationTargetGroup;
  service: ecs.FargateService;
  cluster: ecs.ICluster;
  database: rds.DatabaseInstance;
  jobsFamily: string;
}

export class Monitoring extends Construct {
  constructor(scope: Construct, id: string, props: MonitoringProps) {
    super(scope, id);
    const { name, topic } = props;
    const notify = new actions.SnsAction(topic);
    const alarm = (
      id: string,
      description: string,
      metric: cloudwatch.IMetric,
      threshold: number,
      comparisonOperator: cloudwatch.ComparisonOperator,
      evaluationPeriods = 1,
    ) => {
      const created = new cloudwatch.Alarm(this, id, {
        alarmName: `${name}-${id}`,
        alarmDescription: description,
        metric,
        threshold,
        comparisonOperator,
        evaluationPeriods,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      created.addAlarmAction(notify);
      created.addOkAction(notify);
      return created;
    };
    const above = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
    const below = cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD;
    const fiveMinutes = Duration.minutes(5);

    // The server's own log: a failed start or an unhandled error (apps/server's console.error lines).
    const errors = new logs.MetricFilter(this, 'ErrorLines', {
      logGroup: props.logGroup,
      filterPattern: logs.FilterPattern.anyTerm('cannot start', 'unhandled'),
      metricNamespace: `Embassy/${name}`,
      metricName: 'ErrorLines',
      metricValue: '1',
      defaultValue: 0,
    });
    alarm(
      'ServerErrors',
      'The server logged a failed start or an unhandled error at least 3 times in 5 minutes',
      errors.metric({ statistic: 'Sum', period: fiveMinutes }),
      3,
      above,
    );
    alarm(
      'ServerUnreachable',
      'No healthy server task behind the load balancer for 3 minutes',
      props.target.metrics.healthyHostCount({ statistic: 'Minimum', period: Duration.minutes(1) }),
      1,
      below,
      3,
    );
    alarm(
      'Server5xx',
      'The server answered 10 or more 5xx errors in 5 minutes',
      props.target.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
        statistic: 'Sum',
        period: fiveMinutes,
      }),
      10,
      above,
    );
    alarm(
      'LoadBalancer5xx',
      'The load balancer answered 10 or more 5xx errors itself in 5 minutes (no task, or a timeout)',
      props.loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, {
        statistic: 'Sum',
        period: fiveMinutes,
      }),
      10,
      above,
    );
    alarm(
      'ServerMemory',
      'The server tasks used over 85% of their memory for 15 minutes',
      props.service.metricMemoryUtilization({ period: fiveMinutes }),
      85,
      above,
      3,
    );
    alarm(
      'DatabaseCpu',
      'The database used over 80% CPU for 15 minutes',
      props.database.metricCPUUtilization({ period: fiveMinutes }),
      80,
      above,
      3,
    );
    alarm(
      'DatabaseStorage',
      'The database has under 2 GiB free (storage grows on its own up to maxAllocatedStorageGiB)',
      props.database.metricFreeStorageSpace({ period: fiveMinutes }),
      2 * 1024 ** 3,
      below,
    );
    alarm(
      'DatabaseMemory',
      'The database has under 64 MiB of free memory',
      props.database.metricFreeableMemory({ period: fiveMinutes }),
      64 * 1024 ** 2,
      below,
      3,
    );

    // ECS events, which no metric shows.
    new events.Rule(this, 'DeployFailed', {
      ruleName: `${name}-deploy-failed`,
      description: 'A deploy of the server failed and ECS rolled it back',
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Deployment State Change'],
        resources: [props.service.serviceArn],
        detail: { eventName: ['SERVICE_DEPLOYMENT_FAILED'] },
      },
      targets: [
        new targets.SnsTopic(topic, {
          message: events.RuleTargetInput.fromText(
            `Embassy ${name}: a deploy failed and ECS rolled it back. Reason: ${events.EventField.fromPath('$.detail.reason')}. Look at the stopped tasks and the log group ${props.logGroup.logGroupName}.`,
          ),
        }),
      ],
    });
    new events.Rule(this, 'TaskFailed', {
      ruleName: `${name}-task-failed`,
      description:
        'A container exited with an error: the database setup, the hourly job or the server',
      eventPattern: {
        source: ['aws.ecs'],
        detailType: ['ECS Task State Change'],
        detail: {
          clusterArn: [props.cluster.clusterArn],
          lastStatus: ['STOPPED'],
          containers: { exitCode: [{ 'anything-but': 0 }] },
        },
      },
      targets: [
        new targets.SnsTopic(topic, {
          message: events.RuleTargetInput.fromText(
            `Embassy ${name}: a task stopped with a container that exited with an error (${events.EventField.fromPath('$.detail.group')}): ${events.EventField.fromPath('$.detail.stoppedReason')}. Look at the log group ${props.logGroup.logGroupName}.`,
          ),
        }),
      ],
    });
  }
}
