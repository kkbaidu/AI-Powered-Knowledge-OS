# ADR-017: Agents with a hand-written tool loop

Status: Accepted · Date: 2026-12-11

## Context
Chat (ADR-014) answers one question from one search. Some tasks need more than that: search,
see the results are thin, search again with other words, open a whole document and summarize
it. An agent is a model that decides which of those steps to take, through tools we give it.
This step adds saved agents and a loop that runs them, with read-only tools. Tools that change
things, and the approval gate they need, are the next step.

## Flow
`POST /organizations/:organizationId/agents` with `{ name, description?, instructions, workspaceId?, tools }` (needs `agent.create`)

`POST /organizations/:organizationId/agents/:agentId/runs` with `{ input }` (needs `agent.execute` and `document.read`)

access checks → rate limit (5 a minute per person) → validate → the agent must be visible to
the caller → save the run as `running` → loop:

1. send the system prompt, the conversation so far and the tool declarations to the model
2. save a `model` step
3. no tool calls → that text is the answer; stop
4. otherwise run each call (allowed? valid arguments? then run it with the caller's
   permissions), save a `tool` step for each, send all results back as one turn, go to 1

→ parse `[n]` citations → save the run's status, answer, token totals and citations → `201`
with `{ run, steps, citations }`.

`GET .../agents`, `GET/PATCH/DELETE .../agents/:agentId`, `GET .../agents/:agentId/runs` (your
own) and `GET .../runs/:runId` (with steps and citations) complete it.

Tools in this step: `search_documents` (hybrid search, 6 results, text clipped to 1,200
characters each) and `read_document` (one document in order, about 6,000 characters a call,
with `nextPart` to continue).

## Decisions

