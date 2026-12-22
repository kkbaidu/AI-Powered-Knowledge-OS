import { describe, expect, it } from "vitest";
import { capitalizedTerms, isCode, keywordPhrases, keywordTerms, MAX_TERMS } from "./keywords.js";

describe("keywordTerms", () => {
  it("keeps the words that say what is being looked for", () => {
    expect(keywordTerms("Who owns the pilot, and when is the go / no-go review?")).toEqual(["owns", "pilot", "go", "no-go", "review"]);
    expect(keywordTerms("What is our refund window?")).toEqual(["refund", "window"]);
  });

  it("keeps codes and numbers whole, and each word once", () => {
    expect(keywordTerms("ERR_AUTH_401")).toEqual(["err_auth_401"]);
    expect(keywordTerms("Is v2.1 the same as V2.1?")).toEqual(["v2.1", "same"]);
  });

  it("looks for a name without its possessive", () => {
    expect(keywordTerms("What is Kwabena's extension, or Ama’s?")).toEqual(["kwabena", "extension", "ama"]);
  });

  it("leaves a query with search syntax as it was written", () => {
    expect(keywordTerms('"refund window"')).toBeNull();
    expect(keywordTerms("refunds -vacation")).toBeNull();
    expect(keywordTerms("Can I get a refund or an exchange?")).toEqual(["get", "refund", "exchange"]); // "or" is a word in a question
    expect(keywordTerms("a no-go decision")).not.toBeNull(); // a hyphen inside a word isn't an exclusion
  });

  it("gives nothing to look for when only common words are left, and caps a long query", () => {
    expect(keywordTerms("what is it?")).toBeNull();
    expect(keywordTerms("!!! ???")).toBeNull();
    const long = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    expect(keywordTerms(long)).toHaveLength(MAX_TERMS);
  });
});

describe("keywordPhrases", () => {
  it("pairs neighbouring capitalized words: a full name, or a product's", () => {
    expect(keywordPhrases("I need to call Akosua Ofori about the lease")).toEqual(["akosua ofori"]);
    expect(keywordPhrases("Does Atlas read Google Drive folders?")).toEqual(["google drive"]);
    // A sentence's first word is capitalized too. Harmless: a pair counts only where a passage has it.
    expect(keywordPhrases("Ask Kwame Mensah or Ama Owusu")).toEqual(["ask kwame", "kwame mensah", "ama owusu"]);
  });

  it("leaves ordinary words, breaks and repeats alone", () => {
    expect(keywordPhrases("why share database connections per request")).toEqual([]); // rare too, but not a name
    expect(keywordPhrases("Is it Ama, Owusu or Kofi?")).toEqual([]); // a comma breaks the pair
    expect(keywordPhrases("What is Ama's Office?")).toEqual([]); // "Ama's" ends the name
    expect(keywordPhrases("Who is the Head of Finance?")).toEqual([]); // "of" is a common word between them
    expect(keywordPhrases("Ama Ama")).toEqual([]);
    expect(keywordPhrases('"Akosua Ofori"')).toEqual([]); // search syntax: the query is used as written
  });
});

describe("capitalizedTerms", () => {
  it("is the words the question capitalizes, as names", () => {
    expect([...capitalizedTerms("Which day is Adwoa's vacation, and is Kofi Mensah in?")]).toEqual(["adwoa", "kofi", "mensah"]);
    expect([...capitalizedTerms("Telemetry loads first?")]).toEqual(["telemetry"]); // a sentence's first word too
    expect(capitalizedTerms("can my colleagues read my conversations?").size).toBe(0);
  });
});

describe("isCode", () => {
  it("knows a code from a word or a plain number", () => {
    for (const code of ["err_auth_401", "iam:passrole", "v2.1", "node.js", "inv-2041", "docs/adr/063"]) expect(isCode(code), code).toBe(true);
    for (const word of ["refund", "no-go", "5", "12:30", "e.g", "and/or", "q3"]) expect(isCode(word), word).toBe(false);
  });
});
