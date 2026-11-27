/**
 * `<name>-budget`, with the baseline (`./baseline.ts`): a monthly AWS Budget
 * for the whole account that emails at 80% of the limit spent and when the
 * month is forecast to go over it. In us-east-1, because AWS Budgets has no
 * CloudFormation resources in some regions, `eu-north-1` among them (Envoy's
 * spend stack does the same); a budget covers the account in every region.
 */
import { Stack, type StackProps } from 'aws-cdk-lib';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import type { Construct } from 'constructs';
import type { EmbassyConfig } from './config.ts';

export const BUDGET_REGION = 'us-east-1';

export interface BudgetStackProps extends StackProps {
  config: EmbassyConfig;
  baseline: NonNullable<EmbassyConfig['baseline']>;
}

export class BudgetStack extends Stack {
  constructor(scope: Construct, id: string, { config, baseline, ...props }: BudgetStackProps) {
    super(scope, id, props);
    const email = baseline.budgetEmail ?? config.alarmEmail!;
    new budgets.CfnBudget(this, 'Budget', {
      budget: {
        budgetName: config.name,
        budgetType: 'COST',
        timeUnit: 'MONTHLY',
        budgetLimit: { amount: baseline.monthlyBudgetUsd, unit: 'USD' },
      },
      notificationsWithSubscribers: [
        { type: 'ACTUAL', threshold: 80 },
        { type: 'FORECASTED', threshold: 100 },
      ].map(({ type, threshold }) => ({
        notification: {
          notificationType: type,
          comparisonOperator: 'GREATER_THAN',
          threshold,
          thresholdType: 'PERCENTAGE',
        },
        subscribers: [{ subscriptionType: 'EMAIL', address: email }],
      })),
    });
  }
}
