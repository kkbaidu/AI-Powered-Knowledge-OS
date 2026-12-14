# ADR-026: Publishing images

Status: Accepted · Date: 2026-12-14

## Context
ADR-024 made production images and CI builds them, but nothing kept them: a deploy would
have to build from source on the server, with no record of what was running or where it
came from. Before any deployment, the images need a home, a name that says which commit
they are, a check that they hold no known critical vulnerability, and a way for whoever
runs them to confirm they were built here and not swapped on the way.

## What it does
- **`.github/workflows/publish.yml`**, on each merge to `main`, for the API and web images:
  1. builds the image once and loads it into the runner's Docker;
  2. **gate:** Trivy fails the job on any critical vulnerability that has a fix;
  3. **report:** high and critical findings, fixed or not, go to the Security tab (SARIF);
  4. pushes that same image to `ghcr.io/<owner>/atlas-<api|web>`, tagged `sha-<commit>`
     and `main`;
  5. attaches two signed attestations to the pushed digest: build provenance (which
     workflow, which commit) and an SBOM (CycloneDX: every package and its licence).
- **Weekly** (Monday 06:17 UTC) the same workflow rebuilds and scans without publishing.
- **On every pull request** the CI `images` job runs the same gate on the images it has
  just smoke-tested, so a critical finding stops the change before it reaches `main`.
- **Runtime images** now remove npm, npx, corepack and yarn, and install Debian's security
  updates when they are built.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| GitHub Container Registry | Next to the code; the workflow's own token can push, so there is no registry password to store; free for a public repository | Move to ECR (or mirror there) once deploying to AWS: pulls stay inside the cloud account |
| Scan the image that is pushed, byte for byte | Build, load, scan, then `docker push` those layers. Rebuilding for the push could produce an image nobody scanned | The image passes through the runner's Docker; for multi-platform builds, scan by digest in the registry instead |
| Gate on critical vulnerabilities that have a fix; report the rest | A gate that fails on every high finding gets switched off within a week. Failing on what can be fixed now means a red build always comes with something to do | Tighten to fixable highs once the images stay clean |
| Remove npm, corepack and yarn from the runtime images | Measured: of 52 high or critical findings per image, 35 were in the npm bundled with the Node base image, including the only critical one (cross-spawn). The app runs on `node` alone; nothing in compose, CI or the healthchecks calls a package manager | The files remain in a lower layer of the base image, unreachable: removal shrinks the attack surface, not the download. A distroless Node image would do both, at the cost of no shell for debugging |
| `apt-get upgrade` in the runtime stage | The other 16 findings were Debian packages (glibc, PAM, util-linux, zlib, zstd) whose fixes had shipped but were not yet in the base image. Taking them at build time does not wait for the upstream image to be rebuilt | 44 MB more per image (patched packages are stored again in a new layer). Two builds a week apart may differ; the commit tag plus the SBOM record what each one contains. Pinning the base image by digest and letting Dependabot move it would make builds reproducible and drop the layer |
| A weekly rebuild-and-scan, without publishing | Vulnerabilities are found after images are built. A quiet repository would otherwise never hear about them. Not publishing keeps `sha-` tags immutable | Someone has to read a red Monday run |
| Tags: `sha-<commit>` and `main` | The commit tag never moves, so a deploy can name exactly what it runs; `main` is for trying the latest | Add semver tags when there are releases |
| Signed attestations (Sigstore, keyless) | Provenance proves the image came from this repository's workflow at a given commit; the SBOM says what is inside. `gh attestation verify` checks both with no keys to manage | A deploy should refuse unverified images (admission policy) once there is a cluster |
| Pin third-party actions to a commit | The publish job can push images and sign them; a tag on someone else's repository can be moved to new code. A commit cannot | Pins need updating; Dependabot can do it |
| `body-parser` 2.3.0 → 2.4.0 | The one high finding in the app's own dependencies. A lockfile change within Express's `^2.3.0` range | None |

## Measured
- Before, per image: 1 critical and 35 high in the bundled npm, 16 high in Debian
  packages, and in the API 1 high in `body-parser` (fixable findings only).
- After: **0** fixable critical or high findings in either image (Trivy v0.77, same day).
- Size: API 485 → 540 MB, web 396 → 450 MB. The security-update layer is 44 MB, because
  each patched package is written again on top of the base image's copy.
- Production stack started from the new images: `deploy/smoke.sh` passes, and the API
  container has no `npm`, `npx`, `yarn` or `corepack`.

## Known limitations
- Only `linux/amd64` is built.
- The images are not yet deployed anywhere, and nothing yet refuses an unsigned image.
- Packages that GitHub creates start private; make them public in the package settings
  if others should pull them.
- Trivy's database is the only scanner; a second source (Grype, GitHub's Dependabot) would
  catch what one misses.

## Interview notes
- *Why scan in CI and not only in the registry?* CI stops a bad image before anyone can
  pull it; registry scanning (and the weekly run) catches what is discovered later. You
  want both.
- *What does an SBOM give you?* When the next widely exploited CVE lands, you can answer
  "are we affected, and in which image?" by searching SBOMs, without pulling anything.
- *What is provenance, and why sign it?* A statement that this digest was built by this
  workflow from this commit, signed with a short-lived certificate bound to the workflow's
  identity (OIDC). Someone who steals the registry password can push an image, but cannot
  produce that signature.
- *Most of your findings were in npm. Why was it there?* The official Node image ships
  package managers for convenience. Production images should hold only what runs.
