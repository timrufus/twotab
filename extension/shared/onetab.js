// Parser for the text OneTab produces with "Export URLs". Pure: used by the archive page for the
// preview and again by the worker for the confirmed import, so both see the same result.

export const SkipReason = Object.freeze({
  UNSUPPORTED_SCHEME: "UNSUPPORTED_SCHEME",
  INVALID_URL: "INVALID_URL",
});

export const SKIP_REASON_TEXT = Object.freeze({
  [SkipReason.UNSUPPORTED_SCHEME]: "only http:// and https:// URLs are supported",
  [SkipReason.INVALID_URL]: "the line is not a complete page URL",
});

const SEPARATOR = " | ";
const ABSOLUTE_HTTP = /^https?:\/\//i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

// Accepts only an absolute http(s) URL with a hostname, exactly as written: nothing is guessed or fixed.
function checkUrl(value) {
  if (!ABSOLUTE_HTTP.test(value)) {
    return SCHEME.test(value) && !/^https?:/i.test(value) ? SkipReason.UNSUPPORTED_SCHEME : SkipReason.INVALID_URL;
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return SkipReason.INVALID_URL;
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return SkipReason.INVALID_URL;
  } catch {
    return SkipReason.INVALID_URL;
  }
  return null;
}

// "URL | title" splits at the first separator only; a bare URL or an empty title uses the URL as title.
function splitLine(line) {
  const at = line.indexOf(SEPARATOR);
  if (at >= 0) return { url: line.slice(0, at).trim(), title: line.slice(at + SEPARATOR.length) };
  const trimmed = line.trim();
  // An empty title whose trailing space was stripped by an editor: "URL |".
  if (trimmed.endsWith(" |")) return { url: trimmed.slice(0, -2).trim(), title: "" };
  return { url: trimmed, title: "" };
}

/**
 * Returns { collections, linkCount, skipped }. `collections` is an array of link arrays
 * ({ url, title, pinned: false }) in the order of the text. Blank lines separate collections;
 * a collection without valid links is dropped. `skipped` lists { line, text, reason } with
 * 1-based line numbers.
 */
export function parseOneTab(text) {
  const source = typeof text === "string" ? text.replace(/^﻿/, "") : "";
  const lines = source.split(/\r?\n/);
  const collections = [];
  const skipped = [];
  let current = [];
  let linkCount = 0;

  const close = () => {
    if (current.length) collections.push(current);
    current = [];
  };

  lines.forEach((line, index) => {
    if (!line.trim()) {
      close();
      return;
    }
    const { url, title } = splitLine(line);
    const reason = checkUrl(url);
    if (reason) {
      skipped.push({ line: index + 1, text: line, reason });
      return;
    }
    current.push({ url, title: title.trim() ? title : url, pinned: false });
    linkCount++;
  });
  close();

  return { collections, linkCount, skipped };
}
