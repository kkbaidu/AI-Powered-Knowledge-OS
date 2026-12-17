import { App, Tags } from "aws-cdk-lib";
import { AppStack } from "../lib/app-stack.js";
import { CiStack } from "../lib/ci-stack.js";
import { DataStack } from "../lib/data-stack.js";
import { MailStack } from "../lib/mail-stack.js";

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

// Email through Amazon SES (ADR-047): the domain and the From address, from cdk.json.
const mailDomain = app.node.tryGetContext("mailDomain") as string | undefined;
const mailFrom = app.node.tryGetContext("mailFrom") as string | undefined;
if (!mailDomain || !mailFrom?.includes(`@${mailDomain}`)) {
  // Production mails real people: without a verified domain nobody could confirm an account.
  throw new Error('Set "mailDomain" (example.com) and "mailFrom" ("Atlas <no-reply@example.com>") in infra/cdk.json (ADR-047)');
}

// Deployed once by hand, before the app; never deleted with it.
new MailStack(app, "AtlasMail", { env, description: "Atlas: the domain SES sends email as", domain: mailDomain });

const data = new DataStack(app, "AtlasData", { env, description: "Atlas: network, Postgres, Valkey, S3, secrets" });
new AppStack(app, "AtlasApp", {
  env,
  description: "Atlas: containers, load balancer, CloudFront",
  data,
  imageRepository: (app.node.tryGetContext("imageRepository") as string | undefined) ?? "ghcr.io/kkbaidu",
  imageTag,
  geminiSecretName: "atlas/gemini-api-key",
  mail: { domain: mailDomain, from: mailFrom },
  // Off until its secrets exist (deploy/set-google-oauth.sh); then set "google": true in
  // cdk.json, so CI deploys keep it on. On without the secrets, the API and worker can't start.
  google: [true, "true"].includes(app.node.tryGetContext("google") as boolean | string)
    ? { oauthSecretName: "atlas/google-oauth", connectorKeySecretName: "atlas/connector-secret-key" }
    : undefined,
});

// The role GitHub Actions deploys with (.github/workflows/deploy.yml). Deployed once by
// hand; it does not depend on the other two.
new CiStack(app, "AtlasCi", {
  env,
  description: "Atlas: GitHub Actions deploy role (OIDC)",
  githubRepository: "kkbaidu/AI-Powered-Knowledge-OS",
  // Immutable subject: the owner's and the repository's ids, which survive renames.
  githubSubjectPrefix: "repo:kkbaidu@102754766/AI-Powered-Knowledge-OS@1408731976",
  githubEnvironment: "production",
});

Tags.of(app).add("project", "atlas");
