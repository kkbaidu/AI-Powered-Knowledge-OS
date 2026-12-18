import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { TermNeededError, toIcs } from "../../dates/calendar.js";
import { findExtraction, listEvents, setEventStatuses, setTerm, updateEvent, type DateExtraction } from "../../dates/dates.repository.js";
import { datesOf, requestDates, toPublicEvent, toPublicExtraction } from "../../dates/dates.service.js";
import { findDocument, type Document } from "../../documents/documents.repository.js";
import { documentNotFound } from "../../documents/documents.service.js";
import type { Database } from "../../db/client.js";
import type { RateLimiter } from "../../infra/rateLimiter.js";
import { AppError, BusinessRuleError, NotFoundError } from "../../types/errors.js";
import { sendToGoogle, type CalendarDeps } from "../../dates/googleSync.js";
import { rateLimit, type RateLimitRuleSpec } from "../middleware/rateLimit.js";
import { getAuth } from "../middleware/requireAuth.js";
import { requirePermission } from "../middleware/requireMembership.js";
import { getWorkspace } from "../middleware/requireWorkspace.js";
import { validate, type Validated } from "../middleware/validate.js";

function termNeeded(err: unknown): unknown {
  if (!(err instanceof TermNeededError)) return err;
  return new BusinessRuleError(
    err.missing === "start" ? "Set when the term starts: weekly events begin then." : "Set when the term ends: weekly events repeat until then.",
    "TERM_NEEDED",
  );
}

// Sending to Google: each send is many calls on the person's Google account.
export const GOOGLE_RATE_LIMIT: RateLimitRuleSpec = { name: "dates-google", limit: 20, windowSeconds: 600, key: (_req, res) => getAuth(res).userId };

// Each reading is a Gemini call over the whole document.
export const DATES_RATE_LIMIT: RateLimitRuleSpec = { name: "dates-read", limit: 10, windowSeconds: 600, key: (_req, res) => getAuth(res).userId };

const isoDate = z.iso.date();
const clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM, 24-hour");

const requestBody = z.object({ timeZone: z.string().min(1).max(64) });
const termBody = z
  .object({ termStart: isoDate.nullable(), termEnd: isoDate.nullable() })
  .refine((t) => !t.termStart || !t.termEnd || t.termEnd >= t.termStart, { message: "The term must end after it starts", path: ["termEnd"] });
const eventBody = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    date: isoDate.nullable().optional(),
    startTime: clock.nullable().optional(),
    endTime: clock.nullable().optional(),
    location: z.string().trim().max(200).nullable().optional(),
  })
  .strict();
const statusBody = z.object({ ids: z.array(z.uuid()).min(1).max(500), status: z.enum(["proposed", "approved", "dismissed"]) });

