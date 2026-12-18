import type { ChatModel } from "../ai/chat.js";
import { ChatModelError } from "../ai/geminiChat.js";
import { logger } from "../logger.js";
import { search, type SearchDeps, type SearchResult } from "../search/search.service.js";
import { findVisibleWorkspace, listWorkspaces, type WorkspaceViewer } from "../workspaces/workspaces.repository.js";
import { checkSentences, isRefusal, overall, sentencesOf, type Grounding } from "./grounding.js";
import {
  insertMessage,
  recentHistory,
  saveAnswer,
  setTitleIfNew,
  type Conversation,
} from "./chat.repository.js";
import { calculate } from "../tables/calculate.js";
import { buildChatRequest, citedNumbers, MAX_SOURCES, NO_SOURCES_ANSWER } from "./prompt.js";

export interface ChatDeps extends SearchDeps {
  chatModel: ChatModel;
}

// Where the answer goes as it is written: server-sent events in production, a list in tests.
export type Send = (event: "sources" | "token" | "checking" | "done" | "error", data: unknown) => void;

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
  const [{ results }, searched] = await Promise.all([
    search(deps, scope, { query: question, limit: MAX_SOURCES }),
    searchedWorkspaces(deps, viewer, conversation.workspaceId),
  ]);
  // First, so it is the first thing the model reads about the table.
  const worked = await calculate(deps, scope, question, results, history, signal);
  const sources = worked.source ? [worked.source, ...results] : results;
  send("sources", sources.map(toSourceSummary));

  if (sources.length === 0) {
    const grounding: Grounding = { verdict: "not_found", sentences: [], searched };
    send("token", { text: NO_SOURCES_ANSWER });
    const message = await saveAnswer(db, { conversationId: conversation.id, role: "assistant", content: NO_SOURCES_ANSWER, grounding }, []);
    send("done", { messageId: message.id, status: "complete", citations: [], grounding });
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
  const cited = citedNumbers(answer, sources.length).map((number) => {
    const { chunkId, calculation } = sources[number - 1]!;
    return { number, chunkId, ...(calculation ? { calculation } : {}) };
  });
  let grounding: Grounding | undefined;
  if (status === "complete") {
    const checked = await ground(chatModel, question, answer, sources, searched, send, signal);
    grounding = checked.grounding;
    if (usage && checked.usage) {
      // The check is part of what the answer cost.
      usage = { inputTokens: usage.inputTokens + checked.usage.inputTokens, outputTokens: usage.outputTokens + checked.usage.outputTokens };
    }
  }
  if (usage && worked.usage) {
    usage = { inputTokens: usage.inputTokens + worked.usage.inputTokens, outputTokens: usage.outputTokens + worked.usage.outputTokens };
  }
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
      ...(grounding ? { grounding } : {}),
    },
    cited,
  );
  // Sizes only: questions and answers can be confidential, so they never reach the logs.
  logger.info(
    { conversationId: conversation.id, status, sources: sources.length, cited: cited.length, grounding: grounding?.verdict, ...usage },
    "Answered",
  );

  if (status === "failed") {
    logger.error({ err: failure, conversationId: conversation.id }, "Chat model failed");
    const busy = failure instanceof ChatModelError && failure.reason === "rate_limited";
    send("error", {
      code: busy ? "AI_BUSY" : "AI_PROVIDER_ERROR",
      message: busy ? "The AI is busy. Try again in a minute." : "The AI could not finish this answer.",
      messageId: message.id,
    });
  } else if (status === "complete") {
    send("done", { messageId: message.id, status, citations: cited.map((c) => c.number), grounding });
  }
}

// Checks each sentence of a finished answer against the passages it cites (ADR-041). A
// refusal, or an answer citing nothing, needs no model call: nothing in it can be supported.
async function ground(
  chatModel: ChatModel,
  question: string,
  answer: string,
  sources: SearchResult[],
  searched: Grounding["searched"],
  send: Send,
  signal: AbortSignal,
): Promise<{ grounding: Grounding; usage?: { inputTokens: number; outputTokens: number } }> {
  const sentences = sentencesOf(answer);
  const place = (verdict: Grounding["sentences"][number]["verdict"]) => sentences.map((s) => ({ start: s.start, end: s.end, verdict }));
  if (sentences.every((s) => s.cites.length === 0)) {
    return { grounding: { verdict: "not_found", sentences: place(isRefusal(answer) ? "no_claim" : "unsupported"), searched } };
  }
  send("checking", {});
  try {
    const { verdicts, usage } = await checkSentences(chatModel, question, sentences, sources, signal);
    return {
      grounding: { verdict: overall(verdicts), sentences: sentences.map((s, i) => ({ start: s.start, end: s.end, verdict: verdicts[i]! })), searched },
      ...(usage ? { usage } : {}),
    };
  } catch (err) {
    // The answer is already on screen: show it, saying it wasn't checked, rather than lose it.
    logger.warn({ err }, "Grounding check failed");
    return { grounding: { verdict: "unchecked", sentences: place(null), searched } };
  }
}

// Where the question was looked for, so "not found" can say where it looked: the
// conversation's workspace, or every workspace the person can see.
async function searchedWorkspaces(deps: ChatDeps, viewer: WorkspaceViewer, workspaceId: string | null) {
  const found = workspaceId ? [await findVisibleWorkspace(deps.db, viewer, workspaceId)] : await listWorkspaces(deps.db, viewer);
  return found.filter((w) => w !== null && w !== undefined).map((w) => ({ id: w.id, name: w.name }));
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
