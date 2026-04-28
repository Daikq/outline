import escapeRegExp from "lodash/escapeRegExp";
import { regexIndexOf, regexLastIndexOf } from "@shared/utils/string";
import type Document from "@server/models/Document";
import { DocumentHelper } from "@server/models/helpers/DocumentHelper";

/**
 * Cached regex pattern for quoted queries.
 */
const QUOTED_QUERY_REGEX = /"([^"]*)"/g;

/**
 * Cached regex pattern for break characters.
 */
const BREAK_CHARS_REGEX = new RegExp(`[ .,"'\n。！？!?…]`, "g");

/**
 * Based on: https://github.com/postgres/postgres/blob/fc0d0ce978752493868496be6558fa17b7c4c3cf/src/backend/snowball/stopwords/english.stop
 */
const STOP_WORDS = new Set([
  "i",
  "me",
  "my",
  "myself",
  "we",
  "our",
  "ours",
  "ourselves",
  "you",
  "your",
  "yours",
  "yourself",
  "yourselves",
  "he",
  "him",
  "his",
  "himself",
  "she",
  "her",
  "hers",
  "herself",
  "it",
  "its",
  "itself",
  "they",
  "them",
  "their",
  "theirs",
  "themselves",
  "what",
  "which",
  "who",
  "whom",
  "this",
  "that",
  "these",
  "those",
  "am",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "have",
  "has",
  "had",
  "having",
  "do",
  "does",
  "did",
  "doing",
  "a",
  "an",
  "the",
  "and",
  "but",
  "if",
  "or",
  "because",
  "as",
  "until",
  "of",
  "at",
  "by",
  "for",
  "with",
  "about",
  "against",
  "into",
  "through",
  "during",
  "before",
  "after",
  "above",
  "below",
  "from",
  "down",
  "off",
  "over",
  "under",
  "again",
  "then",
  "once",
  "here",
  "there",
  "when",
  "where",
  "why",
  "any",
  "both",
  "each",
  "few",
  "other",
  "some",
  "such",
  "nor",
  "only",
  "same",
  "so",
  "than",
  "too",
  "very",
  "s",
  "t",
  "don",
  "should",
]);

function removeStopWords(query: string): string {
  return query
    .split(" ")
    .filter((word) => !STOP_WORDS.has(word))
    .join(" ");
}

/**
 * Build the contextual snippet string used by search UIs.
 *
 * This mirrors the Postgres search provider behavior so different search backends
 * can present consistent snippets to the client.
 *
 * @param document - the document to extract plaintext from, if loaded.
 * @param query - the raw user query string.
 * @returns a snippet string containing `<b>` highlights, or undefined when no query or document is provided.
 */
export function buildSearchResultContext(
  document: Document | null | undefined,
  query?: string
): string | undefined {
  if (!query || !document) {
    return undefined;
  }

  // Reset regex lastIndex to avoid state issues with global regex
  QUOTED_QUERY_REGEX.lastIndex = 0;
  const quotedQueries = Array.from(query.matchAll(QUOTED_QUERY_REGEX));
  const text = DocumentHelper.toPlainText(document);

  // Regex to highlight quoted queries as ts_headline will not do this by default due to stemming.
  const fullMatchRegex = new RegExp(escapeRegExp(query), "i");
  const wordBoundaryPatterns = removeStopWords(query)
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => `\\b${escapeRegExp(word)}\\b`);
  const secondaryPatterns = quotedQueries.length
    ? quotedQueries
        .map((match) => escapeRegExp(match[1]))
        .filter((pattern) => pattern.length > 0)
    : wordBoundaryPatterns;
  const highlightSources = [fullMatchRegex.source, ...secondaryPatterns].filter(
    (source) => source.length > 0
  );
  const highlightRegex = new RegExp(highlightSources.join("|"), "gi");

  // Reset regex lastIndex to avoid state issues with global regex
  BREAK_CHARS_REGEX.lastIndex = 0;
  const breakCharsRegex = BREAK_CHARS_REGEX;

  // chop text around the first match, prefer the first full match if possible.
  const fullMatchIndex = text.search(fullMatchRegex);
  const offsetStartIndex =
    (fullMatchIndex >= 0 ? fullMatchIndex : text.search(highlightRegex)) - 65;
  const startIndex = Math.max(
    0,
    offsetStartIndex <= 0
      ? 0
      : regexIndexOf(text, breakCharsRegex, offsetStartIndex)
  );
  const context = text.replace(highlightRegex, "<b>$&</b>");
  const endIndex = regexLastIndexOf(
    context,
    breakCharsRegex,
    startIndex + 250
  );

  return context.slice(startIndex, endIndex);
}
