import { readFileSync } from "node:fs";
import { App, type Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { AppStack } from "../lib/app-stack.js";
import { CiStack } from "../lib/ci-stack.js";
import { DataStack } from "../lib/data-stack.js";
import { MailStack } from "../lib/mail-stack.js";

// ADR-032: what CloudFormation may do when deploying, and the boundary every role carries.
const cdkJson = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8"));
const policy = JSON.parse(readFileSync(new URL("../policies/cfn-execution.json", import.meta.url), "utf8"));
const boundary = JSON.parse(readFileSync(new URL("../policies/permissions-boundary.json", import.meta.url), "utf8"));
type Statement = { Sid: string; Effect: string; Action?: string | string[]; NotAction?: string[]; Resource: string | string[]; Condition?: Record<string, Record<string, unknown>> };
const statements = policy.Statement as Statement[];
const list = (v: string | string[] | undefined) => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

describe("every role the stacks create", () => {
  // The same context cdk.json gives the real app.
  const app = new App({ context: { "@aws-cdk/core:permissionsBoundary": cdkJson.context["@aws-cdk/core:permissionsBoundary"] } });
  const env = { account: "123456789012", region: "eu-north-1" };
  const data = new DataStack(app, "AtlasData", { env });
  const stacks: Stack[] = [
    data,
    new AppStack(app, "AtlasApp", { env, data, imageRepository: "ghcr.io/example", imageTag: "sha-1234567", geminiSecretName: "atlas/gemini-api-key", mail: { domain: "example.com", from: "Atlas <no-reply@example.com>" } }),
    new MailStack(app, "AtlasMail", { env, domain: "example.com" }),
    new CiStack(app, "AtlasCi", { env, githubRepository: "example/atlas", githubSubjectPrefix: "repo:example@1/atlas@2", githubEnvironment: "production" }),
  ];
  const roles = stacks.flatMap((s) => Object.values(Template.fromStack(s).findResources("AWS::IAM::Role")).map((r) => r.Properties));

  it("carries CDK's permissions boundary, or the execution role could not create it", () => {
    expect(roles.length).toBeGreaterThan(5);
    for (const role of roles) {
      expect(JSON.stringify(role.PermissionsBoundary)).toContain(":iam::123456789012:policy/atlas-permissions-boundary");
    }
  });

  it("has a name the execution policy covers", () => {
    // Unnamed roles are named by CloudFormation after their stack, which starts with "Atlas".
    for (const s of stacks) expect(s.stackName).toMatch(/^Atlas/);
    for (const role of roles) if (role.RoleName) expect(role.RoleName).toMatch(/^atlas-/);
  });
});

describe("the CloudFormation execution policy", () => {
  const allows = statements.filter((s) => s.Effect === "Allow");

  it("allows no action on everything: each service is named", () => {
    for (const s of allows) expect(list(s.Action)).not.toContain("*");
  });

  it("gives no IAM wildcard, and cannot touch managed policies or CDK's own roles", () => {
    const iamActions = allows.flatMap((s) => list(s.Action)).filter((a) => a.startsWith("iam:"));
    expect(iamActions).not.toContain("iam:*");
    for (const a of ["iam:CreatePolicy", "iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:CreateUser", "iam:CreateAccessKey"]) {
      expect(iamActions).not.toContain(a);
    }
    for (const s of allows) {
      const writes = list(s.Action).filter((a) => a.startsWith("iam:") && !/^iam:(Get|List)/.test(a));
      if (writes.length === 0 || writes.every((a) => a === "iam:CreateServiceLinkedRole")) continue;
      for (const r of list(s.Resource)) expect(r).toMatch(/:role\/(Atlas|atlas-)\*$|:oidc-provider\/token\.actions\.githubusercontent\.com$/);
    }
  });

  it("grants permissions only to roles inside the boundary", () => {
    const granting = ["iam:CreateRole", "iam:PutRolePolicy", "iam:PutRolePermissionsBoundary", "iam:AttachRolePolicy"];
    for (const s of allows.filter((st) => list(st.Action).some((a) => granting.includes(a)))) {
      expect(s.Condition?.StringEquals?.["iam:PermissionsBoundary"]).toBe(
        "arn:aws:iam::${ACCOUNT}:policy/atlas-permissions-boundary",
      );
    }
  });

  it("lets CloudFormation read the Atlas stacks, to resolve the app's imports from the data stack", () => {
    // The first deploy under this policy failed without it: CloudFormation itself calls
    // DescribeStacks on AtlasData for every Fn::ImportValue (ADR-032).
    const read = statements.find((s) => s.Sid === "ResolveImportsBetweenAtlasStacks")!;
    expect(read.Action).toBe("cloudformation:DescribeStacks");
    expect(read.Resource).toBe("arn:aws:cloudformation:${REGION}:${ACCOUNT}:stack/Atlas*/*");
  });

  it("refuses every other region, except the global services", () => {
    const deny = statements.find((s) => s.Sid === "OnlyThisRegion")!;
    expect(deny.Effect).toBe("Deny");
    expect(deny.NotAction).toEqual(["iam:*", "cloudfront:*", "sts:*"]);
    expect(deny.Condition).toEqual({ StringNotEquals: { "aws:RequestedRegion": "${REGION}" } });
  });

  it("cannot edit itself or the boundary: only an administrator, outside CI, can widen them", () => {
    const iamActions = allows.flatMap((s) => list(s.Action));
    for (const a of ["iam:CreatePolicyVersion", "iam:SetDefaultPolicyVersion", "iam:DeletePolicy"]) expect(iamActions).not.toContain(a);
  });

  it("stays within IAM's size limit for a managed policy", () => {
    expect(JSON.stringify(policy).length).toBeLessThan(6144);
  });
});

describe("the permissions boundary", () => {
  const st = boundary.Statement as Statement[];
  const self = "arn:aws:iam::${ACCOUNT}:policy/atlas-permissions-boundary";

  it("is the boundary cdk.json gives every role", () => {
    expect(cdkJson.context["@aws-cdk/core:permissionsBoundary"]).toEqual({ name: "atlas-permissions-boundary" });
  });

  it("refuses any new role or user that does not carry it", () => {
    const deny = st.find((s) => s.Sid === "NewRolesAndUsersMustCarryThisBoundary")!;
    expect(deny.Effect).toBe("Deny");
    expect(list(deny.Action)).toEqual(expect.arrayContaining(["iam:CreateRole", "iam:CreateUser", "iam:PutRolePermissionsBoundary"]));
    expect(deny.Condition).toEqual({ StringNotEquals: { "iam:PermissionsBoundary": self } });
  });

  it("cannot be removed, and neither it nor the deploy policy can be edited from inside", () => {
    expect(list(st.find((s) => s.Sid === "NoRemovingTheBoundary")!.Action)).toContain("iam:DeleteRolePermissionsBoundary");
    const noEdit = st.find((s) => s.Sid === "NoEditingThisOrTheDeployPolicy")!;
    expect(noEdit.Effect).toBe("Deny");
    expect(list(noEdit.Resource)).toEqual([self, "arn:aws:iam::${ACCOUNT}:policy/atlas-cfn-execution"]);
  });
});
