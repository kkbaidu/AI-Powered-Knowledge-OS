# ADR-024: Production images

Status: Accepted · Date: 2026-12-14

## Context
Atlas ran only from source: `pnpm dev`, TypeScript compiled on the fly, Postgres, Redis and
MinIO in Compose. Deploying anywhere (a VM, ECS, Kubernetes, Fly) needs the same thing first:
images that start in seconds, carry only what they run, and a way to migrate the database
before a new version takes traffic.

## What it does
- **Two images.** `apps/api/Dockerfile` builds one image for the API, the worker and the
  release step (485 MB). `apps/web/Dockerfile` builds the web app as a standalone Next.js
  server (396 MB, 37 MB of it the app).
- **A release step.** `dist/release.js` applies migrations, seeds permissions and creates the
  bucket, then exits. The API and worker start only if it succeeded.
- **`compose.production.yml`** runs it all as a deploy would, beside development and without
  touching its data: Postgres, Redis, MinIO, release, API, worker, web, and Caddy as the only
  published port.
- **CI** builds both images, starts the stack from empty volumes, and runs
  `deploy/smoke.sh` from outside: the page, readiness, register, and a Secure login cookie.

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| Multi-stage builds: compile with everything, run with production dependencies only (`pnpm deploy --prod`) | No TypeScript, tsx, Vitest or drizzle-kit in the image: smaller, and less that can be attacked | Two stages to keep in step |
| Debian slim, not Alpine | Native modules (argon2) ship prebuilt for glibc; musl means different binaries, and surprises | About 50 MB more than Alpine; distroless later, once nothing needs a shell |
| Manifests and lockfile copied before the source | Dependencies install in their own layer, reused until the lockfile changes; a code change rebuilds in seconds | None |
| Runs as `node`, files owned by root | A hole in the app cannot rewrite its own code or install anything | None |
| `node` as the command, not `pnpm start` | Node gets SIGTERM itself and shuts down cleanly (drains requests, finishes jobs). A package manager in between may not pass it on | The command repeats what `start` says |
| One API image, three commands | API, worker and release are the same code; one build, one version, nothing to drift | The worker carries the HTTP code it never uses |
| Migrations in a release step, not at boot | Ten API instances starting at once would each try to migrate, and a slow migration would fail their health checks. Same table as drizzle-kit, so a development database is recognised | One more thing a deploy must run; Compose orders it with `service_completed_successfully` |
| The web app's API address is a build argument | Next.js writes rewrites into the build: an environment variable set when the container starts changes nothing (checked in the built `routes-manifest.json`) | One web image per API address; fine while the API sits at a fixed internal name |
| `HOSTNAME=0.0.0.0` in the web image | Docker sets HOSTNAME to the container id and Next.js listens on it, so nothing outside could connect | None |
| Caddy in front, as the only published port | **Found live:** Next.js's proxy forwards the client's own `X-Forwarded-For` and adds nothing. Trusting one hop then let anyone choose their address and dodge rate limits (a spoofed `203.0.113.9` became the rate-limit key); trusting none put every client behind the web app's address. Caddy writes the header from the connection and drops the client's, so one trusted hop is now correct (retested: the spoof is ignored). It also gets TLS certificates by itself on a real domain | One more container; on a cloud, the load balancer plays this part and `TRUST_PROXY_HOPS` must match it |
| Health checks in the images, with Node's `fetch` | No curl in slim images, and none needed. The API checks liveness only (ADR-004) | The worker has none: it answers no HTTP |
| Redis with append-only file and `noeviction` | Jobs live there: they must survive a restart, and Redis must refuse writes rather than silently drop a job when full | Disk use; a managed Redis needs the same settings |
| Secrets only from the env file, each required with `:?` | Compose stops with a clear message if one is missing; nothing secret is baked into an image | A secrets manager on a real platform |

## Found on the way
- An empty `GEMINI_API_KEY=` (as `.env.example` ships it, and as Compose passes an unset
  variable) failed config validation, so the API would not start without AI despite being
  meant to. Empty now counts as unset (unit tested).

## Measured
- From empty volumes to a healthy stack: about 20 seconds after the images are built.
- Through Caddy and the web app: register, upload, processing in the worker, hybrid search,
  and a streamed chat answer with its citation, tokens arriving one by one.

## Known limitations
- Images are built in CI but not pushed to a registry, and nothing deploys them yet.
- No image scanning (Trivy, Grype) or signing yet.
- The worker has no health check; a heartbeat file would give it one.
- `NODE_ENV=production` does not reject the example secrets in `.env.example`.

## Interview notes
- *Why multi-stage?* The build needs compilers and dev dependencies; the runtime does not.
  The final stage copies only the output, so the image is smaller and has less in it to exploit.
- *Where do migrations run?* In a release step before the new version takes traffic, once,
  not in every instance at boot. Each migration must also work with the old code still running.
- *Why does PID 1 matter?* The process with PID 1 gets the stop signal. If it is a shell or
  a package manager that does not pass SIGTERM on, the app is killed after the grace period
  instead of draining.
- *How do you trust X-Forwarded-For?* Only as far as the proxies you run, and only if the
  first of them overwrites it. Here the web app's proxy passed the client's header through,
  which tracing the rate-limit key showed; the fix was a proxy that writes it itself.
