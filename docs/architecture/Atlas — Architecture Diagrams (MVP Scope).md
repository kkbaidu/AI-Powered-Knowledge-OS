# Atlas — Architecture Diagrams (MVP Scope)

Scope: Phase 0–3 (foundation, auth, knowledge ingestion, RAG chat). Update these as you build — they should reflect what the code actually does, not the aspirational doc.

**Status legend:** diagrams 2 and 4 are split into **Implemented** (matches the code on `main`) and **Planned** (not built yet). Last verified against code: 2026-12-11.

---

## 1. System Overview

```mermaid
flowchart TB
    Client[Browser]
    Web["Next.js web app :3000<br/>proxies /api/v1"]

    subgraph API["Express API :4000"]
        MW[Middleware chain]
        Auth[Auth module]
        Docs[Documents module]
        AI[AI / RAG module]
        Agents[Agents: tool loop]
    end

    Queue[(Redis + BullMQ)]
    Worker[Background Worker]
    PG[(PostgreSQL + pgvector)]
    S3[(S3-compatible storage)]
    Gemini[Gemini API]

    Client -->|pages, /api/v1| Web
    Web -->|rewrite, same origin for the browser| MW
    MW --> Auth
    MW --> Docs
    MW --> AI
    MW --> Agents

    Auth --> PG
    Docs --> PG
    Docs --> S3
    Docs -->|enqueue job| Queue
    Queue --> Worker
    Worker --> PG
    Worker --> S3
    Worker -->|embeddings| Gemini

    AI --> PG
    AI -->|generate| Gemini
    Agents -->|search, read with caller permissions| PG
    Agents -->|function calling| Gemini
```

---

## 2. Data Model — ER Diagram

### 2a. Implemented: identity, workspaces and documents (migrations `0000`–`0008`)

Source of truth: `apps/api/src/db/schema/`. Table names are plural (`user` is a reserved word in Postgres). Relationship labels show the foreign key's `ON DELETE` behavior.

