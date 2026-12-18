import { describe, expect, it } from "vitest";
import { hideQueryValues } from "./hideQueryValues.js";

describe("hideQueryValues", () => {
  it.each([
    ["/api/v1/thing", "/api/v1/thing"],
    ["/callback?state=s1&code=4%2F0Ab&scope=email%20openid", "/callback?state=[REDACTED]&code=[REDACTED]&scope=[REDACTED]"],
    ["/x?a=b=c?d=e", "/x?a=[REDACTED]"],
    ["/x?flag&empty=", "/x?flag&empty=[REDACTED]"],
    ["/x?a=line\nbreak", "/x?a=[REDACTED]"],
    ["/x?", "/x?"],
    ["", ""],
  ])("records %j as %j", (url, recorded) => {
    expect(hideQueryValues(url)).toBe(recorded);
  });
});
