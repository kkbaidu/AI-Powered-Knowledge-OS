import { describe, expect, it } from "vitest";
import { RESPONSE_SCHEMA } from "./geminiDates.js";

// Gemini answers 400 to a response schema with an empty enum value: nothing is read at all.
describe("the date reader's response schema", () => {
  it("has no empty enum values", () => {
    const enums: string[][] = [];
    const walk = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const { enum: values, ...rest } = node as { enum?: string[] };
      if (values) enums.push(values);
      Object.values(rest).forEach(walk);
    };
    walk(RESPONSE_SCHEMA);
    expect(enums.length).toBeGreaterThan(0);
    for (const values of enums) expect(values.every((v) => v.length > 0)).toBe(true);
  });
});
