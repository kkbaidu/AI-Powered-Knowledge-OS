import { config } from "./config.js";
import { createAgentWorker } from "./agents/agentWorker.js";
import { sweepAgentRuns } from "./agents/runSweep.js";
import { createGeminiEmbeddings } from "./ai/gemini.js";
import { createGeminiAgent } from "./ai/geminiAgent.js";
import { createGeminiPageReader } from "./ai/geminiPages.js";
import { createGeminiImageReader } from "./ai/geminiImages.js";
import { createGeminiDateReader } from "./ai/geminiDates.js";
import { runDueExtraction } from "./dates/runDateExtraction.js";
import { createDb } from "./db/client.js";
import { claimDueConnection } from "./connectors/driveConnections.js";
import { syncConnection } from "./connectors/driveSync.js";
import { createGoogleDrive } from "./connectors/googleDrive.js";
import { createSecretBox } from "./infra/secretBox.js";
import { createMailer } from "./email/mailer.js";
import { deliverDue } from "./email/outbox.js";
import { receiveEmailEvents } from "./email/emailEvents.js";
import { SQSClient } from "@aws-sdk/client-sqs";
import { createAgentQueue } from "./infra/agentQueue.js";
import { createDocumentQueue } from "./infra/documentQueue.js";
import { createPostgresPool } from "./infra/postgres.js";
import { createCloudWatchSink, publishQueueMetrics } from "./infra/queueMetrics.js";
import { createS3Storage } from "./infra/storage.js";
import { createTaskProtection, protectWhileBusy } from "./infra/taskProtection.js";
import { deleteExpiredSessions } from "./auth/sessions.repository.js";
import { removeDeletedFiles } from "./documents/fileDeletions.js";
import { createDocumentWorker } from "./ingestion/documentWorker.js";
import { deleteReplacedChunks } from "./ingestion/ingestion.repository.js";
import { sweepQueuedRuns, sweepUnfinished } from "./ingestion/sweep.js";
import { logger } from "./logger.js";
import { observeQueue, shutdownTelemetry, withSpan } from "./telemetry/index.js";
import { measuredAgentModel, measuredEmbeddings } from "./telemetry/models.js";

const SWEEP_EVERY_MS = 60_000;
// How soon an email goes out after it is queued, at most. A query on an index of due rows.
const EMAIL_EVERY_MS = 5_000;
// Each round waits up to 10 s for events, so about three requests a minute: well inside
// SQS's free tier.
const EMAIL_EVENTS_EVERY_MS = 15_000;
// How soon Sync now starts, at most. Each tick asks for one due folder by an index.
const DRIVE_EVERY_MS = 10_000;
// How often to look for dates to read (ADR-057): a person is waiting on the page.
const DATES_EVERY_MS = 3_000;

// The second process, next to the API (server.ts). Same code base, scaled on its own.
if (!config.gemini.apiKey) {
  logger.fatal("GEMINI_API_KEY is not set. Add it to .env; get one at https://aistudio.google.com/apikey");
  process.exit(1);
}

const pgPool = createPostgresPool(config.postgres);
const db = createDb(pgPool);
const queue = createDocumentQueue(config.redis);
const agentQueue = createAgentQueue(config.redis);
const storage = createS3Storage(config.storage);
const embedder = measuredEmbeddings(createGeminiEmbeddings({ apiKey: config.gemini.apiKey }));
const pageReader = createGeminiPageReader({ apiKey: config.gemini.apiKey });
const imageReader = createGeminiImageReader({ apiKey: config.gemini.apiKey });
const worker = createDocumentWorker(config.redis, { db, storage, embedder, agentQueue, pageReader, imageReader });
// Runs that triggers start when a document is ready (ADR-020). Same tools as the API's runs.
const agentWorker = createAgentWorker(config.redis, {
  db,
  storage,
  embedder,
  documentQueue: queue,
  agentModel: measuredAgentModel(createGeminiAgent({ apiKey: config.gemini.apiKey })),
});

observeQueue(queue.name, queue.counts);
observeQueue(agentQueue.name, agentQueue.counts);

// On AWS: the backlog the worker is scaled on, and protection from scale-in while a job
// runs, so removing a task never cuts off an agent run (ADR-031).
const stopQueueMetrics = config.queueMetrics
  ? publishQueueMetrics([queue, agentQueue], createCloudWatchSink(config.queueMetrics.region))
  : () => undefined;
protectWhileBusy(createTaskProtection(config.ecsAgentUri), [worker, agentWorker]);