```mermaid
erDiagram
    users ||--o{ sessions : "owns (CASCADE)"
    users ||--o{ organizations : "owns (RESTRICT)"
    users ||--o{ organization_members : "joins as (CASCADE)"
    organizations ||--o{ organization_members : "has (CASCADE)"
    organizations ||--o{ roles : "defines (CASCADE)"
    roles ||--o{ organization_members : "assigned to (RESTRICT)"
    organizations ||--o{ organization_invitations : "invites to (CASCADE)"
    roles ||--o{ organization_invitations : "offered in (CASCADE)"
    users ||--o{ organization_invitations : "sends (CASCADE)"
    organizations ||--o{ workspaces : "owns (CASCADE)"
    workspaces ||--o{ workspace_members : "has (CASCADE)"
    workspaces ||--o{ documents : "contains (CASCADE)"
    users ||--o{ documents : "uploads (SET NULL)"
    documents ||--o{ document_chunks : "split into (CASCADE)"
    organization_members ||--o{ workspace_members : "added as (CASCADE)"
    roles ||--o{ role_permissions : "grants (CASCADE)"
    permissions ||--o{ role_permissions : "granted via (CASCADE)"

    users {
        uuid id PK "gen_random_uuid()"
        text email UK "unique on lower(email)"
        text password_hash "nullable, OAuth users have none"
        text display_name
        user_status status "pending_verification | active | suspended"
        timestamptz created_at
        timestamptz updated_at
    }
    sessions {
        uuid id PK
        uuid user_id FK
        text refresh_token_hash UK "SHA-256, never the raw token"
        text previous_token_hash "reuse detection after rotation"
        text device_info
        inet ip_address
        boolean revoked
        timestamptz expires_at
        timestamptz last_used_at
        timestamptz created_at
        timestamptz updated_at
    }
    organizations {
        uuid id PK
        text name
        text slug UK
        uuid owner_id FK
        timestamptz created_at
        timestamptz updated_at
    }
    organization_members {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        uuid role_id FK "with organization_id: role must be from the same org"
        member_status status "active | suspended"
        timestamptz joined_at
        timestamptz created_at
        timestamptz updated_at
    }
    organization_invitations {
        uuid id PK
        uuid organization_id FK
        text email "unique per organization"
        uuid role_id FK "with organization_id: role must be from the same org"
        text token_hash UK "SHA-256, never the raw token"
        uuid invited_by FK
        timestamptz expires_at
        timestamptz created_at
        timestamptz updated_at
    }
    roles {
        uuid id PK
        uuid organization_id FK
        text name "unique per organization"
        boolean is_default "copied from defaults at org creation"
        timestamptz created_at
        timestamptz updated_at
    }
    permissions {
        uuid id PK
        text name UK "resource.action, e.g. document.read"
        text description
    }
    workspaces {
        uuid id PK
        uuid organization_id FK
        text name "not unique, on purpose"
        workspace_visibility visibility "organization | private"
        timestamptz archived_at "null = in use"
        uuid created_by FK "SET NULL"
        timestamptz created_at
        timestamptz updated_at
    }
    documents {
        uuid id PK
        uuid organization_id FK
        uuid workspace_id FK
        text name "original file name"
        text mime_type "decided by the server"
        integer size_bytes
        text checksum "SHA-256, unique per workspace"
        text storage_key "generated ids only"
        document_status status "uploaded | processing | ready | failed"
        document_failure_reason failure_reason "null unless failed"
        integer processing_attempts
        text embedding_model "which model made the vectors"
        uuid uploaded_by FK
        timestamptz created_at
        timestamptz updated_at
    }
    document_chunks {
        uuid id PK
        uuid document_id FK "with workspace_id and organization_id"
        uuid workspace_id FK
        uuid organization_id FK
        integer position "unique per document"
        text content
        text section "heading path, or null"
        integer page "PDFs only"
        vector embedding "768 dimensions, HNSW index"
        tsvector search_vector "generated from section and content, GIN index"
        timestamptz created_at
    }
    workspace_members {
        uuid workspace_id PK, FK
        uuid user_id PK, FK "with organization_id: an organization membership"
        uuid organization_id FK
        timestamptz created_at
    }
    role_permissions {
        uuid role_id PK, FK
        uuid permission_id PK, FK
    }
```

Constraints and indexes not visible in the diagram:

| Table | Constraint / index | Why |
|---|---|---|
| `users` | unique index on `lower(email)` | `A@x.com` and `a@x.com` are one account; lookups must use `lower(email) = $1` |
| `sessions` | unique `refresh_token_hash`; indexes on `previous_token_hash`, `user_id`, `expires_at` | refresh lookup, reuse detection, "revoke all my sessions", expired-session cleanup |
| `organization_members` | unique `(organization_id, user_id)`; indexes on `user_id`, `role_id`; composite FK `(role_id, organization_id)` to `roles (id, organization_id)` | one membership per org; "which orgs is this user in"; a role from another organization is rejected |
| `organization_invitations` | unique `token_hash`; unique `(organization_id, email)`; same composite role FK as members; indexes on `role_id`, `invited_by` | accept looks up by hash; one pending invitation per person |
| `roles` | unique `(organization_id, name)`; unique `(id, organization_id)` | role names are unique within an organization; target for the composite FK above |
| `role_permissions` | composite PK `(role_id, permission_id)`; index on `permission_id` | no duplicate grants; "which roles have permission X" |

`ON DELETE` summary: **CASCADE** where a child has no meaning without its parent (sessions, memberships, roles, join rows). **RESTRICT** where deletion must be a conscious act (a user who owns an organization; a role that members still hold).

### 2b. Implemented: chat (migration `0009`, ADR-014)

