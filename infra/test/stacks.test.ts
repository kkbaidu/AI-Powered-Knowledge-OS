import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.js";
import { DataStack } from "../lib/data-stack.js";
import { MailStack } from "../lib/mail-stack.js";

// The properties that keep data private. A refactor that loses one fails here, before
// anything reaches AWS.
const env = { account: "123456789012", region: "eu-north-1" };
const app = new App();
const dataStack = new DataStack(app, "Data", { env });
const appStack = new AppStack(app, "App", {
  env,
  data: dataStack,
  imageRepository: "ghcr.io/example",
  imageTag: "sha-1234567",
  geminiSecretName: "atlas/gemini-api-key",
  mail: { domain: "example.com", from: "Atlas <no-reply@example.com>" },
});
const data = Template.fromStack(dataStack);
const web = Template.fromStack(appStack);

describe("data stack", () => {
  it("keeps Postgres private, encrypted, TLS-only and protected from deletion", () => {
    data.hasResourceProperties("AWS::RDS::DBInstance", {
      PubliclyAccessible: false,
      StorageEncrypted: true,
      DeletionProtection: true,
    });
    data.hasResource("AWS::RDS::DBInstance", { DeletionPolicy: "Snapshot" });
    data.hasResourceProperties("AWS::RDS::DBParameterGroup", { Parameters: { "rds.force_ssl": "1" } });
  });

  it("encrypts Valkey in transit and at rest, with an AUTH token and no eviction", () => {
    data.hasResourceProperties("AWS::ElastiCache::ReplicationGroup", {
      TransitEncryptionEnabled: true,
      AtRestEncryptionEnabled: true,
      AuthToken: Match.anyValue(),
    });
    data.hasResourceProperties("AWS::ElastiCache::ParameterGroup", { Properties: { "maxmemory-policy": "noeviction" } });
  });

  it("blocks all public access to documents and refuses plain HTTP", () => {
    data.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });
    const policy = JSON.stringify(data.findResources("AWS::S3::BucketPolicy"));
    expect(policy).toContain('"aws:SecureTransport":"false"');
    data.hasResource("AWS::S3::Bucket", { DeletionPolicy: "Retain" });
  });

  it("keeps a week of point-in-time recovery, even after the database is deleted", () => {
    data.hasResourceProperties("AWS::RDS::DBInstance", { BackupRetentionPeriod: 7, DeleteAutomatedBackups: false });
  });

  it("keeps deleted and overwritten documents for 30 days", () => {
    data.hasResourceProperties("AWS::S3::Bucket", {
      VersioningConfiguration: { Status: "Enabled" },
      LifecycleConfiguration: {
        Rules: Match.arrayWith([
          Match.objectLike({ NoncurrentVersionExpiration: { NoncurrentDays: 30 }, ExpiredObjectDeleteMarker: true }),
        ]),
      },
    });
  });

  it("puts the data in subnets with no route to the internet, and runs no NAT gateway", () => {
    data.resourceCountIs("AWS::EC2::NatGateway", 0);
    data.hasResourceProperties("AWS::RDS::DBSubnetGroup", { SubnetIds: Match.anyValue() });
  });

  it("admits nobody to the data until the app stack says who", () => {
    for (const group of Object.values(data.findResources("AWS::EC2::SecurityGroup"))) {
      expect(group.Properties.SecurityGroupIngress ?? []).toEqual([]);
    }
  });
});