// A span of its own, so its queries appear in traces (they are dropped without a parent).
const sweep = () => withSpan("sweep", {}, runSweep).catch(() => undefined);
async function runSweep() {
  try {
    const count = await sweepUnfinished(db, queue);
    if (count > 0) logger.info({ count }, "Checked unfinished documents");
    const runs = await sweepQueuedRuns(db, agentQueue);
    if (runs > 0) logger.info({ count: runs }, "Queued agent runs again");
    // Runs the API or this worker started, whose process died, and approvals left a day.
    const closed = await sweepAgentRuns(db);
    if (closed.stalled + closed.expired > 0) logger.info(closed, "Closed agent runs nobody will finish");
    // Files of deleted organizations (ADR-049).
    const files = await removeDeletedFiles(db, storage);
    if (files.removed + files.failed > 0) logger.info(files, "Removed deleted files from storage");
    if (files.stuck > 0) logger.error({ stuck: files.stuck }, "Deleted files that storage keeps refusing to remove");
    // Passages of an earlier reading that no answer cites (ADR-064).
    const replaced = await deleteReplacedChunks(db);
    if (replaced > 0) logger.info({ count: replaced }, "Deleted replaced passages");
    // Sessions 30 days past their last use, with their device and IP (ADR-050).
    const sessions = await deleteExpiredSessions(db);
    if (sessions > 0) logger.info({ count: sessions }, "Deleted expired sessions");
  } catch (err) {
    logger.error({ err }, "Sweep failed; will try again");
  }
}
const sweepTimer = setInterval(() => void sweep(), SWEEP_EVERY_MS);

// Email (ADR-036): sends what the outbox has due. One round at a time: a slow mail server
// delays the next round rather than starting a second one beside it.
const mailer = createMailer(config.email);
let delivering: Promise<void> | null = null;
const deliverEmail = () => {
  delivering ??= withSpan("email.deliver", {}, async () => {
    try {
      const result = await deliverDue(db, mailer);
      if (result.sent + result.retrying + result.failed + result.suppressed > 0) logger.info(result, "Email delivery");
      if (result.failed > 0) logger.error({ failed: result.failed }, "Emails given up on after every retry");
    } catch (err) {
      logger.error({ err }, "Email delivery failed; will try again");
    }
  }).finally(() => {
    delivering = null;
  });
};
const emailTimer = setInterval(deliverEmail, EMAIL_EVERY_MS);

// Bounces and complaints from SES (ADR-054), when the queue is configured (on AWS). Each
// round long-polls for up to 10 seconds; one round at a time.
const emailEvents = config.email.events;
const sqs = emailEvents ? new SQSClient({ region: emailEvents.region }) : null;
let receiving: Promise<void> | null = null;
const receiveEvents = () => {
  if (!emailEvents || !sqs) return;
  receiving ??= withSpan("email.events", {}, async () => {
    try {
      const result = await receiveEmailEvents(db, sqs, emailEvents.queueUrl);
      if (result.received > 0) logger.info(result, "Email events");
    } catch (err) {
      logger.error({ err }, "Reading email events failed; will try again");
    }
  }).finally(() => {
    receiving = null;
  });
};
const eventsTimer = setInterval(receiveEvents, EMAIL_EVENTS_EVERY_MS);

// Google Drive folders (ADR-043): every few seconds, take one folder that is due (its
// schedule came round, or someone pressed Sync now) and bring the workspace in step. One
// at a time per worker; other workers take other folders.
const drive = config.drive
  ? { google: createGoogleDrive(config.drive), secrets: createSecretBox(config.drive.secretKey) }
  : null;
let syncing: Promise<void> | null = null;
const syncDrive = () => {
  if (!drive) return;
  syncing ??= withSpan("drive.sync", {}, async () => {
    try {
      const connection = await claimDueConnection(db);
      if (connection) await syncConnection({ db, storage, documentQueue: queue, drive: drive.google, secrets: drive.secrets }, connection);
    } catch (err) {
      logger.error({ err }, "Drive sync failed; will try again");
    }
  }).finally(() => {
    syncing = null;
  });
};
const driveTimer = setInterval(syncDrive, DRIVE_EVERY_MS);

// Dates read from documents (ADR-057): one reading at a time per worker, back to back while
// there are more; other workers take other readings.
const dateReader = createGeminiDateReader({ apiKey: config.gemini.apiKey });
let readingDates: Promise<void> | null = null;
const readDates = () => {
  readingDates ??= withSpan("dates.read", {}, async () => {
    try {
      while (!stopping && (await runDueExtraction({ db, reader: dateReader })));
    } catch (err) {
      logger.error({ err }, "Reading dates failed; will try again");
    }
  }).finally(() => {
    readingDates = null;
  });
};
const datesTimer = setInterval(readDates, DATES_EVERY_MS);
void sweep();
logger.info("Atlas worker started");

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  logger.info(`Received ${signal}, finishing current documents...`);
  clearInterval(sweepTimer);
  clearInterval(emailTimer);
  clearInterval(eventsTimer);
  clearInterval(driveTimer);
  clearInterval(datesTimer);
  stopping = true;
  await delivering;
  await receiving;
  await readingDates; // a reading cut off here is taken up again after its lease
  await syncing; // a sync stops between files at worst; the next one carries on // an email being handed to the mail server is finished, not cut off
  stopQueueMetrics();
  // Anything cut off here is picked up again by another worker.
  setTimeout(() => process.exit(1), 25_000).unref();
  // Both take no new jobs and wait for running ones; a run in progress is stopped and saved.
  await Promise.all([worker.close(), agentWorker.close()]);
  await Promise.all([queue.close(), agentQueue.close()]);
  await pgPool.end();
  await shutdownTelemetry();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
