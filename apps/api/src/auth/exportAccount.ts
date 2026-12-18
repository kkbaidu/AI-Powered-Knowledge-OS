import { and, asc, eq, inArray } from "drizzle-orm";
import { recordAudit } from "../audit/audit.js";
import type { Database } from "../db/client.js";
import {
  agentRuns,
  agents,
  answerFeedback,
  auditEvents,
  citations,
  conversations,
  documentChunks,
  documents,
  messages,
  oauthIdentities,
  organizationMembers,
  organizations,
  roles,
  sessions,
  users,
  workspaces,
  calendarConnections,
} from "../db/schema/index.js";
import { NotFoundError } from "../types/errors.js";

// Everything Atlas keeps about one person, as one JSON document (ADR-053): what they wrote and
// were answered, where, and how their account is used. Not the organization's documents: a
// cited source is named (document, section, page), its text stays with the organization.
// Never secrets: no password hash, token hashes or Google subject id.
export async function exportAccount(db: Database, userId: string) {
  // One snapshot (repeatable read): a conversation written mid-export is in it whole or not
  // at all, and every list agrees with the others.
  return db.transaction(async (tx) => {

    const [user] = await tx.select().from(users).where(eq(users.id, userId));
    if (!user) throw new NotFoundError("User not found", "USER_NOT_FOUND");

    const google = await tx
      .select({ email: oauthIdentities.email, linkedAt: oauthIdentities.createdAt })
      .from(oauthIdentities)
      .where(and(eq(oauthIdentities.userId, userId), eq(oauthIdentities.provider, "google")));

    // Google Calendar, if connected (ADR-058): which account, never the token.
    const [calendar] = await tx
      .select({ email: calendarConnections.googleEmail, status: calendarConnections.status, connectedAt: calendarConnections.createdAt })
      .from(calendarConnections)
      .where(eq(calendarConnections.userId, userId));

    const sessionRows = await tx
      .select({
        device: sessions.deviceInfo,
        ip: sessions.ipAddress,
        signedInAt: sessions.createdAt,
        lastUsedAt: sessions.lastUsedAt,
        expiresAt: sessions.expiresAt,
        ended: sessions.revoked,
      })
      .from(sessions)
      .where(eq(sessions.userId, userId))
      .orderBy(asc(sessions.createdAt));

    const memberships = await tx
      .select({
        id: organizations.id,
        name: organizations.name,
        ownerId: organizations.ownerId,
        role: roles.name,
        status: organizationMembers.status,
        joinedAt: organizationMembers.joinedAt,
      })
      .from(organizationMembers)
      .innerJoin(organizations, eq(organizations.id, organizationMembers.organizationId))
      .innerJoin(roles, eq(roles.id, organizationMembers.roleId))
      .where(eq(organizationMembers.userId, userId))
      .orderBy(asc(organizationMembers.joinedAt));
    const orgName = new Map(memberships.map((m) => [m.id, m.name]));

    const convos = await tx
      .select({
        id: conversations.id,
        organizationId: conversations.organizationId,
        workspace: workspaces.name,
        title: conversations.title,
        startedAt: conversations.createdAt,
        updatedAt: conversations.updatedAt,
      })
      .from(conversations)
      .leftJoin(workspaces, eq(workspaces.id, conversations.workspaceId))
      .where(eq(conversations.userId, userId))
      .orderBy(asc(conversations.createdAt));
    const convoIds = convos.map((c) => c.id);

    const messageRows = convoIds.length
      ? await tx
          .select({
            id: messages.id,
            conversationId: messages.conversationId,
            role: messages.role,
            content: messages.content,
            status: messages.status,
            createdAt: messages.createdAt,
            rating: answerFeedback.rating,
            reason: answerFeedback.reason,
            comment: answerFeedback.comment,
          })
          .from(messages)
          .leftJoin(answerFeedback, eq(answerFeedback.messageId, messages.id))
          .where(inArray(messages.conversationId, convoIds))
          .orderBy(asc(messages.createdAt), asc(messages.id))
      : [];
    const messageIds = messageRows.map((m) => m.id);

    const sourceRows = messageIds.length
      ? await tx
          .select({
            messageId: citations.messageId,
            number: citations.number,
            document: documents.name,
            section: documentChunks.section,
            page: documentChunks.page,
          })
          .from(citations)
          .leftJoin(documentChunks, eq(documentChunks.id, citations.chunkId))
          .leftJoin(documents, eq(documents.id, documentChunks.documentId))
          .where(inArray(citations.messageId, messageIds))
          .orderBy(asc(citations.number))
      : [];

    const runs = await tx
      .select({
        organizationId: agentRuns.organizationId,
        agent: agents.name,
        input: agentRuns.input,
        output: agentRuns.output,
        status: agentRuns.status,
        error: agentRuns.error,
        startedAt: agentRuns.startedAt,
        finishedAt: agentRuns.finishedAt,
      })
      .from(agentRuns)
      .innerJoin(agents, eq(agents.id, agentRuns.agentId))
      .where(eq(agentRuns.userId, userId))
      .orderBy(asc(agentRuns.startedAt));

    const accountEvents = await tx
      .select({ action: auditEvents.action, at: auditEvents.occurredAt, ip: auditEvents.ip })
      .from(auditEvents)
      .where(eq(auditEvents.chain, `user:${userId}`))
      .orderBy(asc(auditEvents.seq));

    const sourcesOf = (messageId: string) =>
      sourceRows
        .filter((s) => s.messageId === messageId)
        // A source whose document was deleted since keeps its number, with nothing to name.
        .map((s) => ({ number: s.number, document: s.document ?? null, section: s.section ?? null, page: s.page ?? null }));

    return {
      format: "atlas-account-export",
      version: 1,
      exportedAt: new Date().toISOString(),
      account: {
        id: user.id,
        email: user.email,
        displayName: user.displayName,
        status: user.status,
        createdAt: user.createdAt,
        signIn: { password: user.passwordHash !== null, google: google[0] ?? null },
        googleCalendar: calendar ?? null,
      },
      sessions: sessionRows,
      organizations: memberships.map(({ ownerId, ...m }) => ({ ...m, owner: ownerId === userId })),
      conversations: convos.map(({ organizationId, ...c }) => ({
        ...c,
        organization: orgName.get(organizationId) ?? null,
        messages: messageRows
          .filter((m) => m.conversationId === c.id)
          .map((m) => ({
            role: m.role,
            content: m.content,
            status: m.status,
            createdAt: m.createdAt,
            ...(m.role === "assistant" && { sources: sourcesOf(m.id) }),
            ...(m.rating && { feedback: { rating: m.rating, reason: m.reason, comment: m.comment } }),
          })),
      })),
      agentRuns: runs.map(({ organizationId, ...r }) => ({ ...r, organization: orgName.get(organizationId) ?? null })),
      accountEvents,
    };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

// Recorded on the person's own chain: who took a copy of their data, and from where.
export async function recordExport(db: Database, userId: string): Promise<void> {
  await db.transaction((tx) =>
    recordAudit(tx, { organizationId: null, actorId: userId, action: "account.exported", target: { type: "user", id: userId } }),
  );
}
