import { CfnOutput, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ses from "aws-cdk-lib/aws-ses";
import type { Construct } from "constructs";

export interface MailStackProps extends StackProps {
  /** The domain Atlas sends from, e.g. example.com for no-reply@example.com. */
  domain: string;
}

// The domain Amazon SES sends Atlas's email as (ADR-047). Its own stack, deployed once by
// hand and never deleted with the app: recreating the identity would issue new DKIM keys,
// and the DNS records would have to be added again.
export class MailStack extends Stack {
  constructor(scope: Construct, id: string, props: MailStackProps) {
    super(scope, id, props);

    const identity = new ses.EmailIdentity(this, "Domain", {
      identity: ses.Identity.domain(props.domain),
      // Easy DKIM: SES signs every message; the three CNAMEs below prove the domain is ours.
      dkimSigning: true,
    });
    identity.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Add these at the domain's DNS provider. SES verifies the domain once they resolve.
    identity.dkimRecords.forEach((record, i) => {
      new CfnOutput(this, `DkimRecord${i + 1}`, { value: `CNAME ${record.name} -> ${record.value}` });
    });
  }
}
