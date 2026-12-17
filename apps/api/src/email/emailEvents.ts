import { DeleteMessageBatchCommand, ReceiveMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import type { Database } from "../db/client.js";
import { logger } from "../logger.js";
import { recordSuppressions, suppressionsFromEvent } from "./suppressions.js";

export interface EventsResult {
  received: number;
  suppressed: number;
}

// Reads what SES reported about sent email (ADR-054): SES → SNS topic → this SQS queue, with
// raw delivery, so each message body is one SES event. Polled by the worker; nothing reaches
// in from outside, so there's no webhook to protect or forge.
//
// A message is deleted only once its addresses are saved. If saving fails it stays, and comes
// back after the queue's visibility timeout. A body that isn't an SES event is deleted with a
// warning: retrying it can't make it readable.
export async function receiveEmailEvents(db: Database, sqs: SQSClient, queueUrl: string): Promise<EventsResult> {
  const result: EventsResult = { received: 0, suppressed: 0 };
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 10 }),
    { abortSignal: AbortSignal.timeout(20_000) },
  );
  if (Messages.length === 0) return result;

  const done: { Id: string; ReceiptHandle: string }[] = [];
  for (const [i, message] of Messages.entries()) {
    if (!message.ReceiptHandle) continue;
    result.received++;
    let event: unknown;
    try {
      event = JSON.parse(message.Body ?? "");
    } catch {
      logger.warn({ messageId: message.MessageId }, "Email event is not JSON; dropped");
      done.push({ Id: String(i), ReceiptHandle: message.ReceiptHandle });
      continue;
    }
    const list = suppressionsFromEvent(event);
    await recordSuppressions(db, list); // throws: the message stays, and comes back
    result.suppressed += list.length;
    for (const s of list) logger.warn({ reason: s.reason, detail: s.detail }, "Email address suppressed");
    done.push({ Id: String(i), ReceiptHandle: message.ReceiptHandle });
  }
  if (done.length > 0) await sqs.send(new DeleteMessageBatchCommand({ QueueUrl: queueUrl, Entries: done }));
  return result;
}
