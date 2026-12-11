import { z } from "zod";
import type { ToolDeclaration } from "../ai/agentModel.js";
import { readDocumentChunks, type SearchScope } from "../search/search.repository.js";
import { search, type SearchDeps } from "../search/search.service.js";

// Everything a tool may touch. The scope carries the person running the agent, so a tool
// can only ever reach what they could open themselves (ADR-009, ADR-013).
export interface ToolContext {
  deps: SearchDeps;
  scope: SearchScope;
  sources: SourceRegistry;
}

// A tool error the model should see and can recover from ("no such document"), as opposed
// to a bug, which fails the run.
export class ToolError extends Error {}

interface Tool<Args extends z.ZodType> {
  declaration: ToolDeclaration;
  args: Args;
  run(context: ToolContext, args: z.infer<Args>): Promise<Record<string, unknown>>;
}
const tool = <Args extends z.ZodType>(t: Tool<Args>) => t;

const TEXT_PER_RESULT = 1_200; // chars of each search result the model sees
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

export const TOOLS = { search_documents: searchDocuments, read_document: readDocument } as const;
export type ToolName = keyof typeof TOOLS;
export const TOOL_NAMES = Object.keys(TOOLS) as [ToolName, ...ToolName[]];

export const isToolName = (name: string): name is ToolName => Object.hasOwn(TOOLS, name);

// Runs one call the model asked for. Anything the model got wrong comes back as an error it
// can read and correct; it never reaches the tool.
export async function callTool(
  context: ToolContext,
  allowed: readonly string[],
  name: string,
  rawArgs: Record<string, unknown>,
): Promise<{ output: Record<string, unknown>; error?: string }> {
  // The agent's own list decides, not the model: a model talked into calling a tool the
  // agent was not given (or one that does not exist) gets an error, not the tool.
  if (!isToolName(name) || !allowed.includes(name)) {
    return failed(`There is no tool called ${name}.`);
  }
  const selected: Tool<z.ZodType> = TOOLS[name];
  const args = selected.args.safeParse(rawArgs);
  if (!args.success) return failed(`Invalid arguments: ${z.prettifyError(args.error)}`);
  try {
    return { output: await selected.run(context, args.data) };
  } catch (err) {
    if (err instanceof ToolError) return failed(err.message);
    throw err;
  }
}

const failed = (error: string) => ({ output: { error }, error });

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// Numbers every passage the agent has seen, across all its tool calls, so the answer can
// cite [1], [2]... The same passage keeps its number.
export class SourceRegistry {
  private readonly numbers = new Map<string, number>();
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
