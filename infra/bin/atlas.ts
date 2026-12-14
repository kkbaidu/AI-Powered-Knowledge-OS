import { App, Tags } from "aws-cdk-lib";
import { AppStack } from "../lib/app-stack.js";
import { DataStack } from "../lib/data-stack.js";

// Deploy with: pnpm --filter @atlas/infra cdk deploy --all -c imageTag=sha-<commit>
// (ADR-028 and the README describe the first deploy).
const app = new App();

const account = process.env.CDK_DEFAULT_ACCOUNT;
const region = process.env.CDK_DEFAULT_REGION ?? "eu-north-1";
const env = { account, region };

const imageTag = app.node.tryGetContext("imageTag") as string | undefined;
if (!imageTag || !/^sha-[0-9a-f]{7,40}$/.test(imageTag)) {
  // An immutable tag only: with "main", ECS would never notice a new image, and nobody
  // could say which commit is running.
  throw new Error("Pass the image to deploy: -c imageTag=sha-<commit> (published by .github/workflows/publish.yml)");
}

const data = new DataStack(app, "AtlasData", { env, description: "Atlas: network, Postgres, Valkey, S3, secrets" });
new AppStack(app, "AtlasApp", {
  env,
  description: "Atlas: containers, load balancer, CloudFront",
  data,
  imageRepository: (app.node.tryGetContext("imageRepository") as string | undefined) ?? "ghcr.io/kkbaidu",
  imageTag,
  geminiSecretName: "atlas/gemini-api-key",
});

Tags.of(app).add("project", "atlas");
