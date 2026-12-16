# ADR-044: CI pulls Docker Hub images through Google's mirror

Status: Accepted · Date: 2026-12-16

## Context
CI on `main` failed after the Google Drive merge (PR 115). Lint, typecheck, build and unit tests passed. The jobs that pull from Docker Hub failed:
- the integration tests' Postgres, Redis and MinIO;
- the production-image build and compose stack;
- BuildKit in the publish workflow.

Docker Hub answered `429 Too Many Requests`, and on retry "incorrect username or password", which is its other way of refusing anonymous pulls. The same commit had passed on `develop` minutes earlier, and a retry failed the same way.

GitHub's hosted runners pull anonymously from shared IP addresses, so Docker Hub's per-address limit is shared with strangers. Retrying is luck, not a fix.

## Decision
Pull Docker Hub images through `mirror.gcr.io`, Google's public, unauthenticated pull-through cache of Docker Hub:
- **Integration services** name the mirror in the image (`mirror.gcr.io/pgvector/pgvector:pg16`). Services start before any step, so nothing else can redirect them.
- **The production-image job** adds `registry-mirrors` to the runner's Docker daemon before `docker compose up --build`. This covers Compose's images and the Dockerfiles' `node` base image. It is merged into the runner's own `daemon.json`, which holds settings of its own. Docker falls back to Docker Hub if the mirror fails.
- **Publishing** runs BuildKit from the mirror (`driver-opts`), and tells it to use the mirror for `docker.io` (`buildkitd-config-inline`), with the same fallback.

`compose.production.yml` and the Dockerfiles keep plain Docker Hub names, so a real deployment still pulls the images the files name.

## Alternatives
| Option | Why not |
|---|---|
| Log in to Docker Hub in CI | Needs a Docker Hub account and two repository secrets to manage, and still has a (higher) limit. A good second layer if the mirror ever falls short. |
| Copy the images to GHCR | Every base image update becomes a job of ours, and the copies can drift from upstream. |
| Retry on failure | The limit is per address and shared. Retries passed or failed by chance, and one already failed here. |

## Interview notes
- *Is the mirror trustworthy?* It serves Docker Hub's content by digest; it is a cache, not a fork. Images are still checked the same way: published images are scanned by Trivy, and signed with build provenance (ADR-026).
- *What if the mirror is down?* The daemon and BuildKit fall back to Docker Hub. The service images in the integration job have no fallback, since they name the mirror directly. That is the trade-off for not depending on Docker Hub's limit at all.
- *Why not pin by digest?* Worth doing for the base images later. It solves a different problem (reproducible builds), not this one.
