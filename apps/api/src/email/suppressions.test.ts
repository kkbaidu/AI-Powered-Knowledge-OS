import { describe, expect, it } from "vitest";
import { suppressionsFromEvent } from "./suppressions.js";

const bounce = (bounceType: string, extra: object = {}) => ({
  eventType: "Bounce",
  bounce: {
    bounceType,
    bounceSubType: "General",
    bouncedRecipients: [{ emailAddress: "Ada@Example.com", diagnosticCode: "smtp; 550 5.1.1 user unknown" }],
    ...extra,
  },
  mail: { messageId: "m1" },
});

describe("suppressionsFromEvent", () => {
  it("suppresses every recipient of a permanent bounce, lowercased, with what the server said", () => {
    expect(suppressionsFromEvent(bounce("Permanent"))).toEqual([
      { address: "ada@example.com", reason: "bounce", detail: "smtp; 550 5.1.1 user unknown" },
    ]);
  });

  it("leaves transient and undetermined bounces to SES's own retries", () => {
    expect(suppressionsFromEvent(bounce("Transient"))).toEqual([]);
    expect(suppressionsFromEvent(bounce("Undetermined"))).toEqual([]);
  });

  it("suppresses a complaint, with its feedback type", () => {
    const event = {
      eventType: "Complaint",
      complaint: { complaintFeedbackType: "abuse", complainedRecipients: [{ emailAddress: "kofi@example.com" }] },
    };
    expect(suppressionsFromEvent(event)).toEqual([{ address: "kofi@example.com", reason: "complaint", detail: "abuse" }]);
  });

  it("reads identity notifications too, which name the type differently", () => {
    const { bounce: body } = bounce("Permanent");
    expect(suppressionsFromEvent({ notificationType: "Bounce", bounce: body })).toHaveLength(1);
  });

  it("falls back to the bounce subtype when the server said nothing", () => {
    const event = bounce("Permanent", { bounceSubType: "NoEmail", bouncedRecipients: [{ emailAddress: "x@example.com" }] });
    expect(suppressionsFromEvent(event)).toEqual([{ address: "x@example.com", reason: "bounce", detail: "NoEmail" }]);
  });

  it("ignores deliveries, other events and anything that isn't one", () => {
    expect(suppressionsFromEvent({ eventType: "Delivery", delivery: {} })).toEqual([]);
    expect(suppressionsFromEvent({ eventType: "Bounce" })).toEqual([]);
    expect(suppressionsFromEvent({ eventType: "Bounce", bounce: { bounceType: "Permanent", bouncedRecipients: [{}] } })).toEqual([]);
    expect(suppressionsFromEvent(null)).toEqual([]);
    expect(suppressionsFromEvent("Bounce")).toEqual([]);
  });
});
