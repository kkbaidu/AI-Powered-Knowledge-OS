import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { DbExecutor } from "../db/client.js";
import { answerFeedback, citations, conversations, documentChunks, documents, messages, workspaces } from "../db/schema/index.js";
import { visibleTo, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import type { FeedbackReason } from "./feedback.js";

export const qualityQuery = z.object({
  days: z.coerce.number().int().pipe(z.union([z.literal(7), z.literal(30), z.literal(90)])).default(30),
});

const LIST_LIMIT = 50;
const UNANSWERED_SCAN = 500; // not-found answers read to group into questions

type Workspace = { id: string; name: string };
export type FlaggedAnswer = {
  messageId: string;
  question: string | null;
  answer: string;
  verdict: string | null;
  reason: FeedbackReason | null;
  comment: string | null;
  flaggedAt: Date;
  documents: { id: string; name: string }[];
};
export type UnansweredQuestion = { question: string; count: number; lastAskedAt: Date; searched: Workspace[] };

// The question an answer replies to: the latest question before it in its conversation.
const questionOf = sql<string | null>`(
  select q.content from ${messages} q
  where q.conversation_id = ${messages.conversationId} and q.role = 'user' and q.created_at <= ${messages.createdAt}
  order by q.created_at desc, q.id desc limit 1
)`;

// Answers written in this organization in the window. Questions are not tied to who
// asked: the report never names anyone (ADR-042).
const inWindow = (organizationId: string, since: Date) =>
  and(eq(conversations.organizationId, organizationId), eq(messages.role, "assistant"), sql`${messages.createdAt} >= ${since}`);

export async function qualityReport(executor: DbExecutor, viewer: WorkspaceViewer, days: number, now = new Date()) {
  const since = new Date(now.getTime() - days * 86_400_000);
  const scope = inWindow(viewer.organizationId, since);

  const [summary] = await executor
    .select({
      answers: sql<number>`count(*)::int`,
      helpful: sql<number>`count(*) filter (where ${answerFeedback.rating} = 'up')::int`,
      flagged: sql<number>`count(*) filter (where ${answerFeedback.rating} = 'down')::int`,
      notFound: sql<number>`count(*) filter (where ${messages.grounding}->>'verdict' = 'not_found')::int`,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .leftJoin(answerFeedback, eq(answerFeedback.messageId, messages.id))
    .where(and(scope, eq(messages.status, "complete")));

  const flaggedRows = await executor
    .select({
      messageId: messages.id,
      question: questionOf,
      answer: messages.content,
      verdict: sql<string | null>`${messages.grounding}->>'verdict'`,
      reason: answerFeedback.reason,
      comment: answerFeedback.comment,
      flaggedAt: answerFeedback.updatedAt,
    })
    .from(answerFeedback)
    .innerJoin(messages, eq(messages.id, answerFeedback.messageId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(scope, eq(answerFeedback.rating, "down")))
    .orderBy(sql`${answerFeedback.updatedAt} desc`)
    .limit(LIST_LIMIT);

  const cited = await citedDocuments(executor, viewer, flaggedRows.map((r) => r.messageId));
  const flagged: FlaggedAnswer[] = flaggedRows.map((r) => ({ ...r, documents: cited.get(r.messageId) ?? [] }));

  const notFoundRows = await executor
    .select({
      question: questionOf,
      askedAt: messages.createdAt,
      searched: sql<Workspace[] | null>`${messages.grounding}->'searched'`,
    })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(scope, sql`${messages.grounding}->>'verdict' = 'not_found'`))
    .orderBy(sql`${messages.createdAt} desc`)
    .limit(UNANSWERED_SCAN);

  return {
    days,
    summary: summary ?? { answers: 0, helpful: 0, flagged: 0, notFound: 0 },
    flagged,
    unanswered: groupQuestions(notFoundRows).slice(0, LIST_LIMIT),
  };
}

// The documents a flagged answer cited, by name: what an admin would open to fix it. Only
// documents the admin can see; a deleted one simply drops out.
async function citedDocuments(executor: DbExecutor, viewer: WorkspaceViewer, messageIds: string[]) {
  const byMessage = new Map<string, { id: string; name: string }[]>();
  if (messageIds.length === 0) return byMessage;
  const rows = await executor
    .selectDistinct({ messageId: citations.messageId, id: documents.id, name: documents.name })
    .from(citations)
    .innerJoin(documentChunks, eq(documentChunks.id, citations.chunkId))
    .innerJoin(documents, eq(documents.id, documentChunks.documentId))
    .innerJoin(workspaces, and(eq(workspaces.id, documentChunks.workspaceId), visibleTo(executor, viewer)))
    .where(inArray(citations.messageId, messageIds));
  for (const { messageId, ...doc } of rows) {
    const list = byMessage.get(messageId) ?? [];
    list.push(doc);
    byMessage.set(messageId, list);
  }
  for (const list of byMessage.values()) list.sort((a, b) => a.name.localeCompare(b.name));
  return byMessage;
}

// "What's the parental leave policy?" and "what's the parental leave policy" are one gap.
export const questionKey = (q: string) =>
  q
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s?.!]+$/, "")
    .trim();

// Groups not-found answers (newest first) into questions, most asked first; ties go to the
// most recent. Keeps the latest wording, and every workspace any of them searched.
export function groupQuestions(
  rows: { question: string | null; askedAt: Date; searched: Workspace[] | null }[],
): UnansweredQuestion[] {
  const groups = new Map<string, UnansweredQuestion>();
  for (const row of rows) {
    if (!row.question) continue;
    const key = questionKey(row.question);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { question: row.question, count: 1, lastAskedAt: row.askedAt, searched: [...(row.searched ?? [])] });
      continue;
    }
    group.count += 1;
    for (const w of row.searched ?? []) if (!group.searched.some((s) => s.id === w.id)) group.searched.push(w);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || b.lastAskedAt.getTime() - a.lastAskedAt.getTime());
}