```mermaid
erDiagram
    organization_members ||--o{ conversations : "owns (cascade on leave)"
    workspaces |o--o{ conversations : "optionally limited to"
    conversations ||--o{ messages : contains
    messages ||--o{ citations : "cites [n]"
    citations }o--o| document_chunks : "SET NULL on delete"

    conversations {
        uuid id PK
        uuid organization_id FK
        uuid user_id FK
        uuid workspace_id FK "null: all visible workspaces"
        text title
        timestamptz updated_at
    }
    messages {
        uuid id PK
        uuid conversation_id FK
        enum role "user | assistant"
        text content
        enum status "complete | interrupted | failed"
        text model
        int input_tokens
        int output_tokens
    }
    citations {
        uuid message_id PK, FK
        int number PK
        uuid chunk_id FK "nullable"
    }
```

### 2c. Implemented: agents (migrations `0010`–`0012`, ADR-017, ADR-018, ADR-020)

```mermaid
erDiagram
    organizations ||--o{ agents : "shared with members"
    workspaces |o--o{ agents : "optionally limited to"
    agents ||--o{ agent_runs : "runs (cascade)"
    agents ||--o| agent_triggers : "runs by itself on new documents"
    organization_members ||--o{ agent_triggers : "runs as (cascade on leave)"
    documents |o--o{ agent_runs : "started for (SET NULL)"
    organization_members ||--o{ agent_runs : "own runs (cascade on leave)"
    agent_runs ||--o{ agent_run_steps : "trace, in order"
    agent_runs ||--o{ agent_run_citations : "cites [n]"
    agent_run_citations }o--o| document_chunks : "SET NULL on delete"

    agents {
        uuid id PK
        uuid organization_id FK
        text name
        text instructions
        uuid workspace_id FK "null: all the runner can see"
        text_array tools "validated by the API"
        uuid created_by FK
    }
    agent_runs {
        uuid id PK
        uuid agent_id FK
        uuid organization_id FK
        uuid user_id FK
        text input
        enum status "queued | running | awaiting_approval | completed | interrupted | failed"
        uuid document_id FK "triggered runs; unique per agent"
        jsonb state "while paused; cleared at the end"
        text output
        text error
        int input_tokens
        int output_tokens
    }
    agent_run_steps {
        uuid id PK
        uuid run_id FK
        int position "unique per run"
        enum kind "model | tool"
        text tool
        jsonb args
        jsonb result "no passage text"
        text error
        int duration_ms
        enum approval "null | pending | approved | rejected | expired"
        uuid decided_by FK
        timestamptz decided_at
    }
    agent_triggers {
        uuid agent_id PK, FK
        uuid organization_id FK
        uuid user_id FK "the person it runs as"
        enum event "document_ready"
    }
    agent_run_citations {
        uuid run_id PK, FK
        int number PK
        uuid chunk_id FK "nullable"
    }
```

The `vector` extension comes from migration `0000_enable_pgvector`; `document_chunks.embedding` (migration `0007`) uses it.

---

## 3. Auth Flow — Login, Refresh, Rotation, Reuse Detection

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API
    participant DB as Postgres (session table)

    C->>A: POST /auth/login (email, password)
    A->>DB: verify password hash
    A->>DB: create session row (refresh_token_hash)
    A-->>C: access_token (JWT, 15m) + refresh_token (cookie, 30d)

    Note over C,A: Normal request
    C->>A: GET /documents (Bearer access_token)
    A-->>C: 200 OK (verified via JWT signature, no DB hit)

    Note over C,A: Access token expires
    C->>A: GET /documents (expired token)
    A-->>C: 401 Unauthorized

    C->>A: POST /auth/refresh (cookie: refresh_token)
    A->>DB: hash token, atomic UPDATE ... WHERE refresh_token_hash = hash<br/>AND NOT revoked AND not expired (rotate in one statement)
    alt a row was updated (token was the current one)
        DB-->>A: session with new hash, old hash moved to previous_token_hash
        A-->>C: new access_token + new refresh_token (cookie re-issued)
    else no row updated
        A->>DB: find session by previous_token_hash
        alt not found, or session revoked or expired
            A-->>C: 401 INVALID_REFRESH_TOKEN (cookie cleared)
        else rotated less than the grace period ago (two tabs, retry)
            A-->>C: 401 REFRESH_TOKEN_ROTATED (session kept, retry with the new cookie)
        else rotated longer ago: reuse, assume theft
            A->>DB: revoke entire session
            A-->>C: 401 REFRESH_TOKEN_REUSED (cookie cleared, force re-login)
        end
    end

    Note over C,A: Logout
    C->>A: POST /auth/logout (cookie: refresh_token)
    A->>DB: revoke the session whose current or previous hash matches
    A-->>C: 204 (cookie cleared, even if the token was unknown)
    Note over C,A: The access token already issued stays valid until it expires (stateless)
