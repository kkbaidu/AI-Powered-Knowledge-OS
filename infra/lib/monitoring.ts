import { Duration } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as actions from "aws-cdk-lib/aws-cloudwatch-actions";
import type * as ecs from "aws-cdk-lib/aws-ecs";
import type * as elasticache from "aws-cdk-lib/aws-elasticache";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import type * as rds from "aws-cdk-lib/aws-rds";
import * as sns from "aws-cdk-lib/aws-sns";
import { Construct } from "constructs";

export interface MonitoringProps {
  loadBalancer: elbv2.ApplicationLoadBalancer;
  apiTargets: elbv2.ApplicationTargetGroup;
  webTargets: elbv2.ApplicationTargetGroup;
  api: ecs.FargateService;
  web: ecs.FargateService;
  worker: ecs.FargateService;
  database: rds.DatabaseInstance;
  cache: elasticache.CfnReplicationGroup;
  /** The namespace of the worker's queue metrics. */
  queueMetricNamespace: string;
}

// The alarms that page someone, the topic they go to, and one dashboard (ADR-030).
// Each alarm answers "is a user affected, or about to be?", not "is a number unusual?":
// an alarm nobody acts on teaches everyone to ignore the next one.
export class Monitoring extends Construct {
  readonly topic: sns.Topic;
  readonly alarms: cloudwatch.Alarm[] = [];

  constructor(scope: Construct, id: string, props: MonitoringProps) {
    super(scope, id);
    const { loadBalancer, apiTargets, webTargets, api, web, worker, database, cache, queueMetricNamespace } = props;

    // A fixed name, so a subscription made by hand (an email address, which stays out of
    // the repository) survives every deploy. Subscribing is a one-time step (ADR-030).
    this.topic = new sns.Topic(this, "Topic", { topicName: "atlas-alarms", displayName: "Atlas alarms" });
    const notify = new actions.SnsAction(this.topic);

    const alarm = (
      name: string,
      description: string,
      metric: cloudwatch.IMetric,
      threshold: number,
      operator: cloudwatch.ComparisonOperator,
      opts: { periods?: number; missing?: cloudwatch.TreatMissingData } = {},
    ) => {
      const a = new cloudwatch.Alarm(this, name, {
        alarmName: `atlas-${name.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()}`,
        alarmDescription: description,
        metric,
        threshold,
        comparisonOperator: operator,
        evaluationPeriods: opts.periods ?? 1,
        datapointsToAlarm: opts.periods ?? 1,
        // No data usually means no traffic, which is not a failure. The two "is it running"
        // alarms below say otherwise.
        treatMissingData: opts.missing ?? cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      a.addAlarmAction(notify);
      a.addOkAction(notify); // "resolved" is worth an email too
      this.alarms.push(a);
      return a;
    };
    const GT = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
    const LT = cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD;
    const fiveMinutes = Duration.minutes(5);

    // ---- Users see errors ----
    alarm(
      "ApiErrors",
      "The API answered 5 or more requests with a 5xx in 5 minutes.",
      apiTargets.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: fiveMinutes, statistic: "Sum" }),
      5,
      GT,
    );
    alarm(
      "LoadBalancerErrors",
      "The load balancer itself returned 5 or more 5xx in 5 minutes: no healthy target, or a target that crashed mid-request.",
      loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { period: fiveMinutes, statistic: "Sum" }),
      5,
      GT,
    );
    // Time to the first byte of the response, so a long streamed chat answer does not count.
    alarm(
      "ApiSlow",
      "The API's p95 time to first byte has been over 3 seconds for 15 minutes.",
      apiTargets.metrics.targetResponseTime({ period: fiveMinutes, statistic: "p95" }),
      3,
      GT,
      { periods: 3 },
    );

    // ---- Something is not running ----
    for (const [name, targets] of [
      ["ApiDown", apiTargets],
      ["WebDown", webTargets],
    ] as const) {
      alarm(
        name,
        `No healthy ${name === "ApiDown" ? "API" : "web"} task behind the load balancer for 2 minutes.`,
        targets.metrics.healthyHostCount({ period: Duration.minutes(1), statistic: "Minimum" }),
        1,
        LT,
        { periods: 2, missing: cloudwatch.TreatMissingData.BREACHING },
      );
    }
    // The worker serves no traffic, so nothing above notices it is gone. A running task
    // reports CPU every minute; no report at all means no task (a Spot interruption that
    // was not replaced, a crash loop). Missing data is the failure here.
    alarm(
      "WorkerDown",
      "No worker task has reported in 5 minutes: documents are not being processed.",
      worker.metricCpuUtilization({ period: fiveMinutes, statistic: "SampleCount" }),
      1,
      LT,
      { missing: cloudwatch.TreatMissingData.BREACHING },
    );

