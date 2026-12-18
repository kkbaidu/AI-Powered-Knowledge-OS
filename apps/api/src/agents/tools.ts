import { z } from "zod";
import type { ToolDeclaration } from "../ai/agentModel.js";
import { uploadDocument, type DocumentDeps } from "../documents/documents.service.js";
import { readDocumentChunks, type SearchScope } from "../search/search.repository.js";
import { search, type SearchDeps } from "../search/search.service.js";
import { findTables, work } from "../tables/calculate.js";
import { OPERATIONS, QueryError, tableQuery, TESTS } from "../tables/query.js";
import { BusinessRuleError } from "../types/errors.js";
import { findVisibleWorkspace } from "../workspaces/workspaces.repository.js";

// Everything a tool may touch. The scope carries the person running the agent, so a tool
// can only ever reach what they could open themselves (ADR-009, ADR-013).
export interface ToolContext {
  deps: SearchDeps & Partial<Pick<DocumentDeps, "storage" | "documentQueue">>;
  scope: SearchScope;
  sources: SourceRegistry;
}

// A tool error the model should see and can recover from ("no such document"), as opposed
// to a bug, which fails the run.
export class ToolError extends Error {}

interface Tool<Args extends z.ZodType> {
  declaration: ToolDeclaration;
  args: Args;
  // Changes something: the run pauses until the person running it approves (ADR-018).
  needsApproval?: boolean;
  // Checks that need the database, run before asking for approval so a person is never
  // asked to approve something that cannot happen. `run` checks again: things change.
  check?(context: ToolContext, args: z.infer<Args>): Promise<void>;
  run(context: ToolContext, args: z.infer<Args>): Promise<Record<string, unknown>>;
}
const tool = <Args extends z.ZodType>(t: Tool<Args>) => t;

const TEXT_PER_RESULT = 1_600; // chars of each search result the model sees; a table's passage fits whole
const SEARCH_RESULTS = 6;
const READ_CHARS = 6_000; // per read_document call
const READ_CHUNKS = 20;

const searchDocuments = tool({
  declaration: {
    name: "search_documents",
    description:
      "Search the organization's documents by meaning and by keywords. Returns the best matching passages, each with a source number to cite and the id of its document. Search again with other words if the results do not answer the question.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "What to look for, in plain words or exact terms." } },
      required: ["query"],
    },
  },
  args: z.object({ query: z.string().trim().min(1).max(500) }),
  async run({ deps, scope, sources }, { query }) {
    const { results } = await search(deps, scope, { query, limit: SEARCH_RESULTS });
    if (results.length === 0) return { results: [], note: "Nothing matched. Try other words." };
    return {
      results: results.map((r) => ({
        source: sources.add(r.chunkId),
        document: r.document,
        section: r.section,
        page: r.page,
        text: clip(r.text, TEXT_PER_RESULT),
      })),
    };
  },
});

const readDocument = tool({
  declaration: {
    name: "read_document",
    description:
      "Read one document in order, part by part, for example to summarize it. Takes a document id from search results. Returns its text with source numbers, and nextPart when there is more to read.",
    parameters: {
      type: "object",
      properties: {
        documentId: { type: "string", description: "The document's id, from search_documents." },
        fromPart: { type: "integer", description: "Where to continue: the nextPart of the previous read. 0 or absent: the start." },
      },
      required: ["documentId"],
    },
  },
  args: z.object({ documentId: z.uuid(), fromPart: z.number().int().min(0).default(0) }),
  async run({ deps, scope, sources }, { documentId, fromPart }) {
    const chunks = await readDocumentChunks(deps.db, scope, { documentId, fromPosition: fromPart, limit: READ_CHUNKS });
    // Not found, not visible and out of scope look the same: the model (and a document
    // trying to steer it) learns nothing about what exists elsewhere.
    if (chunks.length === 0) {
      throw new ToolError(fromPart === 0 ? "Document not found." : "There is nothing more to read in this document.");
    }
    const parts = [];
    let chars = 0;
    for (const chunk of chunks) {
      if (parts.length > 0 && chars + chunk.content.length > READ_CHARS) break;
      chars += chunk.content.length;
      parts.push({ source: sources.add(chunk.id), section: chunk.section, page: chunk.page, text: chunk.content });
    }
    const next = chunks[parts.length];
    return {
      document: { id: chunks[0]!.documentId, name: chunks[0]!.documentName },
      parts,
      nextPart: next ? next.position : null,
    };
  },
});

