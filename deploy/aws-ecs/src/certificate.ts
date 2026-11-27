/**
 * `<name>-certificate`, only when the configuration names no certificate: an
 * ACM certificate for the domain, validated by DNS. With a Route 53 hosted
 * zone the validation record is created there; otherwise CloudFormation waits
 * while the record is added at the DNS provider (Cloudflare, for example).
 * CloudFormation cannot output the record before the certificate is issued,
 * so it shows in the stack's events and in ACM (docs/deploy-aws-ecs.md).
 */
import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as route53 from 'aws-cdk-lib/aws-route53';
import type { Construct } from 'constructs';
import type { EmbassyConfig } from './config.ts';

export class CertificateStack extends Stack {
  readonly certificate: acm.Certificate;

  constructor(scope: Construct, id: string, config: EmbassyConfig, props: StackProps = {}) {
    super(scope, id, props);
    const zone = config.hostedZone
      ? route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
          hostedZoneId: config.hostedZone.id,
          zoneName: config.hostedZone.name,
        })
      : undefined;
    this.certificate = new acm.Certificate(this, 'Certificate', {
      domainName: config.domain,
      validation: acm.CertificateValidation.fromDns(zone),
      certificateName: config.name,
    });
    new CfnOutput(this, 'CertificateArn', {
      description: 'The certificate the load balancer serves.',
      value: this.certificate.certificateArn,
    });
  }
}
