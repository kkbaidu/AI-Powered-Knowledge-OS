import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ses from "aws-cdk-lib/aws-ses";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";

/** The queue the worker reads bounces and complaints from (ADR-054). Named, so the app stack
 * can find it without a cross-stack export: the app stack is deleted and rebuilt, this one isn't. */
export const EMAIL_EVENTS_QUEUE = "atlas-email-events";

export interface MailStackProps extends StackProps {
  /** The domain Atlas sends from, e.g. example.com for no-reply@example.com. */
  domain: string;
}

// The domain Amazon SES sends Atlas's email as (ADR-047), and what SES reports back about it
// (ADR-054). Its own stack, deployed once by hand and never deleted with the app: recreating
// the identity would issue new DKIM keys, and the DNS records would have to be added again.
export class MailStack extends Stack {
  constructor(scope: Construct, id: string, props: MailStackProps) {
    super(scope, id, props);

    // Bounces and complaints: SES → this topic → the queue, raw, so each message is one SES
    // event. The worker polls the queue; nothing has to reach into the app from outside.
    const topic = new sns.Topic(this, "EmailEvents", { topicName: "atlas-email-events" });
    const dead = new sqs.Queue(this, "EmailEventsDead", {
      queueName: `${EMAIL_EVENTS_QUEUE}-dead`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    const queue = new sqs.Queue(this, "EmailEventsQueue", {
      queueName: EMAIL_EVENTS_QUEUE,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14), // the app can be paused or rebuilt for days (ADR-034)
      visibilityTimeout: Duration.minutes(2), // a message the worker couldn't save comes back
      // One that still fails after ten tries is set aside, to read by hand, not retried forever.
      deadLetterQueue: { queue: dead, maxReceiveCount: 10 },
    });
    topic.addSubscription(new subscriptions.SqsSubscription(queue, { rawMessageDelivery: true }));

    // Every message from the domain goes through this set (it is the identity's default, so
    // the app names nothing). SES's own suppression list is on too: if Atlas's list ever
    // missed an address, SES still wouldn't send to it.
    const sending = new ses.ConfigurationSet(this, "Sending", {
      configurationSetName: "atlas",
      suppressionReasons: ses.SuppressionReasons.BOUNCES_AND_COMPLAINTS,
      reputationMetrics: true,
    });
    sending.addEventDestination("BouncesAndComplaints", {
      destination: ses.EventDestination.snsTopic(topic),
      events: [ses.EmailSendingEvent.BOUNCE, ses.EmailSendingEvent.COMPLAINT],
    });

    const identity = new ses.EmailIdentity(this, "Domain", {
      identity: ses.Identity.domain(props.domain),
      // Easy DKIM: SES signs every message; the three CNAMEs below prove the domain is ours.
      dkimSigning: true,
      configurationSet: sending,
    });
    identity.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Add these at the domain's DNS provider. SES verifies the domain once they resolve.
    identity.dkimRecords.forEach((record, i) => {
      new CfnOutput(this, `DkimRecord${i + 1}`, { value: `CNAME ${record.name} -> ${record.value}` });
    });
  }
}
