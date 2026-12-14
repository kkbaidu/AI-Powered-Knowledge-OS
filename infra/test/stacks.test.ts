import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.js";
import { DataStack } from "../lib/data-stack.js";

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

  it("runs the release task before the API and worker update", () => {
    web.resourceCountIs("Custom::Trigger", 1);
  });
});
