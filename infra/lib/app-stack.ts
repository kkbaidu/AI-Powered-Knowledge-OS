import { ArnFormat, CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as appscaling from "aws-cdk-lib/aws-applicationautoscaling";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as triggers from "aws-cdk-lib/triggers";
import type { Construct } from "constructs";
import type { DataStack } from "./data-stack.js";
import { Monitoring } from "./monitoring.js";
import { EMAIL_EVENTS_QUEUE } from "./mail-stack.js";
import { RUN_RELEASE_TASK } from "./release-task.js";

/** Where the worker publishes its queue backlog (apps/api/src/infra/queueMetrics.ts). */
export const QUEUE_METRIC_NAMESPACE = "Atlas";

export interface AppStackProps extends StackProps {
  data: DataStack;
  /** ghcr.io/<owner>/atlas-api and atlas-web. */
  imageRepository: string;
  /** An immutable tag from the publish workflow: sha-<commit>. */
  imageTag: string;
  /** The secret holding the Gemini API key, created by hand before the first deploy. */
  geminiSecretName: string;
  /**
   * Google sign-in and the Drive and Calendar connectors (ADR-045), both created by hand with
   * deploy/set-google-oauth.sh: a JSON secret {clientId, clientSecret}, and the 32-byte key
   * that seals their tokens. Left out, Google is off: the button, Drive and Calendar are hidden.
   */
  google?: { oauthSecretName: string; connectorKeySecretName: string };
  /**
   * Email through Amazon SES (ADR-047): the domain verified by the AtlasMail stack, and the
   * From address on it, e.g. "Atlas <no-reply@example.com>".
   */
  mail: { domain: string; from: string };
}

// The running app: containers, the load balancer in front of them, and CloudFront in
// front of that for HTTPS. Holds no data, so it can be replaced or deleted freely.
export class AppStack extends Stack {
  constructor(scope: Construct, id: string, props: AppStackProps) {
    super(scope, id, props);
    const { data } = props;
    const vpc = data.vpc;
    const publicSubnets = { subnetType: ec2.SubnetType.PUBLIC };

    const cluster = new ecs.Cluster(this, "Cluster", { vpc, enableFargateCapacityProviders: true });

    // Every container runs in this group. The load balancer's rules into it are added when
    // the services are attached; the data's rules for it are declared here, on the data
    // stack's groups, so that stack never refers to this one (no dependency cycle).
    const appSg = new ec2.SecurityGroup(this, "AppSg", { vpc, description: "Atlas containers (API, worker, web, release)" });
    for (const [name, group, port] of [
      ["Database", data.databaseSecurityGroup, 5432],
      ["Cache", data.cacheSecurityGroup, 6379],
    ] as const) {
      new ec2.CfnSecurityGroupIngress(this, `AppTo${name}`, {
        groupId: group.securityGroupId,
        sourceSecurityGroupId: appSg.securityGroupId,
        ipProtocol: "tcp",
        fromPort: port,
        toPort: port,
        description: `${name} from the app containers`,
      });
    }

    // ---- What every API-image container gets ----
    const gemini = secretsmanager.Secret.fromSecretNameV2(this, "GeminiKey", props.geminiSecretName);
    const dbSecret = data.database.secret!;
    const environment: Record<string, string> = {
      NODE_ENV: "production",
      POSTGRES_HOST: data.database.dbInstanceEndpointAddress,
      POSTGRES_PORT: data.database.dbInstanceEndpointPort,
      POSTGRES_DB: data.databaseName,
      POSTGRES_SSL: "true",
      REDIS_HOST: data.cache.attrPrimaryEndPointAddress,
      REDIS_PORT: data.cache.attrPrimaryEndPointPort,
      REDIS_TLS: "true",
      S3_BUCKET: data.documents.bucketName,
      AWS_REGION: this.region,
      // CloudFront, then the load balancer: the client's address is two entries from the
      // right of X-Forwarded-For. Whatever a client puts further left is ignored.
      TRUST_PROXY_HOPS: "2",
      // Every API-image container checks these at start; only the worker sends.
      MAIL_TRANSPORT: "ses",
      MAIL_FROM: props.mail.from,
      // Bounces and complaints, from the queue the mail stack keeps (ADR-054).
      EMAIL_EVENTS_QUEUE_URL: `https://sqs.${this.region}.${this.urlSuffix}/${this.account}/${EMAIL_EVENTS_QUEUE}`,
    };
    const secrets: Record<string, ecs.Secret> = {
      POSTGRES_USER: ecs.Secret.fromSecretsManager(dbSecret, "username"),
      POSTGRES_PASSWORD: ecs.Secret.fromSecretsManager(dbSecret, "password"),
      REDIS_PASSWORD: ecs.Secret.fromSecretsManager(data.cacheAuthToken),
      JWT_ACCESS_SECRET: ecs.Secret.fromSecretsManager(data.jwtSecret),
      GEMINI_API_KEY: ecs.Secret.fromSecretsManager(gemini),
    };

    const apiImage = ecs.ContainerImage.fromRegistry(`${props.imageRepository}/atlas-api:${props.imageTag}`);
    const webImage = ecs.ContainerImage.fromRegistry(`${props.imageRepository}/atlas-web:${props.imageTag}`);

    // One task definition per role. All share the API image's permissions on the bucket;
    // the web app needs none.
    const apiTask = (name: string, cpu: number, memoryLimitMiB: number, command: string[], port?: number) => {
      const task = new ecs.FargateTaskDefinition(this, `${name}Task`, {
        cpu,
        memoryLimitMiB,
        runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      });
      task.addContainer(name, {
        image: apiImage,
        command,
        environment,
        secrets,
        logging: ecs.LogDrivers.awsLogs({
          streamPrefix: name.toLowerCase(),
          logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_MONTH }),
        }),
        portMappings: port ? [{ containerPort: port }] : [],
        stopTimeout: Duration.seconds(30), // time to finish in-flight work after SIGTERM
      });
      data.documents.grantReadWrite(task.taskRole);
      return task;
    };

    const apiTaskDef = apiTask("Api", 512, 1024, ["node", "--import", "./dist/telemetry/instrumentation.js", "dist/server.js"], 4000);
    const workerTaskDef = apiTask("Worker", 512, 1024, ["node", "--import", "./dist/telemetry/instrumentation.js", "dist/worker.js"]);

    // Email: the worker may send through SES, and only as the verified domain.
    workerTaskDef.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["ses:SendEmail"],
        resources: [this.formatArn({ service: "ses", resource: "identity", resourceName: props.mail.domain })],
      }),
    );
    // And reads what SES reports back: receive and delete on that one queue, nothing more.
    workerTaskDef.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["sqs:ReceiveMessage", "sqs:DeleteMessage"],
        resources: [this.formatArn({ service: "sqs", resource: EMAIL_EVENTS_QUEUE, arnFormat: ArnFormat.NO_RESOURCE_NAME })],
      }),
    );

    // Google: the API signs people in, connects Drive and Calendar, and sends dates; the worker syncs Drive. The
    // release task needs neither, so it doesn't get them.
    if (props.google) {
      const oauth = secretsmanager.Secret.fromSecretNameV2(this, "GoogleOAuth", props.google.oauthSecretName);
      const connectorKey = secretsmanager.Secret.fromSecretNameV2(this, "ConnectorKey", props.google.connectorKeySecretName);
      for (const task of [apiTaskDef, workerTaskDef]) {
        const container = task.defaultContainer!;
        container.addSecret("GOOGLE_CLIENT_ID", ecs.Secret.fromSecretsManager(oauth, "clientId"));
        container.addSecret("GOOGLE_CLIENT_SECRET", ecs.Secret.fromSecretsManager(oauth, "clientSecret"));
        container.addSecret("CONNECTOR_SECRET_KEY", ecs.Secret.fromSecretsManager(connectorKey));
      }
    }
    const releaseTaskDef = apiTask("Release", 256, 512, ["node", "dist/release.js"]);

    // The worker publishes its queue backlog, which its scaling reads (ADR-031). Only into
    // the Atlas namespace: PutMetricData has no resource to scope it to, only this condition.
    workerTaskDef.defaultContainer!.addEnvironment("CLOUDWATCH_METRICS", "true");
    workerTaskDef.taskRole.addToPrincipalPolicy(
      new iam.PolicyStatement({
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: { StringEquals: { "cloudwatch:namespace": QUEUE_METRIC_NAMESPACE } },
      }),
    );

    const webTaskDef = new ecs.FargateTaskDefinition(this, "WebTask", {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
    });
    webTaskDef.addContainer("Web", {
      image: webImage,
      environment: { NODE_ENV: "production" },
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: "web",
        logGroup: new logs.LogGroup(this, "WebLogs", { retention: logs.RetentionDays.ONE_MONTH }),
      }),
      portMappings: [{ containerPort: 3000 }],
    });

    // ---- Load balancer: reachable only from CloudFront ----
    const albSg = new ec2.SecurityGroup(this, "LoadBalancerSg", { vpc, description: "Atlas ALB: CloudFront only" });
    const cloudFrontRanges = ec2.PrefixList.fromLookup(this, "CloudFrontOrigins", {
      prefixListName: "com.amazonaws.global.cloudfront.origin-facing",
    });
    albSg.addIngressRule(ec2.Peer.prefixList(cloudFrontRanges.prefixListId), ec2.Port.tcp(80), "CloudFront origin-facing");


    const alb = new elbv2.ApplicationLoadBalancer(this, "LoadBalancer", {
      vpc,
      vpcSubnets: publicSubnets,
      internetFacing: true,
      securityGroup: albSg,
      idleTimeout: Duration.minutes(5), // chat answers stream for a while
      dropInvalidHeaderFields: true,
    });

    // The prefix list admits every CloudFront distribution, anyone's. This header, which
    // only our distribution sends, narrows it to ours.
    const originSecret = new secretsmanager.Secret(this, "OriginVerify", {
      secretName: "atlas/origin-verify",
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
    });
    const originHeader = "X-Origin-Verify";
    const fromOurCloudFront = elbv2.ListenerCondition.httpHeader(originHeader, [originSecret.secretValue.unsafeUnwrap()]);

    const listener = alb.addListener("Http", {
      port: 80,
      open: false, // the security group above decides who may connect
      defaultAction: elbv2.ListenerAction.fixedResponse(403, { contentType: "text/plain", messageBody: "Forbidden" }),
    });

    // ---- Services ----
    // A scaled service leaves desiredCount out: CloudFormation then keeps whatever count
    // is running, instead of resetting it to 1 on every deploy and undoing the scaling.
    const service = (name: string, taskDefinition: ecs.FargateTaskDefinition, opts: { spot?: boolean; scaled?: boolean } = {}) =>
      new ecs.FargateService(this, name, {
        cluster,
        taskDefinition,
        desiredCount: opts.scaled ? undefined : 1,
        assignPublicIp: true, // to pull images and call Gemini without a NAT gateway
        vpcSubnets: publicSubnets,
        securityGroups: [appSg],
        minHealthyPercent: 100,
        maxHealthyPercent: 200,
        circuitBreaker: { enable: true, rollback: true },
        capacityProviderStrategies: [{ capacityProvider: opts.spot ? "FARGATE_SPOT" : "FARGATE", weight: 1 }],
      });

    const api = service("ApiService", apiTaskDef, { scaled: true });
    const web = service("WebService", webTaskDef, { scaled: true });
    // Spot: about 70% cheaper. An interruption gives two minutes' notice (SIGTERM); a job
    // in progress is retried, and the database counts its attempts (ADR-011).
    const worker = service("WorkerService", workerTaskDef, { spot: true, scaled: true });

    const apiTargets = listener.addTargets("Api", {
      priority: 10,
      conditions: [fromOurCloudFront, elbv2.ListenerCondition.pathPatterns(["/api/v1/*"])],
      port: 4000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [api],
      // Liveness, not readiness: a database outage must not take every API task out of
      // service, which would only turn errors into "no healthy targets" (ADR-024).
      healthCheck: { path: "/api/v1/health/live", healthyThresholdCount: 2, interval: Duration.seconds(15) },
      deregistrationDelay: Duration.seconds(30),
    });
    const webTargets = listener.addTargets("Web", {
      priority: 20,
      conditions: [fromOurCloudFront, elbv2.ListenerCondition.pathPatterns(["/*"])],
      port: 3000,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [web],
      healthCheck: { path: "/", healthyThresholdCount: 2, interval: Duration.seconds(15) },
      deregistrationDelay: Duration.seconds(30),
    });

    // ---- Autoscaling: on CPU, between one task and a small ceiling ----
    // Out fast (a minute), in slowly (five): adding a task costs cents, while removing one
    // too early under a burst means errors. The ceilings cap the bill as much as the load.
    // The worker is not scaled on CPU: it mostly waits on Gemini, so its CPU says little
    // about the queue behind it (ADR-030). It is scaled on the backlog instead, below.
    for (const [svc, max, target] of [
      [api, 4, 60],
      [web, 2, 70],
    ] as const) {
      svc
        .autoScaleTaskCount({ minCapacity: 1, maxCapacity: max })
        .scaleOnCpuUtilization("Cpu", {
          targetUtilizationPercent: target,
          scaleOutCooldown: Duration.minutes(1),
          scaleInCooldown: Duration.minutes(5),
        });
    }

    // The worker: an exact number of tasks for each band of waiting jobs, across both queues.
    // Each task works on two documents and one agent run at a time. Scale-in only removes
    // idle tasks: a task with a job running is protected (ADR-031).
    const backlog = new cloudwatch.Metric({
      namespace: QUEUE_METRIC_NAMESPACE,
      metricName: "JobsWaiting",
      dimensionsMap: { Queue: "all" },
      period: Duration.minutes(1),
      statistic: "Maximum", // every task publishes the same number
    });
    worker.autoScaleTaskCount({ minCapacity: 1, maxCapacity: 3 }).scaleOnMetric("Backlog", {
      metric: backlog,
      adjustmentType: appscaling.AdjustmentType.EXACT_CAPACITY,
      scalingSteps: [
        { upper: 5, change: 1 },
        { lower: 5, change: 2 },
        { lower: 20, change: 3 },
      ],
      evaluationPeriods: 2, // two minutes in a row, so one burst does not flap it
      cooldown: Duration.minutes(2),
      metricAggregationType: appscaling.MetricAggregationType.MAXIMUM,
    });

    // ---- CloudFront: HTTPS on its own domain, no certificate or domain to buy ----
    const origin = new origins.HttpOrigin(alb.loadBalancerDnsName, {
      protocolPolicy: cloudfront.OriginProtocolPolicy.HTTP_ONLY,
      customHeaders: { [originHeader]: originSecret.secretValue.unsafeUnwrap() },
      readTimeout: Duration.seconds(60), // the most CloudFront allows without a quota increase
      keepaliveTimeout: Duration.seconds(60),
    });
    const passThrough: cloudfront.BehaviorOptions = {
      origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
      // Nothing dynamic is cached: answers, documents and sessions differ per person.
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER,
    };
    const distribution = new cloudfront.Distribution(this, "Cdn", {
      comment: "Atlas",
      defaultBehavior: passThrough,
      additionalBehaviors: {
        "/api/v1/*": passThrough,
        // Next.js build output: file names carry a content hash, so cache them hard.
        "/_next/static/*": {
          origin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        },
      },
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
    });

    // Links in emails point at the site (ADR-036). The API refuses to start without it in
    // production. SMTP settings come with the choice of provider, at go-live.
    for (const task of [apiTaskDef, workerTaskDef, releaseTaskDef]) {
      task.defaultContainer!.addEnvironment("APP_URL", `https://${distribution.distributionDomainName}`);
    }

    // ---- Release: migrations before the new version takes traffic ----
    // A function that runs the release task and waits for it, on every deploy that
    // changes the task (a new image tag, new settings). If it fails, the deploy stops
    // here and the running services are left as they were.
    const runRelease = new triggers.TriggerFunction(this, "RunRelease", {
      runtime: lambda.Runtime.NODEJS_22_X,
      handler: "index.handler",
      code: lambda.Code.fromInline(RUN_RELEASE_TASK),
      timeout: Duration.minutes(15),
      environment: {
        CLUSTER: cluster.clusterArn,
        TASK_DEFINITION: releaseTaskDef.taskDefinitionArn,
        SUBNETS: vpc.selectSubnets(publicSubnets).subnetIds.join(","),
        SECURITY_GROUP: appSg.securityGroupId,
      },
      executeOnHandlerChange: true,
      executeBefore: [api, worker],
    });
    runRelease.addToRolePolicy(
      new iam.PolicyStatement({ actions: ["ecs:RunTask"], resources: [releaseTaskDef.taskDefinitionArn] }),
    );
    runRelease.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["ecs:DescribeTasks"],
        resources: ["*"],
        conditions: { ArnEquals: { "ecs:cluster": cluster.clusterArn } },
      }),
    );
    runRelease.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["iam:PassRole"],
        resources: [releaseTaskDef.taskRole.roleArn, releaseTaskDef.obtainExecutionRole().roleArn],
      }),
    );

    const monitoring = new Monitoring(this, "Monitoring", {
      loadBalancer: alb,
      apiTargets,
      webTargets,
      api,
      web,
      worker,
      database: data.database,
      cache: data.cache,
      queueMetricNamespace: QUEUE_METRIC_NAMESPACE,
    });

    new CfnOutput(this, "Url", { value: `https://${distribution.distributionDomainName}` });
    new CfnOutput(this, "ClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "WorkerServiceName", { value: worker.serviceName });
    new CfnOutput(this, "AlarmTopicArn", { value: monitoring.topic.topicArn });
    // For one-off tasks such as deploy/restore-drill.sh: the release task (the API image,
    // its settings and secrets), and where the release function runs it.
    new CfnOutput(this, "ReleaseTaskDefinition", { value: releaseTaskDef.taskDefinitionArn });
    new CfnOutput(this, "TaskSubnets", { value: vpc.selectSubnets(publicSubnets).subnetIds.join(",") });
    new CfnOutput(this, "TaskSecurityGroup", { value: appSg.securityGroupId });
  }
}