// Mounted at .../documents/:documentId/dates, behind document.read. Everything here is the
// signed-in person's own reading: nobody else's is reachable (ADR-057).
export function datesRouter({ db, rateLimiter, calendar }: { db: Database; rateLimiter?: RateLimiter; calendar?: CalendarDeps }): Router {
  const router = Router({ mergeParams: true });

  async function loadDocument(req: Request, res: Response): Promise<Document> {
    const id = z.uuid().safeParse(req.params.documentId);
    const document = id.success ? await findDocument(db, getWorkspace(res).id, id.data) : null;
    if (!document) throw documentNotFound();
    return document;
  }
  async function loadExtraction(req: Request, res: Response): Promise<{ document: Document; extraction: DateExtraction }> {
    const document = await loadDocument(req, res);
    const extraction = await findExtraction(db, document.id, getAuth(res).userId);
    if (!extraction) throw new NotFoundError("Dates have not been read from this document", "DATES_NOT_FOUND");
    return { document, extraction };
  }

  router.get("/", async (req, res) => {
    const document = await loadDocument(req, res);
    res.status(200).json({ success: true, data: await datesOf(db, document.id, getAuth(res).userId) });
  });

  // Starts a reading, or a new one, which replaces the events when it finishes.
  router.post(
    "/",
    requirePermission("ai.chat"),
    ...(rateLimiter ? [rateLimit(rateLimiter, [DATES_RATE_LIMIT])] : []),
    validate({ body: requestBody }),
    async (req, res) => {
      const { body } = res.locals.validated as Validated<{ body: typeof requestBody }>;
      const document = await loadDocument(req, res);
      const extraction = await requestDates(db, document, getAuth(res).userId, body.timeZone);
      req.log.info({ documentId: document.id, extractionId: extraction.id }, "Dates requested");
      res.status(202).json({ success: true, data: { extraction: toPublicExtraction(extraction), events: [] } });
    },
  );

  router.put("/term", validate({ body: termBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof termBody }>;
    const { extraction } = await loadExtraction(req, res);
    res.status(200).json({ success: true, data: { extraction: toPublicExtraction(await setTerm(db, extraction.id, body)) } });
  });

  router.patch("/events/:eventId", validate({ body: eventBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof eventBody }>;
    const { extraction } = await loadExtraction(req, res);
    const eventId = z.uuid().safeParse(req.params.eventId);
    const current = eventId.success ? (await listEvents(db, extraction.id)).find((e) => e.id === eventId.data) : undefined;
    if (!current) throw new NotFoundError("Event not found", "EVENT_NOT_FOUND");

    // The result must still make sense as a whole: checked here, with a message, rather than
    // left to the table's constraints.
    const next = { ...current, ...body };
    const date = next.date;
    if (!date && !next.weekday) throw new BusinessRuleError("An event needs a date.", "EVENT_NEEDS_DATE");
    const start = next.startTime?.slice(0, 5) ?? null;
    const end = next.endTime?.slice(0, 5) ?? null;
    if (end && (!start || end <= start)) throw new BusinessRuleError("The end time must be after the start time.", "EVENT_TIMES");
    const endDate = date && next.endDate && next.endDate >= date ? next.endDate : null;

    const updated = await updateEvent(db, extraction.id, current.id, { ...body, endDate, ...(body.location === "" ? { location: null } : {}) });
    res.status(200).json({ success: true, data: { event: toPublicEvent(updated!) } });
  });

  router.post("/events/status", validate({ body: statusBody }), async (req, res) => {
    const { body } = res.locals.validated as Validated<{ body: typeof statusBody }>;
    const { extraction } = await loadExtraction(req, res);
    const changed = await setEventStatuses(db, extraction.id, body.ids, body.status);
    res.status(200).json({ success: true, data: { changed } });
  });

  // The approved events, as a calendar file to import anywhere.
  router.get("/calendar.ics", async (req, res) => {
    const { document, extraction } = await loadExtraction(req, res);
    const approved = (await listEvents(db, extraction.id)).filter((e) => e.status === "approved");
    if (approved.length === 0) throw new BusinessRuleError("Approve at least one event first.", "NOTHING_APPROVED");
    let ics: string;
    try {
      ics = toIcs(extraction, approved, document.name);
    } catch (err) {
      throw termNeeded(err);
    }
    const base = document.name.replace(/\.[^.]+$/, "") || "dates";
    res.attachment(`${base} - dates.ics`);
    res.set({ "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "private, no-store" });
    res.status(200).send(ics);
  });

  // Makes the document's Google calendar match the approved events (ADR-058). Rate-limited
  // like reading: each send is up to a few hundred calls to Google on the person's account.
  router.post("/google", ...(rateLimiter ? [rateLimit(rateLimiter, [GOOGLE_RATE_LIMIT])] : []), async (req, res) => {
    if (!calendar) throw new AppError({ code: "CONNECTOR_UNAVAILABLE", message: "Google Calendar is not set up on this server", statusCode: 503 });
    const { document, extraction } = await loadExtraction(req, res);
    if (extraction.status !== "ready") throw new BusinessRuleError("These dates are still being read", "DATES_NOT_READY");
    let result: Awaited<ReturnType<typeof sendToGoogle>>;
    try {
      result = await sendToGoogle({ db, calendar }, extraction, await listEvents(db, extraction.id), document.name);
    } catch (err) {
      throw termNeeded(err);
    }
    req.log.info({ extractionId: extraction.id, sent: result.sent, removed: result.removed }, "Dates sent to Google Calendar");
    const fresh = (await findExtraction(db, document.id, getAuth(res).userId))!;
    res.status(200).json({ success: true, data: { extraction: toPublicExtraction(fresh), sent: result.sent, removed: result.removed } });
  });

  return router;
}
