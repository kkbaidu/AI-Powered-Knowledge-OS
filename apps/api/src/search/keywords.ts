// What keyword search looks for (ADR-056). Postgres's websearch_to_tsquery requires every
// word, and with the 'simple' configuration that includes "who", "the" and "is": a question
// typed as a sentence matched almost nothing, which is what people got whenever embedding the
// question failed. So a plain question becomes its meaningful words, any of which may match,
// and the passages with the most of them rank first. A query that uses search syntax
// ("a phrase", -excluded) means it, and keeps the strict reading.

// Common English words that say nothing about what is being looked for. Short on purpose:
// a word left in only adds a weak match; a word taken out can never be found.
const STOP_WORDS = new Set(
  (
    "a an and are as at be been but by can could did do does for from had has have how i if in into is it its me my " +
    "no not of on or our should so than that the their them then there these they this those to us was we were what " +
    "when where which while who whom whose why will with would you your about any some all tell show find give"
  ).split(" "),
);

export const MAX_TERMS = 16;

// Whether a word is a code ("ERR_AUTH_401", "iam:PassRole", "v2.1"), which means one exact
// thing wherever it stands in a question. Numbers alone are not: "5" is in half the passages.
// Nor are "e.g" and "and/or": a dot or a slash needs a digit or a longer word around it.
export const isCode = (term: string) =>
  /\p{L}/u.test(term) &&
  (/[\p{L}\p{N}][_:@#][\p{L}\p{N}]/u.test(term) || /\p{L}{2,}-?\d{2,}/u.test(term) || /\d\.\d|\/.*\/|^(?=.{5})[^/]*[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(term));

// null: use the query as written (it has quotes or an excluded -word). "or" needs no special
// case: any word may match anyway.
export function keywordTerms(query: string): string[] | null {
  if (/["“”]|(^|\s)-\S/.test(query)) return null;
  const terms = new Set(meaningfulWords(query).flatMap((w) => (w ? [w.word] : [])));
  return terms.size > 0 ? [...terms].slice(0, MAX_TERMS) : null;
}

// The words the question writes with a capital letter, such as "Kwabena": names, as far as
// letters can tell. A sentence's first word is among them.
export function capitalizedTerms(query: string): Set<string> {
  return new Set(meaningfulWords(query).flatMap((w) => (w?.capital ? [w.word] : [])));
}

export const MAX_PHRASES = 8;

// Two capitalized words side by side in the question: a full name, such as "Akosua Ofori", or
// a product's ("Google Drive"). In a staff list each name may be in several passages, but
// together they are usually in one (ADR-068). Only names: an ordinary pair ("database
// connections") is often rare as well, and counting it pushed the passage nearest in meaning
// down. A comma or a common word between them breaks the pair.
export function keywordPhrases(query: string): string[] {
  if (keywordTerms(query) === null) return [];
  const words = meaningfulWords(query);
  const phrases = new Set<string>();
  for (let i = 1; i < words.length; i++) {
    const [a, b] = [words[i - 1], words[i]];
    if (a?.capital && b?.capital && a.word !== b.word) phrases.add(`${a.word} ${b.word}`);
  }
  return [...phrases].slice(0, MAX_PHRASES);
}

// The question's words in order, with null for a common word or a break such as a comma.
function meaningfulWords(query: string): ({ word: string; capital: boolean } | null)[] {
  const words: ({ word: string; capital: boolean } | null)[] = [];
  for (const typed of query.split(/\s+/)) {
    const raw = typed.toLowerCase();
    // Punctuation around a word is dropped; inside it ("no-go", "ERR_AUTH_401", "v2.1") it stays,
    // and Postgres splits it the same way it split the document's text.
    const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/, ""); // "Ama's" is about Ama
    words.push(word && !STOP_WORDS.has(word) ? { word, capital: /^[^\p{L}\p{N}]*\p{Lu}/u.test(typed) } : null);
    if (/[,;:.?!)]$|['’]s\W*$/.test(raw)) words.push(null); // "Ama's office" is not a name
  }
  return words;
}