describe("app stack", () => {
  it("lets only CloudFront reach the load balancer, and only the load balancer reach the containers", () => {
    const rules = Object.values(web.findResources("AWS::EC2::SecurityGroupIngress")).map((r) => r.Properties);
    // No rule anywhere admits an address range: every source is a security group or
    // CloudFront's managed prefix list.
    for (const r of rules) expect(r.CidrIp ?? r.CidrIpv6).toBeUndefined();
    const fromCloudFront = rules.filter((r) => r.SourcePrefixListId);
    expect(fromCloudFront.map((r) => r.FromPort)).toEqual([80]);
    expect(rules.map((r) => r.FromPort).sort((a, b) => a - b)).toEqual([80, 3000, 4000, 5432, 6379]);
    for (const group of Object.values(web.findResources("AWS::EC2::SecurityGroup"))) {
      expect(group.Properties.SecurityGroupIngress ?? []).toEqual([]);
    }
  });

  it("refuses requests that did not come through our CloudFront distribution", () => {
    web.hasResourceProperties("AWS::ElasticLoadBalancingV2::Listener", {
      DefaultActions: [{ Type: "fixed-response", FixedResponseConfig: { StatusCode: "403" } }],
    });
    const rules = Object.values(web.findResources("AWS::ElasticLoadBalancingV2::ListenerRule"));
    expect(rules).toHaveLength(2);
    for (const rule of rules) {
      expect(JSON.stringify(rule.Properties.Conditions)).toContain("X-Origin-Verify");
    }
  });

  it("serves only HTTPS to viewers and caches nothing dynamic", () => {
    const [cdn] = Object.values(web.findResources("AWS::CloudFront::Distribution"));
    const config = cdn!.Properties.DistributionConfig;
    for (const b of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) {
      expect(b.ViewerProtocolPolicy).toBe("redirect-to-https");
    }
  });

  it("runs pinned images and gives containers their secrets, not plain values", () => {
    const json = JSON.stringify(web.findResources("AWS::ECS::TaskDefinition"));
    expect(json).toContain("ghcr.io/example/atlas-api:sha-1234567");
    expect(json).toContain("ghcr.io/example/atlas-web:sha-1234567");
    web.hasResourceProperties("AWS::ECS::TaskDefinition", {
      ContainerDefinitions: [
        Match.objectLike({
          Secrets: Match.arrayWith([Match.objectLike({ Name: "POSTGRES_PASSWORD" }), Match.objectLike({ Name: "GEMINI_API_KEY" })]),
          Environment: Match.arrayWith([{ Name: "POSTGRES_SSL", Value: "true" }, { Name: "REDIS_TLS", Value: "true" }]),
        }),
      ],
    });
  });

  it("gives Google's client and the connector key to the API and worker only, when Google is on", () => {
    // Each container's name, and the names of the secrets it gets.
    const secretsOf = (template: Template): Record<string, string[]> =>
      Object.fromEntries(
        Object.values(template.findResources("AWS::ECS::TaskDefinition")).map((t) => {
          const c = t.Properties.ContainerDefinitions[0] as { Name: string; Secrets?: { Name: string }[] };
          return [c.Name, (c.Secrets ?? []).map((x) => x.Name)];
        }),
      );
    const google = ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CONNECTOR_SECRET_KEY"];
    for (const secrets of Object.values(secretsOf(web))) expect(secrets).not.toContain("GOOGLE_CLIENT_ID");

    const withGoogle = new App();
    const d = new DataStack(withGoogle, "Data", { env });
    const on = Template.fromStack(
      new AppStack(withGoogle, "App", {
        env,
        data: d,
        imageRepository: "ghcr.io/example",
        imageTag: "sha-1234567",
        geminiSecretName: "atlas/gemini-api-key",
        mail: { domain: "example.com", from: "Atlas <no-reply@example.com>" },
        google: { oauthSecretName: "atlas/google-oauth", connectorKeySecretName: "atlas/connector-secret-key" },
      }),
    );
    const byName = secretsOf(on);
    expect(byName.Api).toEqual(expect.arrayContaining(google));
    expect(byName.Worker).toEqual(expect.arrayContaining(google));
    expect(byName.Release).not.toContain("GOOGLE_CLIENT_ID");
    expect(byName.Web).toEqual([]);
  });

  it("sends email through SES: every container knows how, only the worker may, and only as the domain", () => {
    web.hasResourceProperties("AWS::ECS::TaskDefinition", {
      ContainerDefinitions: [
        Match.objectLike({
          Name: "Worker",
          Environment: Match.arrayWith([
            { Name: "MAIL_TRANSPORT", Value: "ses" },
            { Name: "MAIL_FROM", Value: "Atlas <no-reply@example.com>" },
          ]),
        }),
      ],
    });
    const sending = Object.entries(web.findResources("AWS::IAM::Policy")).filter(([, p]) =>
      JSON.stringify(p.Properties.PolicyDocument).includes("ses:SendEmail"),
    );
    expect(sending).toHaveLength(1);
    expect(sending[0]![0]).toMatch(/^WorkerTask/);
    const statement = (sending[0]![1].Properties.PolicyDocument.Statement as { Action: string; Resource: unknown }[]).find(
      (st) => st.Action === "ses:SendEmail",
    );
    expect(JSON.stringify(statement!.Resource)).toContain(":identity/example.com");
  });

  it("lets only the worker read bounces and complaints, from the one queue", () => {
    web.hasResourceProperties("AWS::ECS::TaskDefinition", {
      ContainerDefinitions: [
        Match.objectLike({
          Name: "Worker",
          Environment: Match.arrayWith([
            Match.objectLike({ Name: "EMAIL_EVENTS_QUEUE_URL", Value: Match.objectLike({ "Fn::Join": Match.anyValue() }) }),
          ]),
        }),
      ],
    });
    const reading = Object.entries(web.findResources("AWS::IAM::Policy")).filter(([, p]) =>
      JSON.stringify(p.Properties.PolicyDocument).includes("sqs:"),
    );
    expect(reading).toHaveLength(1);
    expect(reading[0]![0]).toMatch(/^WorkerTask/);
    const statement = (reading[0]![1].Properties.PolicyDocument.Statement as { Action: string[]; Resource: unknown }[]).find((st) =>
      JSON.stringify(st.Action).includes("sqs:"),
    );
    expect(statement!.Action).toEqual(["sqs:ReceiveMessage", "sqs:DeleteMessage"]);
    expect(JSON.stringify(statement!.Resource)).toContain(":atlas-email-events");
  });

  it("runs the release task before the API and worker update", () => {
    web.resourceCountIs("Custom::Trigger", 1);
  });
});