```

---

## 4. Request Lifecycle — Middleware Chain

### 4a. Implemented (`apps/api/src/app.ts`)

Order matters: the request ID exists before logging, logging wraps everything after it, and the error handler is last so it catches anything thrown or passed to `next(err)` above it.

```mermaid
flowchart LR
    Req[Incoming Request] --> ReqId["requestId<br/>accept safe X-Request-Id or generate UUID<br/>set X-Request-Id header"]
    ReqId --> Log["httpLogger (pino-http)<br/>binds reqId to req.log<br/>redacts secrets, no headers/bodies"]
    Log --> Json["express.json<br/>4 KB limit on /auth, 1 MB elsewhere"]
    Json --> Router{"Route match<br/>/api/v1/*"}
    Router -->|"GET /health/live"| Live["Liveness<br/>no dependency checks"]
    Router -->|"GET /health/ready, /health"| Ready["Readiness<br/>Postgres + Redis, 2s timeout each<br/>503 once shutting down"]
    Router -->|"/auth/*, /organizations/*, /invitations/accept"| Feature["Feature routes<br/>per-route middleware, see 4b"]
    Router -->|no match| NF["notFound<br/>creates NotFoundError"]

    Json -.->|"malformed or oversize body"| EH
    Live --> Res[Response]
    Ready --> Res
    Feature --> Res
    Feature -.->|"thrown error"| EH
    NF --> EH["errorHandler<br/>AppError to standard shape<br/>unknown errors to generic 500"]
    EH --> Res

    classDef built fill:#e6f4ea,stroke:#2e7d32,color:#111;
    class ReqId,Log,Json,Router,Live,Ready,Feature,NF,EH built;
```

Per-route middleware (not in the global chain): `validate({ body, params, query })` runs Zod, collects every issue into one `ValidationError`, and exposes parsed values as `res.locals.validated`. Register, login and the organization write routes use it.

Every error response, from any stage, has the same shape:

```json
{ "success": false, "error": { "code": "DOCUMENT_NOT_FOUND", "message": "Document does not exist", "details": [] } }
```

`details` appears only for validation errors. Status codes: 401 `AUTH_ERROR`, 403 `PERMISSION_ERROR`, 404 `RESOURCE_NOT_FOUND` / `ROUTE_NOT_FOUND`, 409 `BUSINESS_RULE_ERROR`, 413 `PAYLOAD_TOO_LARGE`, 429 `RATE_LIMITED` (with `Retry-After`), 422 `VALIDATION_ERROR` / `MALFORMED_JSON`, 500 `INTERNAL_ERROR`, 502 `AI_PROVIDER_ERROR`.

### 4b. Full chain

```mermaid
flowchart LR
    Req[Incoming Request] --> ReqId[Request ID]
    ReqId --> Log[Structured Logger]
    Log --> RateLimit["Rate Limiter<br/>(Redis sliding window)"]
    RateLimit --> AuthMW["Auth Middleware<br/>Bearer JWT, optional session check"]
    AuthMW --> OrgMW["Org Membership + Permission Check<br/>requireMembership, requirePermission"]
    OrgMW --> WsMW["Workspace Visibility Check<br/>requireWorkspace"]
    WsMW --> Validate[Zod Validation]
    Validate --> Controller[Route Handler]
    Controller --> Service["Service Layer"]
    Service --> Repo["Data Access Layer<br/>(Drizzle)"]
    Repo --> DB[(Postgres)]
    Controller --> ErrorHandler[Centralized Error Handler]
    ErrorHandler --> Res[Response]

    classDef built fill:#e6f4ea,stroke:#2e7d32,color:#111;
    class ReqId,Log,Validate,ErrorHandler,Repo,DB,RateLimit,AuthMW,OrgMW,WsMW,Service,Controller built;
