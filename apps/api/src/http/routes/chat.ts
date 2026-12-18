import { Router, type Request } from "express";
import { z } from "zod";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import {
  citationsFor,
  DEFAULT_TITLE,
  deleteConversation,
  findConversation,
  insertConversation,
  listConversations,
  listMessages,
  type Conversation,
} from "../../chat/chat.repository.js";
import { createConversationBody, sendMessageBody } from "../../chat/chat.schemas.js";
import { clearFeedback, feedbackBody, feedbackFor, findRatableAnswer, setFeedback } from "../../feedback/feedback.js";
import { answerQuestion, type ChatDeps, type Send } from "../../chat/chat.service.js";
import type { WorkspaceViewer } from "../../workspaces/workspaces.repository.js";
import { findVisibleWorkspace } from "../../workspaces/workspaces.repository.js";
import { AppError, NotFoundError } from "../../types/errors.js";
import { logger } from "../../logger.js";
import type { Response } from "express";
import { getAuth } from "../middleware/requireAuth.js";
import { getMembership, requirePermission } from "../middleware/requireMembership.js";
import { rateLimit, type RateLimitRuleSpec } from "../middleware/rateLimit.js";
import { validate, type Validated } from "../middleware/validate.js";

// Each question costs a search and a model call.
export const CHAT_RATE_LIMIT: RateLimitRuleSpec = {
  name: "chat",
  limit: 10,
  windowSeconds: 60,
  key: (_req, res) => getAuth(res).userId,
};

const conversationNotFound = () => new NotFoundError("Conversation not found", "CONVERSATION_NOT_FOUND");

function viewerOf(res: Response): WorkspaceViewer {
  const { organizationId, permissions } = getMembership(res);
  return { organizationId, permissions, userId: getAuth(res).userId };
}

const toPublicConversation = (c: Conversation) => ({
  id: c.id,
  title: c.title,
  workspaceId: c.workspaceId,
  createdAt: c.createdAt,
  updatedAt: c.updatedAt,
});

export type ChatRouterDeps = Omit<ChatDeps, "chatModel"> & { chatModel?: ChatDeps["chatModel"]; rateLimiter: RateLimiter };

// Mounted at /organizations/:organizationId/conversations, behind requireMembership.
export function chatRouter(deps: ChatRouterDeps): Router {
  const { db } = deps;
  const router = Router();
  router.use(requirePermission("ai.chat"));

  async function loadConversation(req: Request, res: Response): Promise<Conversation> {
    const id = z.uuid().safeParse(req.params.conversationId);
    const conversation = id.success ? await findConversation(db, viewerOf(res), id.data) : null;
    if (!conversation) throw conversationNotFound();
    return conversation;
  }

  router.post("/", validate({ body: createConversationBody }), async (_req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof createConversationBody }>;
    const viewer = viewerOf(res);
    if (body.workspaceId && !(await findVisibleWorkspace(db, viewer, body.workspaceId))) {
      throw new NotFoundError("Workspace not found", "WORKSPACE_NOT_FOUND");
    }
    const conversation = await insertConversation(db, {
      organizationId: viewer.organizationId,
      userId: viewer.userId,
      workspaceId: body.workspaceId ?? null,
      title: DEFAULT_TITLE,
    });
    res.status(201).json({ success: true, data: { conversation: toPublicConversation(conversation) } });
  });

  router.get("/", async (_req, res) => {
    const conversations = await listConversations(db, viewerOf(res));
    res.status(200).json({ success: true, data: { conversations: conversations.map(toPublicConversation) } });
  });

  router.get("/:conversationId", async (req, res) => {
    const conversation = await loadConversation(req, res);
    const messages = await listMessages(db, conversation.id);
    const ids = messages.map((m) => m.id);
    const [cited, feedback] = await Promise.all([citationsFor(db, viewerOf(res), ids), feedbackFor(db, ids)]);
    res.status(200).json({
      success: true,
      data: {
        conversation: toPublicConversation(conversation),
        messages: messages.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          status: m.status,
          grounding: m.grounding,
          feedback: feedback.get(m.id) ?? null,
          createdAt: m.createdAt,
          citations: cited
            .filter((c) => c.messageId === m.id)
            .map((c) => ({
              number: c.number,
              // null when the source was deleted or is no longer visible to this person
              source: c.chunkId
                ? { chunkId: c.chunkId, text: c.text, section: c.section, page: c.page, document: { id: c.documentId, name: c.documentName }, calculation: c.calculation }
                : null,
            })),
        })),
      },
    });
  });

  router.delete("/:conversationId", async (req, res) => {
    const conversation = await loadConversation(req, res);
    await deleteConversation(db, viewerOf(res), conversation.id);
    res.status(204).end();
  });

  // A thumbs up or down on one answer (ADR-042). Rating again replaces it; DELETE takes it back.
  async function loadAnswer(req: Request, res: Response) {
    const conversation = await loadConversation(req, res);
    const id = z.uuid().safeParse(req.params.messageId);
    const answer = id.success ? await findRatableAnswer(db, conversation.id, id.data) : null;
    if (!answer) throw new NotFoundError("Answer not found", "ANSWER_NOT_FOUND");
    return answer;
  }

  router.put("/:conversationId/messages/:messageId/feedback", validate({ body: feedbackBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof feedbackBody }>;
    const answer = await loadAnswer(req, res);
    const feedback = await setFeedback(db, answer.id, body);
    res.status(200).json({ success: true, data: { feedback } });
  });

  router.delete("/:conversationId/messages/:messageId/feedback", async (req, res) => {
    const answer = await loadAnswer(req, res);
    await clearFeedback(db, answer.id);
    res.status(204).end();
  });

  // The answer streams as server-sent events: `sources` first, then `token`s as the model
  // writes, then `done` (or `error`). Everything that can fail with a normal HTTP error
  // happens before the stream starts.
  router.post(
    "/:conversationId/messages",
    rateLimit(deps.rateLimiter, [CHAT_RATE_LIMIT]),
    validate({ body: sendMessageBody }),
    async (req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof sendMessageBody }>;
      const conversation = await loadConversation(req, res);
      const { chatModel } = deps;
      if (!chatModel) {
        throw new AppError({ code: "AI_UNAVAILABLE", message: "AI chat is not configured", statusCode: 503 });
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        // no-transform: proxies must not compress (and so buffer) the stream. The web app's
        // Next.js proxy gzipped it into one chunk at the end without this.
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no", // tells nginx-style proxies not to hold the stream back
      });
      res.flushHeaders();
      const send: Send = (event, data) => {
        if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      // The person closed the tab or pressed stop: stop paying for tokens nobody will read.
      const stop = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) stop.abort();
      });

      try {
        await answerQuestion({ ...deps, chatModel }, viewerOf(res), conversation, body.content, send, stop.signal);
      } catch (err) {
        // The status line is already sent, so the error handler cannot answer any more.
        (req.log ?? logger).error({ err }, "Chat failed");
        send("error", { code: "INTERNAL_ERROR", message: "Something went wrong" });
      }
      res.end();
    },
  );

  return router;
}