describe("monitoring", () => {
  const alarms = Object.values(web.findResources("AWS::CloudWatch::Alarm")).map((a) => a.Properties);
  const byName = (name: string) => alarms.find((a) => a.AlarmName === name)!;
  // Ours have a name; the step scaling policy's own two alarms do not, and page nobody.
  const paging = alarms.filter((a) => typeof a.AlarmName === "string");

  it("sends every alarm, and its recovery, to the one topic", () => {
    expect(paging.map((a) => a.AlarmName).sort()).toEqual(
      [
        "atlas-api-down",
        "atlas-api-errors",
        "atlas-api-slow",
        "atlas-cache-memory",
        "atlas-database-cpu",
        "atlas-database-storage",
        "atlas-load-balancer-errors",
        "atlas-queue-stuck",
        "atlas-web-down",
        "atlas-worker-down",
      ].sort(),
    );
    const [topicId] = Object.keys(web.findResources("AWS::SNS::Topic", { Properties: { TopicName: "atlas-alarms" } }));
    for (const a of paging) {
      expect(a.AlarmActions).toEqual([{ Ref: topicId }]);
      expect(a.OKActions).toEqual([{ Ref: topicId }]);
    }
  });

  it("keeps the email address out of the template: subscribing is done by hand", () => {
    web.resourceCountIs("AWS::SNS::Subscription", 0);
  });

  it("treats silence as an outage where silence means nothing is running", () => {
    for (const name of ["atlas-api-down", "atlas-web-down", "atlas-worker-down"]) {
      expect(byName(name).TreatMissingData).toBe("breaching");
    }
    // Elsewhere no data means no traffic, which is fine.
    expect(byName("atlas-api-errors").TreatMissingData).toBe("notBreaching");
  });

  it("scales the API and web on CPU, within a ceiling, and leaves every count to the scaler", () => {
    const targets = Object.values(web.findResources("AWS::ApplicationAutoScaling::ScalableTarget")).map((t) => t.Properties);
    expect(targets.map((t) => [t.MinCapacity, t.MaxCapacity]).sort()).toEqual([
      [1, 2],
      [1, 3],
      [1, 4],
    ]);
    web.hasResourceProperties("AWS::ApplicationAutoScaling::ScalingPolicy", {
      TargetTrackingScalingPolicyConfiguration: Match.objectLike({ TargetValue: 60, ScaleInCooldown: 300, ScaleOutCooldown: 60 }),
    });
    // A deploy must not reset a scaled service to one task; the worker is not scaled.
    const services = Object.values(web.findResources("AWS::ECS::Service")).map((s) => s.Properties);
    expect(services.map((s) => s.DesiredCount)).toEqual([undefined, undefined, undefined]);
  });

  it("scales the worker to an exact task count for each band of waiting jobs", () => {
    const steps = Object.values(web.findResources("AWS::ApplicationAutoScaling::ScalingPolicy"))
      .map((p) => p.Properties.StepScalingPolicyConfiguration)
      .filter(Boolean);
    expect(steps.length).toBeGreaterThan(0);
    for (const s of steps) expect(s.AdjustmentType).toBe("ExactCapacity");
    const counts = steps.flatMap((s) => s.StepAdjustments.map((a: { ScalingAdjustment: number }) => a.ScalingAdjustment)).sort();
    expect(counts).toEqual([1, 2, 3]);
    const backlogAlarms = alarms.filter((a) => a.MetricName === "JobsWaiting");
    expect(backlogAlarms.length).toBe(2); // one to scale out, one to scale in
    for (const a of backlogAlarms) expect(a.Namespace).toBe("Atlas");
  });

  it("lets the worker publish metrics only into the Atlas namespace", () => {
    const policies = JSON.stringify(web.findResources("AWS::IAM::Policy"));
    expect(policies).toContain('"cloudwatch:PutMetricData"');
    expect(policies).toContain('"cloudwatch:namespace":"Atlas"');
    const json = JSON.stringify(web.findResources("AWS::ECS::TaskDefinition"));
    expect(json.match(/CLOUDWATCH_METRICS/g)).toHaveLength(1); // the worker's, nobody else's
  });
});

