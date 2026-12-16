"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { REASON_LABEL, reasonsFor, type Feedback, type Reason } from "@/lib/feedback";
import type { Grounding } from "@/lib/grounding";
import { ThumbDownIcon, ThumbUpIcon } from "./Icons";

// What the page sends: a rating, or null to take it back.
export type FeedbackChange = { rating: "up" } | { rating: "down"; reason?: Reason; comment?: string } | null;

// A thumbs up or down under an answer. One click is enough: a thumbs down is saved at
// once, then asks why, and saying why is optional. Pressing a pressed thumb takes it back.
export function Rating({
  feedback,
  verdict,
  onChange,
}: {
  feedback: Feedback | null;
  verdict: Grounding["verdict"] | undefined;
  onChange: (change: FeedbackChange) => Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rating = feedback?.rating ?? null;

  async function rate(next: "up" | "down") {
    setBusy(true);
    const ok = await onChange(rating === next ? null : { rating: next });
    setBusy(false);
    setOpen(ok && rating !== next && next === "down");
  }

  return (
    <>
      <button
        type="button"
        className="icon-btn rate"
        onClick={() => void rate("up")}
        disabled={busy}
        aria-pressed={rating === "up"}
        aria-label="Good answer"
        title={rating === "up" ? "Marked as a good answer" : "Good answer"}
      >
        <ThumbUpIcon filled={rating === "up"} />
      </button>
      <button
        type="button"
        className="icon-btn rate"
        onClick={() => void rate("down")}
        disabled={busy}
        aria-pressed={rating === "down"}
        aria-label="Flag this answer"
        title={rating === "down" ? "Flagged for your admins. Press again to take it back" : "Flag this answer"}
      >
        <ThumbDownIcon filled={rating === "down"} />
      </button>
      {rating === "down" && !open && (
        <button type="button" className="text-link quiet flagged" onClick={() => setOpen(true)}>
          Flagged · {feedback?.reason ? REASON_LABEL[feedback.reason] : "Add a reason"}
        </button>
      )}
      {rating === "down" && open && (
        <FlagForm
          feedback={feedback}
          verdict={verdict}
          onSend={async (reason, comment) => {
            const ok = await onChange({ rating: "down", ...(reason ? { reason } : {}), ...(comment ? { comment } : {}) });
            if (ok) setOpen(false);
            return ok;
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

function FlagForm({
  feedback,
  verdict,
  onSend,
  onClose,
}: {
  feedback: Feedback | null;
  verdict: Grounding["verdict"] | undefined;
  onSend: (reason: Reason | null, comment: string) => Promise<boolean>;
  onClose: () => void;
}) {
  const reasons = reasonsFor(verdict);
  const prompt = verdict === "not_found" ? "Which document has it?" : "What should it have said?";
  const [reason, setReason] = useState<Reason | null>(feedback?.reason && reasons.includes(feedback.reason) ? feedback.reason : null);
  const [comment, setComment] = useState(feedback?.comment ?? "");
  const [sending, setSending] = useState(false);
  const first = useRef<HTMLInputElement | null>(null);

  // Opened by a click on the thumb: take the keyboard there too, so it can be answered.
  useEffect(() => first.current?.focus({ preventScroll: true }), []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSending(true);
    await onSend(reason, comment.trim());
    setSending(false);
  }

  return (
    <form className="flag-form" aria-label="Why this answer is flagged" onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <fieldset>
        <legend>What was wrong with it?</legend>
        <div className="flag-reasons">
          {reasons.map((r, i) => (
            <label key={r} className="flag-reason">
              <input
                ref={i === 0 ? first : undefined}
                type="radio"
                name="reason"
                value={r}
                checked={reason === r}
                onChange={() => setReason(r)}
              />
              <span>{REASON_LABEL[r]}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <textarea
        className="field area"
        aria-label={`${prompt} Optional`}
        placeholder={`${prompt} (optional)`}
        maxLength={1000}
        value={comment}
        onChange={(e) => setComment(e.target.value)}
      />
      <p className="flag-who">Your admins see this question and answer, but not who flagged it.</p>
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={sending} aria-busy={sending}>
          {sending ? "Sending…" : "Send"}
        </button>
        <button type="button" className="btn btn-quiet" onClick={onClose}>
          Not now
        </button>
      </div>
    </form>
  );
}