const calculateTable = tool({
  declaration: {
    name: "calculate_table",
    description:
      "Work out a total, average, count, highest, lowest or complete list over every row of a spreadsheet table. Use it instead of adding up or counting rows yourself. Takes the source number of any passage from that table, and column names exactly as that passage's headings show them.",
    parameters: {
      type: "object",
      properties: {
        source: { type: "integer", description: "The source number of a passage from the table." },
        operation: { type: "string", enum: [...OPERATIONS] },
        column: { type: "string", description: "The column of numbers (or dates, for highest and lowest). Not for count or list." },
        filters: {
          type: "array",
          description: "Conditions a row must meet, all of them.",
          items: {
            type: "object",
            properties: {
              column: { type: "string" },
              test: { type: "string", enum: [...TESTS] },
              value: { type: "string", description: "Dates as 2027-03-31, numbers without units, percentages as 6%." },
            },
            required: ["column", "test"],
          },
        },
        groupBy: { type: "string", description: "A column: one result for each of its values." },
        limit: { type: "integer", description: "How many, for highest and lowest." },
      },
      required: ["source", "operation"],
    },
  },
  args: tableQuery.extend({ source: z.number().int().min(1) }),
  async run({ deps, scope, sources }, { source, ...query }) {
    const passage = sources.chunkId(source);
    // Looked up again with the runner's permissions, not trusted because it was seen before.
    const [table] = passage ? await findTables(deps.db, scope, [passage]) : [];
    if (!table) throw new ToolError("That source is not part of a spreadsheet table.");
    try {
      const { text, section, chunkId } = work(table, query);
      return { source: sources.add(chunkId), document: table.document, section, text };
    } catch (err) {
      if (!(err instanceof QueryError)) throw err;
      throw new ToolError(`Can't work that out: ${err.message}. The columns are: ${table.columns.map((c) => `${c.name} (${c.mixed ? "mixed units" : c.kind})`).join(", ")}.`);
    }
  },
});

// Where save_note may write: a workspace the runner can see, inside the agent's scope, not
// archived, and only if the runner may add documents. Returns that workspace.
async function noteWorkspace({ deps, scope }: ToolContext, workspaceId: string | undefined) {
  const id = workspaceId ?? scope.workspaceId;
  if (!id) throw new ToolError("Say which workspace to save the note in (workspaceId).");
  if (scope.workspaceId && id !== scope.workspaceId) throw new ToolError("This agent can only save notes in its own workspace.");
  if (!scope.viewer.permissions.has("document.create")) {
    throw new ToolError("The person running this agent may not add documents.");
  }
  const workspace = await findVisibleWorkspace(deps.db, scope.viewer, id);
  if (!workspace) throw new ToolError("Workspace not found.");
  if (workspace.archivedAt) throw new ToolError("That workspace is archived.");
  return workspace;
}