```

Today these are mounted per route, not globally. `/auth/register` and `/auth/login` run validation first (the per-account limit is keyed on the normalised email) and the rate limiter second, before any password hashing. Protected routes mount `requireAuth`, optionally with `checkSession` for instant revocation. A single global order comes when more modules exist.

---

## 5. Document Ingestion Pipeline

Built: chunks are stored with their embeddings (ADR-010, ADR-011, ADR-012) and the full-text column updates itself (ADR-013). Notifications are planned.

```mermaid
flowchart TD
    Upload[User uploads a file] --> Check[API checks access, size and content]
    Check --> StoreFile[API stores the file in S3]
    StoreFile --> DBRecord[API creates document row<br/>status = uploaded]
    DBRecord --> Enqueue[Add job to the queue]
    Sweep[Every minute: find unfinished documents] -.lost job.-> Enqueue
    Enqueue --> Worker[BullMQ Worker picks up job]

    Worker --> Extract[Extract text in a separate process<br/>status = processing]
    Extract --> Clean[Clean / normalize text]
    Clean --> Chunk[Split by heading, paragraph, sentence]
    Chunk --> Embed["Embed each chunk via Gemini<br/>title: file > heading | text: chunk"]
    Embed --> Store[Store chunks + vectors in Postgres<br/>in one transaction<br/>+ queued runs for agents with a trigger]
    Store --> Index["Search index: HNSW + generated tsvector"]
    Index --> Ready[status = ready]
    Ready --> Notify["Notify user (planned; poll for now)"]
    Ready --> Agents["Queue those runs (section 7b)"]

    Extract -.file cannot be read.-> Failed[status = failed]
    Extract -.temporary problem.-> Retry{Fewer than 4 attempts?}
    Retry -->|yes, after 10 s, 1 min, 10 min| Extract
    Retry -->|no| Failed
```

---

## 6. RAG Retrieval & Chat Flow

Built: search (ADR-013) and chat (ADR-014). Search runs with the asker's permissions at the time they ask. Both searches include the caller's visibility rule (`visibleTo`) in their SQL, so hidden chunks are never read. Filtering the results afterwards would be too late (see ADR-009).

```mermaid
flowchart TD
    Q[User question] --> PermCheck[Check workspace permission]
    PermCheck --> Embed["Embed query (Gemini, 5 s)<br/>on failure: keywords only"]
    Embed --> Hybrid[Hybrid Search]

    subgraph Hybrid["Hybrid Search"]
        Vec["pgvector HNSW, iterative scan<br/>WHERE visible to caller, ready, same model"]
        Kw["Postgres full text, simple config<br/>WHERE visible to caller, ready"]
        Vec --> Merge[Reciprocal Rank Fusion, k = 60]
        Kw --> Merge
    end

    Merge --> TopN["Top 8 chunks → event: sources"]
    TopN --> None{Any?}
    None -->|no| Fixed["Fixed 'not found' answer, no model call"]
    None -->|yes| Context["Prompt: rules + last 6 turns<br/>+ numbered source tags + question"]
    Context --> LLM["Gemini 3.5 Flash-Lite, streamGenerateContent<br/>one retry on 429/503 before any text"]
    LLM --> Stream["event: token (SSE)"]
    LLM --> Cite["Parse [n], drop unknown numbers"]
    Cite --> Save["Save answer + citations<br/>complete / failed / interrupted"]
    Save --> Done["event: done or error"]
    Disconnect[Client disconnects] -.->|abort| LLM
