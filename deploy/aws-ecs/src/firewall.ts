/**
 * AWS WAF in front of the load balancer: AWS's managed rules and a limit on
 * requests per address. Some of the common rules misfire on Embassy's own
 * traffic and only count: MCP requests and drafted emails are larger than
 * 8 KB, carry HTML and URLs, and some MCP and OAuth clients send no
 * User-Agent (found on Envoy's staging, 2026-10-11, with the same rules).
 */
import { ArnFormat, RemovalPolicy, Stack } from 'aws-cdk-lib';
import type * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';

export const COUNT_ONLY = [
  'SizeRestrictions_BODY',
  'CrossSiteScripting_BODY',
  'GenericRFI_BODY',
  'NoUserAgent_HEADER',
] as const;

export interface FirewallProps {
  name: string;
  /** The load balancer to protect. */
  resourceArn: string;
  requestsPer5Minutes: number;
  /** Days to keep a log of requests; 0 keeps none. */
  logDays: number;
  key: kms.IKey;
}

function visibility(metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty {
  return { cloudWatchMetricsEnabled: true, metricName, sampledRequestsEnabled: true };
}

function managed(
  name: string,
  priority: number,
  countOnly: readonly string[] = [],
): wafv2.CfnWebACL.RuleProperty {
  return {
    name,
    priority,
    overrideAction: { none: {} },
    statement: {
      managedRuleGroupStatement: {
        vendorName: 'AWS',
        name,
        ...(countOnly.length
          ? {
              ruleActionOverrides: countOnly.map((rule) => ({
                name: rule,
                actionToUse: { count: {} },
              })),
            }
          : {}),
      },
    },
    visibilityConfig: visibility(name),
  };
}

export class Firewall extends Construct {
  readonly webAcl: wafv2.CfnWebACL;

  constructor(scope: Construct, id: string, props: FirewallProps) {
    super(scope, id);
    this.webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name: props.name,
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: visibility(props.name),
      rules: [
        {
          name: 'RequestsPerAddress',
          priority: 0,
          action: { block: {} },
          statement: {
            rateBasedStatement: {
              limit: props.requestsPer5Minutes,
              aggregateKeyType: 'IP',
              evaluationWindowSec: 300,
            },
          },
          visibilityConfig: visibility('RequestsPerAddress'),
        },
        managed('AWSManagedRulesAmazonIpReputationList', 1),
        managed('AWSManagedRulesCommonRuleSet', 2, COUNT_ONLY),
        managed('AWSManagedRulesKnownBadInputsRuleSet', 3),
      ],
    });
    new wafv2.CfnWebACLAssociation(this, 'Association', {
      resourceArn: props.resourceArn,
      webAclArn: this.webAcl.attrArn,
    });

    if (props.logDays > 0) {
      // WAF requires this prefix on the log group's name.
      const logGroupName = `aws-waf-logs-${props.name}`;
      const group = new logs.LogGroup(this, 'Logs', {
        logGroupName,
        retention: props.logDays as logs.RetentionDays,
        encryptionKey: props.key,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      const logging = new wafv2.CfnLoggingConfiguration(this, 'Logging', {
        resourceArn: this.webAcl.attrArn,
        // The group's ARN without the trailing `:*` that `logGroupArn` has.
        logDestinationConfigs: [
          Stack.of(this).formatArn({
            service: 'logs',
            resource: 'log-group',
            resourceName: logGroupName,
            arnFormat: ArnFormat.COLON_RESOURCE_NAME,
          }),
        ],
        // Sign-in cookies and tokens never reach the log.
        redactedFields: [
          { singleHeader: { Name: 'authorization' } },
          { singleHeader: { Name: 'cookie' } },
        ],
      });
      // The ARN above is written out, so the group must exist first.
      logging.node.addDependency(group);
    }
  }
}
