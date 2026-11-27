/**
 * `<name>-registry`: the ECR repository the server's image is pushed to, and
 * optionally the role GitHub Actions deploys with. Its own stack, so an image
 * can be pushed before the service that runs it exists.
 */
import { CfnOutput, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import * as ecr from 'aws-cdk-lib/aws-ecr';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';
import type { EmbassyConfig } from './config.ts';

const GITHUB_ISSUER = 'token.actions.githubusercontent.com';

export class RegistryStack extends Stack {
  readonly repository: ecr.Repository;

  constructor(scope: Construct, id: string, config: EmbassyConfig, props: StackProps = {}) {
    super(scope, id, props);
    this.repository = new ecr.Repository(this, 'Repository', {
      repositoryName: config.name,
      // A tag names one image for good, so a deployed tag cannot change underneath.
      imageTagMutability: ecr.TagMutability.IMMUTABLE,
      imageScanOnPush: true,
      encryption: ecr.RepositoryEncryption.KMS,
      lifecycleRules: [{ description: 'Keep the last 30 images', maxImageCount: 30 }],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    new CfnOutput(this, 'RepositoryUri', {
      description: 'Push the image here, tagged with imageTag.',
      value: this.repository.repositoryUri,
    });

    if (config.github) this.deployRole(config, config.github);
  }

  /**
   * Trusted only by the repository's jobs in the given GitHub environment (or
   * on its main branch). It pushes images and assumes the CDK bootstrap roles,
   * which apply the change; it never edits resources itself.
   */
  private deployRole(config: EmbassyConfig, github: NonNullable<EmbassyConfig['github']>) {
    const providerArn =
      github.oidcProviderArn ??
      new iam.CfnOIDCProvider(this, 'GitHub', {
        url: `https://${GITHUB_ISSUER}`,
        clientIdList: ['sts.amazonaws.com'],
      }).attrArn;
    const subject = github.environment
      ? `repo:${github.repository}:environment:${github.environment}`
      : `repo:${github.repository}:ref:refs/heads/main`;
    const role = new iam.Role(this, 'DeployRole', {
      roleName: `${config.name}-github-deploy`,
      description: `GitHub Actions deployments of ${config.name} from ${github.repository}`,
      assumedBy: new iam.FederatedPrincipal(
        providerArn,
        {
          StringEquals: {
            [`${GITHUB_ISSUER}:aud`]: 'sts.amazonaws.com',
            [`${GITHUB_ISSUER}:sub`]: subject,
          },
        },
        'sts:AssumeRoleWithWebIdentity',
      ),
    });
    this.repository.grantPullPush(role);
    this.repository.grant(role, 'ecr:DescribeImages');
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['sts:AssumeRole'],
        resources: [`arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-*`],
      }),
    );
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cloudformation:DescribeStacks'],
        resources: [
          `arn:${this.partition}:cloudformation:${this.region}:${this.account}:stack/${config.name}*/*`,
        ],
      }),
    );
    new CfnOutput(this, 'DeployRoleArn', {
      description: 'For aws-actions/configure-aws-credentials in the deploy workflow.',
      value: role.roleArn,
    });
  }
}
