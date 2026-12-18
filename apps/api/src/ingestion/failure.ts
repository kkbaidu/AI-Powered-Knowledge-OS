import type { documentFailureReason } from "../db/schema/index.js";

export type FailureReason = (typeof documentFailureReason.enumValues)[number];

// The file itself is the problem, so trying again cannot help.
export class UnprocessableFileError extends Error {
  constructor(readonly reason: FailureReason, options?: ErrorOptions) {
    super(`Cannot process file: ${reason}`, options);
    this.name = "UnprocessableFileError";
  }
}

export const MAX_TEXT_LENGTH = 5_000_000; // characters; about 2,500 pages
