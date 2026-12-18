// How well this version of Atlas reads each type of file. Raise a type's number when its
// passages come out better than before: documents read by an older version are then offered
// to be read again (ADR-064). Only that type's, because reading again costs embeddings, and
// for a scanned PDF a call to the model per batch of pages.
const READER_VERSIONS: Record<string, number> = {
  // 2: tables read row by row (ADR-063)
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": 2,
  "text/markdown": 2,
  // 2: the same for tables in PDFs (ADR-065)
  "application/pdf": 2,
};
const FIRST = 1;

export const readerVersion = (mimeType: string): number => READER_VERSIONS[mimeType] ?? FIRST;

// For queries: the types that have changed, and their current version.
export const improvedTypes = Object.entries(READER_VERSIONS);

// Its passages were made by an older, less able version of the reading code.
export const isOutdated = (d: { status: string; mimeType: string; readerVersion: number }) =>
  d.status === "ready" && d.readerVersion < readerVersion(d.mimeType);
