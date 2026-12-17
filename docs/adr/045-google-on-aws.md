# ADR-045: Google sign-in and Drive on AWS

Status: Accepted · Date: 2026-12-17

## Context
Google sign-in (ADR-039) and the Drive connector (ADR-043) work locally and in Compose. The AWS stack gave the containers none of what they need:
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`;
- `CONNECTOR_SECRET_KEY`.

So on AWS both features were silently off. This is the first piece of making the first release launch-ready. It is code only: nothing is deployed.

## Decision
- **Two secrets, made by hand** with `deploy/set-google-oauth.sh`, as the Gemini key is:
  - `atlas/google-oauth`, a JSON secret `{clientId, clientSecret}`. The client comes from Google Cloud, so it can't be generated in the stack.
  - `atlas/connector-secret-key`, 32 random bytes in base64. The script makes it once and never replaces it: a new key couldn't open the stored refresh tokens, and every Drive folder would need connecting again.
- **Only the API and the worker get them.** The API signs people in and connects Drive; the worker syncs. The release task (migrations) and the web container get none.
- **One switch, in `cdk.json`:** `"google": false` until the secrets exist.
  - On without the secrets, ECS can't fetch them, and the API and worker tasks fail to start.
  - The switch is in `cdk.json`, not a `-c` flag, because the deploy workflow passes no flag. A CI deploy would quietly turn Google off again after a manual deploy turned it on.
  - Turning it on is a reviewed commit.
- **The script reads the client secret without echo.** It builds the JSON in Python from the environment, so quoting can't break it. At the end it prints the two redirect URIs to register in Google Cloud, taken from the stack's `Url` output. A missing Drive URI was exactly what broke Drive locally: Google answered `redirect_uri_mismatch`.

## Results
- A stack test checks the containers:
  - with Google off, no container gets the Google secrets;
  - with Google on, the API and worker get all three, and the release task and web container get none.
- Infra: 34 tests pass, and typecheck and lint are clean.
- `cdk synth` can't finish here without AWS credentials: it stops at the CloudFront prefix-list lookup, as it does on `develop`. The tests synthesize the stack with a fixed account instead.

## To turn it on
1. `deploy/set-google-oauth.sh`.
2. In Google Cloud, add the two printed redirect URIs, enable the Google Drive API, and add the `drive.readonly` scope.
3. Set `"google": true` in `infra/cdk.json`, commit, and deploy.

## Known limitations
- **CloudFront's address.** The redirect URIs use the `*.cloudfront.net` address. A custom domain changes them, and they'd need registering again.
- **Google verification.** It's still needed before more than 100 test users can connect Drive (ADR-043).

## Interview notes
- *Why not generate the connector key in the stack, like the JWT secret?* Secrets Manager generates printable passwords, not exact byte counts in base64. Making it fit would rely on how Node decodes a base64 string with no padding. A hand-made key from `openssl rand -base64 32` is plainly right, and the script makes it in the same step as the client.
- *Why a flag at all?* ECS reads secrets when a task starts. A missing secret is not a deploy error: CloudFormation succeeds, and the new tasks fail to start. The flag makes "the secrets exist" an explicit, reviewed fact rather than something to discover in a failed rollout.
- *Why give the release task less?* Least privilege. Each task's execution role may read only the secrets its containers get, so migrations can't read the Google client.