describe("mail stack", () => {
  const mail = Template.fromStack(new MailStack(new App(), "Mail", { env, domain: "example.com" }));

  it("verifies the domain with DKIM, and keeps it if the stack is deleted", () => {
    mail.hasResource("AWS::SES::EmailIdentity", {
      Properties: { EmailIdentity: "example.com", DkimSigningAttributes: Match.absent() },
      DeletionPolicy: "Retain",
    });
    expect(Object.keys(mail.findOutputs("*")).filter((k) => k.startsWith("DkimRecord"))).toHaveLength(3);
  });

  it("reports bounces and complaints to the worker's queue, and suppresses them at SES too", () => {
    mail.hasResourceProperties("AWS::SES::ConfigurationSet", {
      Name: "atlas",
      SuppressionOptions: { SuppressedReasons: ["BOUNCE", "COMPLAINT"] },
    });
    mail.hasResourceProperties("AWS::SES::EmailIdentity", { ConfigurationSetAttributes: { ConfigurationSetName: Match.anyValue() } });
    mail.hasResourceProperties("AWS::SES::ConfigurationSetEventDestination", {
      EventDestination: Match.objectLike({ MatchingEventTypes: ["bounce", "complaint"], Enabled: true }),
    });
    mail.hasResourceProperties("AWS::SNS::Subscription", { Protocol: "sqs", RawMessageDelivery: true });
    mail.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "atlas-email-events",
      SqsManagedSseEnabled: true,
      RedrivePolicy: Match.objectLike({ maxReceiveCount: 10 }),
    });
    // Only SES, from this account and this configuration set, may publish to the topic.
    mail.hasResourceProperties("AWS::SNS::TopicPolicy", {
      PolicyDocument: Match.objectLike({
        Statement: Match.arrayWith([
          Match.objectLike({ Principal: { Service: "ses.amazonaws.com" }, Condition: Match.objectLike({ StringEquals: Match.anyValue() }) }),
        ]),
      }),
    });
  });
});
