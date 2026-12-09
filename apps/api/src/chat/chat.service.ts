import type { ChatModel } from "../ai/chat.js";
import { ChatModelError } from "../ai/geminiChat.js";
import { logger } from "../logger.js";
import { search, type SearchDeps, type SearchResult } from "../search/search.service.js";
import type { WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import {
  insertMessage,
  recentHistory,
  saveAnswer,
  setTitleIfNew,
  type Conversation,
} from "./chat.repository.js";
import { buildChatRequest, citedNumbers, MAX_SOURCES, NO_SOURCES_ANSWER } from "./prompt.js";

export interface ChatDeps extends SearchDeps {
  chatModel: ChatModel;
}

// Where the answer goes as it is written: server-sent events in production, a list in tests.
export type Send = (event: "sources" | "token" | "done" | "error", data: unknown) => void;

const HISTORY_LIMIT = 6;

// Retrieval-augmented generation: find the chunks the person may see, give them to the
// model with the question, stream the answer, and keep which sources it cited.
export async function answerQuestion(
  deps: ChatDeps,
  viewer: WorkspaceViewer,
  conversation: Conversation,
  question: string,
  send: Send,
  signal: AbortSignal,
): Promise<void> {
  const { db, chatModel } = deps;
  const asked = await insertMessage(db, { conversationId: conversation.id, role: "user", content: question });
  await setTitleIfNew(db, conversation.id, question);
  const history = await recentHistory(db, conversation.id, asked.id, HISTORY_LIMIT);

  // Searched with the person's permissions as they are now, so an answer can only draw on
  // what they could open themselves.
  const scope = { viewer, ...(conversation.workspaceId ? { workspaceId: conversation.workspaceId } : {}) };
  const { results: sources } = await search(deps, scope, { query: question, limit: MAX_SOURCES });
  send("sources", sources.map(toSourceSummary));

  if (sources.length === 0) {
    send("token", { text: NO_SOURCES_ANSWER });
    const message = await saveAnswer(db, { conversationId: conversation.id, role: "assistant", content: NO_SOURCES_ANSWER }, []);
    send("done", { messageId: message.id, status: "complete", citations: [] });
    return;
  }

  let answer = "";
  let usage: { inputTokens: number; outputTokens: number } | undefined;
  let failure: unknown;
  try {
    for await (const event of chatModel.stream(buildChatRequest(question, sources, history), signal)) {
      if (event.type === "text") {
        answer += event.text;
        send("token", { text: event.text });
      } else {
        usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens };
      }
    }
  } catch (err) {
    failure = err;
  }

  const status = signal.aborted ? "interrupted" : failure ? "failed" : "complete";
  const cited = citedNumbers(answer, sources.length).map((number) => ({ number, chunkId: sources[number - 1]!.chunkId }));
  const message = await saveAnswer(
    db,
    {
      conversationId: conversation.id,
      role: "assistant",
      content: answer,
      status,
      model: chatModel.model,
      inputTokens: usage?.inputTokens,
      outputTokens: usage?.outputTokens,
    },
    cited,
  );
  // Sizes only: questions and answers can be confidential, so they never reach the logs.
  logger.info({ conversationId: conversation.id, status, sources: sources.length, cited: cited.length, ...usage }, "Answered");

  if (status === "failed") {
    logger.error({ err: failure, conversationId: conversation.id }, "Chat model failed");
    const busy = failure instanceof ChatModelError && failure.reason === "rate_limited";
    send("error", {
      code: busy ? "AI_BUSY" : "AI_PROVIDER_ERROR",
      message: busy ? "The AI is busy. Try again in a minute." : "The AI could not finish this answer.",
      messageId: message.id,
    });
  } else if (status === "complete") {
    send("done", { messageId: message.id, status, citations: cited.map((c) => c.number) });
  }
}

// What the client needs to show "Sources: 1. handbook.pdf > Refunds, page 3" before the
// answer arrives. The text itself is fetched with the conversation.
function toSourceSummary(source: SearchResult, index: number) {
  return {
    number: index + 1,
    chunkId: source.chunkId,
    document: source.document,
    workspace: source.workspace,
    section: source.section,
    page: source.page,
  };
}