```

---

## 7. Agent Run Loop

Built: ADR-017 and ADR-018. The loop, not the model, decides when a run ends. Tools run with the permissions of whoever runs the agent. A tool that changes something pauses the run until that person decides.

```mermaid
flowchart TD
    Start["POST /agents/:id/runs { input }"] --> Checks["agent.execute + document.read<br/>rate limit 5/min · agent visible to caller"]
    Checks --> Save0["Save run: running"]
    Save0 --> Ask["Gemini generateContent<br/>rules + agent instructions + turns + tool declarations"]
    Ask --> Budget{"Last allowed call?<br/>(6 model calls / 10 tool calls)"}
    Budget -->|yes| NoTools["toolConfig mode NONE: must answer"]
    Budget -->|no| Auto[mode AUTO]
    NoTools --> Turn
    Auto --> Turn["Model turn (text and/or calls)<br/>saved as a model step<br/>kept with thought signatures"]
    Turn --> Calls{Tool calls?}
    Calls -->|no| Answer["Answer → parse [n] citations"]
    Calls -->|yes| Each["For each call, in order:<br/>in the agent's list? · Zod args<br/>run with caller's WorkspaceViewer"]
    Each --> Write{"Changes something?<br/>(save_note)"}
    Write -->|no| Step["Run it · save tool step (no passage text)"]
    Write -->|yes| Hold["Save step: approval pending<br/>run: awaiting_approval + state → 201"]
    Hold --> Decide["POST .../decision by the runner<br/>claim: awaiting_approval → running (once)"]
    Decide -->|approve| Recheck["Check again, then run it"]
    Decide -->|decline| Declined["Result: declined, with reason"]
    Decide -->|after 24 h| Expired["Run failed: APPROVAL_EXPIRED"]
    Recheck --> Results
    Declined --> Results
    Step --> Results["All results → one turn, ids matched"]
    Results --> Ask
    Answer --> Done["Save run: completed / failed / interrupted<br/>tokens, citations → 201 { run, steps, citations }"]
    Timeout["90 s limit or client disconnect"] -.->|abort| Ask
    SweepAgents["Worker sweep, every minute (ADR-021)"] -.->|"running, 10 min quiet → RUN_ABANDONED<br/>pending over 24 h → APPROVAL_EXPIRED"| Done
```

### 7b. Runs started by a new document (ADR-020)

```mermaid
flowchart TD
    Ready["Document ready (origin = upload)<br/>same transaction: insert agent_runs status = queued<br/>for each trigger on an agent in that workspace<br/>(once per agent and document)"] --> Q["Add job to agent-runs queue<br/>jobId = run id"]
    SweepRuns["Every minute: queued runs older than 1 min"] -.lost job.-> Q
    Q --> W["Agent worker, one run at a time"]
    W --> Claim{"Claim: queued → running<br/>(only one delivery wins)"}
    Claim -->|lost| Skip[Nothing]
    Claim -->|won| Perms{"Person it runs as: still a member,<br/>agent.execute + document.read,<br/>can see the agent?"}
    Perms -->|no| Fail["Run failed: TRIGGER_NOT_ALLOWED / AGENT_UNAVAILABLE"]
    Perms -->|yes| Loop["The run loop (section 7), as that person"]
    Loop --> Note["save_note → awaiting approval<br/>they approve in the web app"]
    Note --> Saved["Note saved with origin = agent<br/>→ processed, starts no run"]
```

---

## How to keep these useful

- Store this file at `docs/architecture/diagrams.md` in the repo.
- Update a diagram **in the same PR** that changes the behavior it depicts — treat it like a test that can go stale.
- When you reach the Agents and Workflow slices, add new diagrams rather than overloading these.
- GitHub renders Mermaid natively in `.md` files, so this works as-is in your repo without any extra tooling.