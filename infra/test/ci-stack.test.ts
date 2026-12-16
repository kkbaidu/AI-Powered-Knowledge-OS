import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { CiStack, PAUSED_PARAMETER } from "../lib/ci-stack.js";

const app = new App();
const ci = Template.fromStack(
  new CiStack(app, "Ci", {
    env: { account: "123456789012", region: "eu-north-1" },
    githubRepository: "example/atlas",
    githubSubjectPrefix: "repo:example@111/atlas@222",
    githubEnvironment: "production",
  }),
);

describe("CI deploy role", () => {
  it("trusts GitHub's OIDC tokens meant for AWS", () => {
    ci.hasResourceProperties("AWS::IAM::OIDCProvider", {
      Url: "https://token.actions.githubusercontent.com",
      ClientIdList: ["sts.amazonaws.com"],
    });
  });

  it("is assumable only from this repository's production environment", () => {
    const [role] = Object.values(ci.findResources("AWS::IAM::Role"));
    const [statement] = role!.Properties.AssumeRolePolicyDocument.Statement;
    expect(statement.Action).toBe("sts:AssumeRoleWithWebIdentity");
    // StringEquals, not StringLike: no wildcard that a fork or another branch could match.
    expect(statement.Condition).toEqual({
      StringEquals: {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:example@111/atlas@222:environment:production",
      },
    });
    expect(role!.Properties.MaxSessionDuration).toBe(3600);
  });

  it("can do nothing itself but become CDK's bootstrap roles, and read whether Atlas is paused", () => {
    const statements = Object.values(ci.findResources("AWS::IAM::Policy")).flatMap(
      (p) => p.Properties.PolicyDocument.Statement,
    );
    expect(statements).toHaveLength(2);
    expect(statements[0].Action).toBe("sts:AssumeRole");
    expect(JSON.stringify(statements[0].Resource)).toContain(":role/cdk-hnb659fds-*-123456789012-eu-north-1");
    expect(statements[1].Action).toBe("ssm:GetParameter");
    expect(JSON.stringify(statements[1].Resource)).toContain(`:parameter${PAUSED_PARAMETER}`);
    ci.resourceCountIs("AWS::IAM::ManagedPolicy", 0);
    const [role] = Object.values(ci.findResources("AWS::IAM::Role"));
    expect(role!.Properties.ManagedPolicyArns).toBeUndefined();
  });
});