const saveNote = tool({
  declaration: {
    name: "save_note",
    description:
      "Save a note (for example a summary or a report) as a new Markdown document in a workspace, where it will be searchable. A person must approve it first, so write the note in full. Cite sources in it as [n] where useful.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "A short title; also the file name." },
        content: { type: "string", description: "The note itself, in Markdown." },
        workspaceId: { type: "string", description: "Where to save it. Leave out if the agent works in one workspace." },
      },
      required: ["title", "content"],
    },
  },
  args: z.object({
    // No slashes or control characters: it becomes a file name.
    title: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .refine((t) => !/[/\\\p{Cc}]/u.test(t), "No slashes or control characters"),
    content: z.string().trim().min(1).max(20_000),
    workspaceId: z.uuid().optional(),
  }),
  needsApproval: true,
  async check(context, { workspaceId }) {
    await noteWorkspace(context, workspaceId);
  },
  async run(context, { title, content, workspaceId }) {
    const workspace = await noteWorkspace(context, workspaceId);
    const { db, storage, documentQueue } = context.deps;
    if (!storage || !documentQueue) throw new Error("save_note needs storage and the document queue");
    try {
      const document = await uploadDocument({ db, storage, documentQueue }, workspace, context.scope.viewer.userId, {
        name: `${title}.md`,
        // The title as the top heading (chunks get it as their section), unless the model
        // already wrote one.
        content: Buffer.from(`${/^#\s/.test(content) ? "" : `# ${title}\n\n`}${content}\n`),
        },
        // Marked as an agent's: it never starts another agent run (see documentOrigin).
        "agent",
      );
      return {
        document: { id: document.id, name: document.name },
        workspace: { id: workspace.id, name: workspace.name },
        note: "Saved. It will be searchable once processed.",
      };
    } catch (err) {
      // Same checksum in the same workspace: the note is already there.
      if (err instanceof BusinessRuleError) throw new ToolError("An identical note is already in that workspace.");
      throw err;
    }
  },
});

export const TOOLS = { search_documents: searchDocuments, read_document: readDocument, calculate_table: calculateTable, save_note: saveNote } as const;
export type ToolName = keyof typeof TOOLS;
export const TOOL_NAMES = Object.keys(TOOLS) as [ToolName, ...ToolName[]];

export const isToolName = (name: string): name is ToolName => Object.hasOwn(TOOLS, name);

export type PreparedCall = { tool: Tool<z.ZodType>; args: unknown };

// Checks one call the model asked for, without running it. Anything the model got wrong
// comes back as an error it can read and correct; it never reaches the tool, or a person.
export async function prepareCall(
  context: ToolContext,
  allowed: readonly string[],
  name: string,
  rawArgs: Record<string, unknown>,
): Promise<PreparedCall | { error: string }> {
  // The agent's own list decides, not the model: a model talked into calling a tool the
  // agent was not given (or one that does not exist) gets an error, not the tool.
  if (!isToolName(name) || !allowed.includes(name)) return { error: `There is no tool called ${name}.` };
  const selected: Tool<z.ZodType> = TOOLS[name];
  const args = selected.args.safeParse(rawArgs);
  if (!args.success) return { error: `Invalid arguments: ${z.prettifyError(args.error)}` };
  try {
    await selected.check?.(context, args.data);
  } catch (err) {
    if (err instanceof ToolError) return { error: err.message };
    throw err;
  }
  return { tool: selected, args: args.data };
}

export async function runPrepared(context: ToolContext, call: PreparedCall): Promise<{ output: Record<string, unknown>; error?: string }> {
  try {
    return { output: await call.tool.run(context, call.args) };
  } catch (err) {
    if (err instanceof ToolError) return failed(err.message);
    throw err;
  }
}

// Check, then run: for tools that need no approval.
export async function callTool(
  context: ToolContext,
  allowed: readonly string[],
  name: string,
  rawArgs: Record<string, unknown>,
): Promise<{ output: Record<string, unknown>; error?: string }> {
  const prepared = await prepareCall(context, allowed, name, rawArgs);
  return "error" in prepared ? failed(prepared.error) : runPrepared(context, prepared);
}

const failed = (error: string) => ({ output: { error }, error });

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// Numbers every passage the agent has seen, across all its tool calls, so the answer can
// cite [1], [2]... The same passage keeps its number.
export class SourceRegistry {
  private readonly numbers = new Map<string, number>();
  // Rebuilt from chunkIds() when a paused run carries on.
  constructor(chunkIds: readonly string[] = []) {
    for (const id of chunkIds) this.add(id);
  }
  chunkIds(): string[] {
    return [...this.numbers.keys()];
  }
  add(chunkId: string): number {
    let n = this.numbers.get(chunkId);
    if (n === undefined) {
      n = this.numbers.size + 1;
      this.numbers.set(chunkId, n);
    }
    return n;
  }
  get size(): number {
    return this.numbers.size;
  }
  chunkId(number: number): string | undefined {
    for (const [id, n] of this.numbers) if (n === number) return id;
    return undefined;
  }
}
