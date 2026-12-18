import { describe, expect, it } from "vitest";
import { currentPassages } from "./sources.js";

describe("currentPassages", () => {
  const passages = ["Holidays are 25 days a year.", "Topic | Limit\nPasswords | 5 tries\nGuests | 2 a day", "Ask the people team.", "Parking is free."].map((content) => ({ content }));

  it("finds all the places cited text went, however it was cut and punctuated", () => {
    const now = currentPassages({ content: "Topic\n\nLimit\n\nPasswords\n\n5 tries\n\nGuests\n\n2 a day\n\nAsk the people team." }, passages);
    expect(now).toEqual({ closest: passages[1], all: [passages[1], passages[2]] });
  });

  it("finds the larger passage that cited text is now part of", () => {
    expect(currentPassages({ content: "Passwords | 5 tries" }, passages)?.all).toEqual([passages[1]]);
  });

  it("finds nothing rather than something unlike it", () => {
    expect(currentPassages({ content: "The office opens at nine." }, passages)).toBeNull();
    expect(currentPassages({ content: "" }, passages)).toBeNull();
  });
});
