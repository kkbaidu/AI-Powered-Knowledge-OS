import { and, asc, desc, eq, inArray, ne, sql, type SQL } from "drizzle-orm";
import type { Database, DbExecutor } from "../db/client.js";
import type { Calculation } from "../tables/query.js";
import {
  calculations,
  citations,
  conversations,
  documentChunks,
  documents,
  messages,
  workspaces,
} from "../db/schema/index.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";

export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;

export async function insertConversation(
  executor: DbExecutor,
  values: Pick<Conversation, "organizationId" | "userId" | "workspaceId" | "title">,
): Promise<Conversation> {
  const [row] = await executor.insert(conversations).values(values).returning();
  return row!;
}

// Only the person's own conversations, in this organization.
const isOwn = (viewer: WorkspaceViewer) =>
  and(eq(conversations.organizationId, viewer.organizationId), eq(conversations.userId, viewer.userId));

export function listConversations(executor: DbExecutor, viewer: WorkspaceViewer): Promise<Conversation[]> {
  return executor
    .select()
    .from(conversations)
    .where(isOwn(viewer))
    .orderBy(desc(conversations.updatedAt), desc(conversations.id))
    .limit(100);
}

export async function findConversation(
  executor: DbExecutor,
  viewer: WorkspaceViewer,
  id: string,
): Promise<Conversation | null> {
  const [row] = await executor
    .select()
    .from(conversations)
    .where(and(isOwn(viewer), eq(conversations.id, id)))
    .limit(1);
  return row ?? null;
}

export async function deleteConversation(executor: DbExecutor, viewer: WorkspaceViewer, id: string): Promise<boolean> {
  const rows = await executor
    .delete(conversations)
    .where(and(isOwn(viewer), eq(conversations.id, id)))
    .returning({ id: conversations.id });
  return rows.length > 0;
}

export async function insertMessage(
  executor: DbExecutor,
  values: typeof messages.$inferInsert,
): Promise<Message> {
  const [row] = await executor.insert(messages).values(values).returning();
  await executor
    .update(conversations)
    .set({ updatedAt: new Date() })
    .where(eq(conversations.id, values.conversationId));
  return row!;
}

export const DEFAULT_TITLE = "New conversation";

// Names a conversation after its first question, like most chat apps.
export async function setTitleIfNew(executor: DbExecutor, conversationId: string, question: string): Promise<void> {
  const title = question.length > 80 ? `${question.slice(0, 79).trimEnd()}…` : question;
  await executor
    .update(conversations)
    .set({ title })
    .where(and(eq(conversations.id, conversationId), eq(conversations.title, DEFAULT_TITLE)));
}

// The latest finished turns, oldest first, without the one just added.
export async function recentHistory(executor: DbExecutor, conversationId: string, excludeId: string, limit: number) {
  const rows = await executor
    .select({ role: messages.role, content: messages.content })
    .from(messages)
    .where(
      and(eq(messages.conversationId, conversationId), eq(messages.status, "complete"), ne(messages.id, excludeId)),
    )
    .orderBy(desc(messages.createdAt), desc(messages.id))
    .limit(limit);
  return rows.reverse();
}

export async function saveAnswer(
  db: Database,
  values: typeof messages.$inferInsert,
  cited: { number: number; chunkId: string; calculation?: Calculation }[],
): Promise<Message> {
  return db.transaction(async (tx) => {
    const message = await insertMessage(tx, values);
    if (cited.length > 0) {
      await tx.insert(citations).values(cited.map(({ number, chunkId }) => ({ number, chunkId, messageId: message.id })));
      const worked = cited.flatMap(({ calculation, ...c }) => (calculation ? [{ ...c, calculation, messageId: message.id }] : []));
      if (worked.length > 0) await tx.insert(calculations).values(worked);
    }
    return message;
  });
}

export function listMessages(executor: DbExecutor, conversationId: string): Promise<Message[]> {
  return executor
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.createdAt), asc(messages.id));
}

// A citation shows its source only if the person can see it NOW: a workspace may have
// become private, or the document deleted, since the answer was written. The visibility
// rule is in the join, so a hidden chunk's text is never read.
export function citationsFor(executor: DbExecutor, viewer: WorkspaceViewer, messageIds: string[]) {
  if (messageIds.length === 0) return Promise.resolve([]);
  const visible = (column: SQL | typeof documentChunks.content) =>
    sql`case when ${workspaces.id} is null then null else ${column} end`;
  return executor
    .select({
      messageId: citations.messageId,
      number: citations.number,
      chunkId: sql<string | null>`${visible(sql`${documentChunks.id}`)}`,
      text: sql<string | null>`${visible(documentChunks.content)}`,
      section: sql<string | null>`${visible(sql`${documentChunks.section}`)}`,
      page: sql<number | null>`${visible(sql`${documentChunks.page}`)}`,
      documentId: sql<string | null>`${visible(sql`${documents.id}`)}`,
      documentName: sql<string | null>`${visible(sql`${documents.name}`)}`,
      calculation: sql<Calculation | null>`${visible(sql`${calculations.calculation}`)}`,
    })
    .from(citations)
    .leftJoin(documentChunks, eq(documentChunks.id, citations.chunkId))
    .leftJoin(documents, eq(documents.id, documentChunks.documentId))
    .leftJoin(workspaces, and(eq(workspaces.id, documentChunks.workspaceId), visibleTo(executor, viewer)))
    .leftJoin(calculations, and(eq(calculations.messageId, citations.messageId), eq(calculations.number, citations.number)))
    .where(inArray(citations.messageId, messageIds))
    .orderBy(asc(citations.messageId), asc(citations.number));
}