    // The worker is running but the work is not moving: a job has waited 15 minutes even
    // with the worker scaled out. Gemini down or rate-limited, a poison job, a full Valkey.
    const queueMetric = (metricName: string) =>
      new cloudwatch.Metric({
        namespace: queueMetricNamespace,
        metricName,
        dimensionsMap: { Queue: "all" },
        period: fiveMinutes,
        statistic: "Maximum",
      });
    alarm(
      "QueueStuck",
      "A job has waited over 15 minutes to start, for 10 minutes: documents or agent runs are not being processed.",
      queueMetric("OldestJobAgeSeconds"),
      15 * 60,
      GT,
      { periods: 2 },
    );

    // ---- The data is about to become the problem ----
    alarm(
      "DatabaseCpu",
      "Postgres CPU has been over 80% for 15 minutes (a t4g.micro also spends burst credits).",
      database.metricCPUUtilization({ period: fiveMinutes }),
      80,
      GT,
      { periods: 3 },
    );
    alarm(
      "DatabaseStorage",
      "Postgres has less than 2 GiB of free storage.",
      database.metricFreeStorageSpace({ period: fiveMinutes, statistic: "Minimum" }),
      2 * 1024 ** 3,
      LT,
    );
    // Valkey runs with noeviction (ADR-028): when memory is full it refuses writes, and
    // BullMQ can no longer add jobs. Warn well before that.
    alarm(
      "CacheMemory",
      "Valkey memory is over 80% used. At 100% it refuses writes and no job can be queued.",
      new cloudwatch.Metric({
        namespace: "AWS/ElastiCache",
        metricName: "DatabaseMemoryUsagePercentage",
        dimensionsMap: { ReplicationGroupId: cache.ref },
        period: fiveMinutes,
        statistic: "Maximum",
      }),
      80,
      GT,
    );

    // ---- One page to look at when an email arrives ----
    const dashboard = new cloudwatch.Dashboard(this, "Dashboard", {
      dashboardName: "Atlas",
      defaultInterval: Duration.hours(6),
    });
    const graph = (title: string, left: cloudwatch.IMetric[], right: cloudwatch.IMetric[] = []) =>
      new cloudwatch.GraphWidget({ title, left, right, width: 8, height: 6 });
    dashboard.addWidgets(
      new cloudwatch.AlarmStatusWidget({ title: "Alarms", alarms: this.alarms, width: 24, height: 3 }),
    );
    dashboard.addWidgets(
      graph(
        "Requests and errors",
        [loadBalancer.metrics.requestCount({ period: Duration.minutes(1), statistic: "Sum" })],
        [
          apiTargets.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, { period: Duration.minutes(1), statistic: "Sum" }),
          loadBalancer.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { period: Duration.minutes(1), statistic: "Sum" }),
        ],
      ),
      graph("API time to first byte (p50, p95)", [
        apiTargets.metrics.targetResponseTime({ statistic: "p50" }),
        apiTargets.metrics.targetResponseTime({ statistic: "p95" }),
      ]),
      graph("Healthy tasks", [
        apiTargets.metrics.healthyHostCount({ statistic: "Minimum" }),
        webTargets.metrics.healthyHostCount({ statistic: "Minimum" }),
      ]),
    );
    dashboard.addWidgets(
      graph("Service CPU %", [api.metricCpuUtilization(), web.metricCpuUtilization(), worker.metricCpuUtilization()]),
      graph("Service memory %", [api.metricMemoryUtilization(), web.metricMemoryUtilization(), worker.metricMemoryUtilization()]),
      graph(
        "Postgres",
        [database.metricCPUUtilization()],
        [database.metric("DatabaseConnections", { statistic: "Maximum" })],
      ),
    );
    dashboard.addWidgets(
      graph("Queue: jobs waiting, oldest wait (s)", [queueMetric("JobsWaiting")], [queueMetric("OldestJobAgeSeconds")]),
      graph("Worker tasks", [worker.metricCpuUtilization({ statistic: "SampleCount", period: Duration.minutes(1), label: "Running tasks" })]),
    );
  }
}