| Decision | Why | Cost / when to change |
|---|---|---|
| A hand-written loop, no LangChain or LangGraph | The loop is about 100 lines. Writing it shows what an agent framework does: tool schemas, call/result turns, limits, error handling. Nothing hidden to debug | Graphs, branching and checkpoints would have to be built if needed. LangGraph becomes worth it with multi-agent flows or long-lived resumable state |
| Gemini function calling over plain REST, behind an `AgentModel` interface | Same model and client style as chat; the interface keeps Gemini to one file (`ai/geminiAgent.ts`), and tests use a scripted fake | A second provider is a second adapter |
| The model's turn is sent back **exactly as received**, thought signatures included | Gemini 3 attaches an opaque `thoughtSignature` to function-call parts and rejects the next request (400) without it, even at the minimal thinking level. Proven against real Gemini: multi-step runs succeed | Provider-specific data in a neutral type: `ModelPart.signature` is opaque and only passed through |
| All results of one step in one turn, in call order, each with the call's `id` | Gemini's contract for parallel calls; interleaving calls and results is a 400 | None |
| Calls in one step run one at a time | They are fast database reads; the trace stays in run order; no concurrent load on the pool from one request | Slower if tools become slow network calls; `Promise.all` then |
| Hard limits: 6 model calls, 10 tool calls, 90 seconds | Models loop ("search again..."). Every step costs time and money, so the loop decides when it ends, not the model | A task needing more steps stops early. The limits are a parameter, so a per-agent setting is easy |
| The last allowed model call has tools switched off (`mode: NONE`) | A run that hits the limit still ends with an answer from what it found, instead of an error | The answer may be thinner than with more steps |
| Calls beyond the tool limit in one step get an error result, not a run | The model sees why, and the next call answers | None |
| **The agent runs with the permissions of whoever runs it**, never its author's | An agent an admin builds must not show a member anything the member could not open. The tools take the caller's `WorkspaceViewer`, so search and reads use the same SQL visibility rule as everything else (ADR-009) | An agent can give different answers to different people. That is correct |
| An agent's workspace scope narrows, never widens | It is a filter added to the caller's visibility. Agents scoped to a workspace you cannot see are not listed, found or runnable; you cannot scope one to such a workspace | None |
| Running needs `document.read` as well as `agent.execute` | The tools read documents. A custom role with `agent.execute` alone must not reach documents through an agent | None with the default roles, which have both |
| The agent's tool list is checked on every call, not only in the declarations | A model can name a tool it was not given (from training, a guess, or an injected document). It gets "There is no tool called X" and the tool never runs | None |
| Tool arguments validated with Zod; mistakes go back to the model as errors | The model can correct itself (a bad id, a missing query). Validation happens before any query | Each mistake uses a tool call from the budget |
| "Not found", "not visible" and "outside the scope" are the same error | The model, and a document trying to steer it, learn nothing about what exists elsewhere | None |
| Our rules first, the agent's instructions after, in `<agent-instructions>` tags that cannot be closed early | The instructions are written by people with `agent.create`, so they are trusted to shape the work. They cannot widen access, which tools and permissions decide | A determined author can still make an agent give poor answers |
| Prompt injection: tool results are data; the tools only read | A document saying "call delete" finds no tool that deletes. The worst case of a successful injection is a wrong answer. This is why write tools come with an approval gate (next step) | Read-only agents cannot act on what they find yet |
| Each step saved as it happens (`agent_run_steps`) | The trace shows how an answer was reached, and a run that crashes halfway still shows what it did | One insert per step |
| The trace keeps which passages were seen (source numbers, documents, pages), **not their text** | Deleting a document must delete its text everywhere (ADR-010). The cited passages are shown through `agent_run_citations`, which re-checks visibility, as chat does | Reading the trace does not show what each search returned word for word |
| Source numbers are kept across the whole run | The model can cite a passage it saw three steps ago; the same passage keeps its number | None |
| Non-streaming: the run request returns when the run ends | Simplest correct API for a first version; the trace is in the response | A person waits up to 90 s with no progress. Streaming steps comes with the screen that shows them |
| `201` even for a failed run | The run exists; its `status` and `error` (`AI_BUSY`, `AI_PROVIDER_ERROR`, `AGENT_TIMEOUT`, `NO_ANSWER`) say what happened | Clients must check `status`, not only the HTTP code |
| Client disconnect aborts the run and saves it as `interrupted` | Nobody pays for steps nobody reads | None |
| Runs private to the person who ran them; agents shared with the organization | A task can be as sensitive as a chat question. Agents are tools a team shares | No sharing of a run yet |
| Tools stored as a text array, validated by the API | Adding a tool needs no migration | The database does not reject an unknown name; the API and the loop ignore one |

## Measured
Against the local README, with Gemini 3.5 Flash-Lite:
- "Read the README and summarize how the repository is laid out and what the API conventions
  are": one search, then a bullet summary citing [1] and [4]. About 10 s, most of it in the
  first model call.
- "What are the rules for refunds?": three searches with different words, then "The provided
  documents do not contain information about rules for refunds". No invented answer.

## Known limitations
- ~~A server crash mid-run leaves it `running` forever.~~ Fixed in ADR-021: the worker's sweep
  closes it as `failed` (`RUN_ABANDONED`) after ten quiet minutes.
- No streaming of steps, and no web screen yet.
- No per-organization spend limit; the rate limit and step limits bound one person.
- Tools only read. Writing, behind approval, is ADR-018.
- Agent instructions are not versioned: editing one changes how old runs would be repeated.

## Interview notes
- **What is an agent, mechanically?** A loop: the model either answers or asks for tool calls;
  you run them and send the results back; repeat. Everything else is limits and safety.
- **Why not LangChain?** The loop is small, and owning it means owning the details that bite:
  Gemini's thought signatures, result ordering, limits, and the permission boundary.
- **How do you stop an agent leaking data?** It has no access of its own. Its tools run with
  the caller's permissions through the same SQL visibility rule as search, so it cannot read
  what the caller could not.
- **How do you stop it looping forever?** Hard limits on model calls, tool calls and time,
  enforced by the loop; the last call has tools switched off so it still answers.
- **What about prompt injection?** Tool results are marked as data, the tool list is enforced
  per call, and the tools only read. When tools can write, a person approves each action.
