import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import type { Construct } from "constructs";

export interface CiStackProps extends StackProps {
  /** owner/name of the one repository allowed to deploy. */
  githubRepository: string;
  /**
   * How GitHub names this repository in a token's subject: `sub_claim_prefix` from
   * `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`. With immutable subjects,
   * GitHub's default for new repositories, it carries the owner's and the repository's
   * numeric ids, `repo:owner@123/name@456`, so a deleted repository re-created under the
   * same name does not inherit the trust (ADR-029).
   */
  githubSubjectPrefix: string;
  /** The GitHub environment a deploy job must run in (ADR-029). */
  githubEnvironment: string;
}

// Lets GitHub Actions deploy without any stored AWS key. A workflow asks GitHub for a
// short-lived signed token (OIDC); AWS checks the signature and the claims in it, and hands
// back credentials for this role, valid for an hour at most (ADR-029).
/** Exists only while Atlas is paused; holds what deploy/resume.sh restores (ADR-034). */
export const PAUSED_PARAMETER = "/atlas/paused";

export class CiStack extends Stack {
  constructor(scope: Construct, id: string, props: CiStackProps) {
    super(scope, id, props);

    // One per account for this URL. IAM checks GitHub's certificate itself (no thumbprint).
    const github = new iam.OidcProviderNative(this, "GitHub", {
      url: "https://token.actions.githubusercontent.com",
      clientIds: ["sts.amazonaws.com"],
    });

    const role = new iam.Role(this, "DeployRole", {
      roleName: "atlas-github-deploy",
      description: `GitHub Actions deploys of ${props.githubRepository} (environment ${props.githubEnvironment})`,
      maxSessionDuration: Duration.hours(1),
      // The token's subject names the repository and the environment the job runs in. Only
      // a job in this repository's production environment matches: not a fork, not a pull
      // request, not another branch's workflow that skips the environment and its reviewers.
      assumedBy: new iam.WebIdentityPrincipal(github.oidcProviderArn, {
        StringEquals: {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
          "token.actions.githubusercontent.com:sub": `${props.githubSubjectPrefix}:environment:${props.githubEnvironment}`,
        },
      }),
    });

    // Nothing but the right to become CDK's own bootstrap roles, the same way `cdk deploy`
    // from a laptop works: the deploy role runs CloudFormation, the lookup role reads the
    // prefix list, the publishing roles upload the release function's code. What a deploy
    // may change is decided by CloudFormation's execution role, not by this one.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["sts:AssumeRole"],
        resources: [`arn:${this.partition}:iam::${this.account}:role/cdk-hnb659fds-*-${this.account}-${this.region}`],
      }),
    );

    // And one read of its own: whether Atlas is paused (deploy/pause.sh, ADR-034). A deploy
    // while paused would start services against a stopped database, so the workflow
    // refuses instead.
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["ssm:GetParameter"],
        resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${PAUSED_PARAMETER}`],
      }),
    );

    new CfnOutput(this, "DeployRoleArn", { value: role.roleArn });
  }
}
