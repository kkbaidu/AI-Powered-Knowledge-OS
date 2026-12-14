// The release function's code (Node.js 22 on Lambda, whose runtime includes the AWS SDK).
// Starts the release task (migrations, seed: apps/api/src/release.ts) and waits for it to
// stop. Anything but exit code 0 throws, which fails the deploy before services update.
export const RUN_RELEASE_TASK = `
const { ECSClient, RunTaskCommand, DescribeTasksCommand } = require("@aws-sdk/client-ecs");
const ecs = new ECSClient({});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.handler = async () => {
  const { CLUSTER, TASK_DEFINITION, SUBNETS, SECURITY_GROUP } = process.env;
  const started = await ecs.send(new RunTaskCommand({
    cluster: CLUSTER,
    taskDefinition: TASK_DEFINITION,
    launchType: "FARGATE",
    networkConfiguration: {
      awsvpcConfiguration: { subnets: SUBNETS.split(","), securityGroups: [SECURITY_GROUP], assignPublicIp: "ENABLED" },
    },
  }));
  const task = started.tasks && started.tasks[0];
  if (!task) throw new Error("Release task did not start: " + JSON.stringify(started.failures));
  console.log("Release task started", task.taskArn);

  for (;;) {
    await sleep(10000);
    const { tasks } = await ecs.send(new DescribeTasksCommand({ cluster: CLUSTER, tasks: [task.taskArn] }));
    const t = tasks[0];
    if (t.lastStatus !== "STOPPED") continue;
    const code = t.containers[0].exitCode;
    console.log("Release task stopped", { code, reason: t.stoppedReason });
    if (code !== 0) throw new Error("Release failed (exit " + code + "): " + (t.stoppedReason || "see the Release log group"));
    return { ok: true };
  }
};
`;
