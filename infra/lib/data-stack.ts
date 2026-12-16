import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as elasticache from "aws-cdk-lib/aws-elasticache";
import * as rds from "aws-cdk-lib/aws-rds";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";

// Everything that holds data, or that the data is reached through. Kept apart from the
// app so that redeploying or even deleting the app stack can never touch a database,
// and protected from deletion as a whole (ADR-028).
export class DataStack extends Stack {
  readonly vpc: ec2.Vpc;
  /** Admit nothing yet. The app stack adds a rule for its containers to each. */
  readonly databaseSecurityGroup: ec2.SecurityGroup;
  readonly cacheSecurityGroup: ec2.SecurityGroup;
  readonly database: rds.DatabaseInstance;
  readonly databaseName = "atlas";
  readonly cache: elasticache.CfnReplicationGroup;
  readonly cacheAuthToken: secretsmanager.Secret;
  readonly documents: s3.Bucket;
  readonly jwtSecret: secretsmanager.Secret;

  constructor(scope: Construct, id: string, props: StackProps) {
    super(scope, id, { ...props, terminationProtection: true });

    // Two zones (a load balancer and a DB subnet group need two). Public subnets for the
    // load balancer and the containers, isolated ones for the data: no route to or from
    // the internet at all. No NAT gateway: containers get public IPs instead, behind a
    // security group that admits only the load balancer (ADR-028, cost).
    this.vpc = new ec2.Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      restrictDefaultSecurityGroup: true,
      subnetConfiguration: [
        { name: "public", subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: "data", subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    const dataSubnets = { subnetType: ec2.SubnetType.PRIVATE_ISOLATED };

    // ---- Postgres, with pgvector (enabled by the first migration) ----
    // The rule admitting the app's containers is declared in the app stack: this stack
    // is deployed first and must not refer to anything in it.
    const dbSg = new ec2.SecurityGroup(this, "DatabaseSg", {
      vpc: this.vpc,
      description: "Atlas Postgres: app containers only",
      allowAllOutbound: false,
    });
    this.databaseSecurityGroup = dbSg;

    this.database = new rds.DatabaseInstance(this, "Database", {
      engine: rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_17 }),
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      vpc: this.vpc,
      vpcSubnets: dataSubnets,
      securityGroups: [dbSg],
      publiclyAccessible: false,
      databaseName: this.databaseName,
      // The password lives only in Secrets Manager; containers receive it at start.
      credentials: rds.Credentials.fromGeneratedSecret("atlas", { secretName: "atlas/database" }),
      allocatedStorage: 20,
      maxAllocatedStorage: 50,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      multiAz: false,
      // Seven days of point-in-time recovery, to any second (ADR-033). Kept when the
      // instance is deleted, until they expire: deleting the database must not delete
      // the way back.
      backupRetention: Duration.days(7),
      deleteAutomatedBackups: false,
      deletionProtection: true,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      // Every connection must use TLS (the default since Postgres 15, stated so it stays).
      parameters: { "rds.force_ssl": "1" },
      autoMinorVersionUpgrade: true,
    });

    // ---- Valkey (Redis-compatible): BullMQ queues and rate limits ----
    const cacheSg = new ec2.SecurityGroup(this, "CacheSg", {
      vpc: this.vpc,
      description: "Atlas Valkey: app containers only",
      allowAllOutbound: false,
    });
    this.cacheSecurityGroup = cacheSg;

    const cacheSubnets = new elasticache.CfnSubnetGroup(this, "CacheSubnets", {
      description: "Atlas Valkey",
      subnetIds: this.vpc.selectSubnets(dataSubnets).subnetIds,
    });
    // BullMQ must never have its jobs evicted to make room: refuse writes instead.
    const cacheParams = new elasticache.CfnParameterGroup(this, "CacheParams", {
      cacheParameterGroupFamily: "valkey8",
      description: "Atlas: noeviction for BullMQ",
      properties: { "maxmemory-policy": "noeviction" },
    });
    // An AUTH token on top of the security group: reaching the port is not enough.
    this.cacheAuthToken = new secretsmanager.Secret(this, "CacheAuthToken", {
      secretName: "atlas/cache-auth-token",
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });
    this.cache = new elasticache.CfnReplicationGroup(this, "Cache", {
      replicationGroupDescription: "Atlas queues and rate limits",
      engine: "valkey",
      engineVersion: "8.0",
      cacheNodeType: "cache.t4g.micro",
      numCacheClusters: 1,
      automaticFailoverEnabled: false,
      cacheSubnetGroupName: cacheSubnets.ref,
      cacheParameterGroupName: cacheParams.ref,
      securityGroupIds: [cacheSg.securityGroupId],
      transitEncryptionEnabled: true,
      atRestEncryptionEnabled: true,
      authToken: this.cacheAuthToken.secretValue.unsafeUnwrap(), // a {{resolve:secretsmanager}} reference, not the value
      snapshotRetentionLimit: 1,
    });

    // ---- Documents: private, encrypted, TLS only ----
    this.documents = new s3.Bucket(this, "Documents", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      // A deleted or overwritten file stays recoverable for 30 days (ADR-033). A delete
      // only adds a marker; the old version is removed by the rule below, not by anyone.
      versioned: true,
      lifecycleRules: [
        { abortIncompleteMultipartUploadAfter: Duration.days(7) },
        { noncurrentVersionExpiration: Duration.days(30), expiredObjectDeleteMarker: true },
      ],
    });

    // Signs access tokens. Generated here, never seen by anyone.
    this.jwtSecret = new secretsmanager.Secret(this, "JwtSecret", {
      secretName: "atlas/jwt-access-secret",
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
    });

    // For deploy/restore-drill.sh.
    new CfnOutput(this, "DatabaseIdentifier", { value: this.database.instanceIdentifier });
  }
}
