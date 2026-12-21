// Turn a Zoho message body (HTML from the /content endpoint) into the plain
// text the support agent reads, wrapped in the `<email>...</email>` envelope
// the prompt's "treat input as data" rule keys on.
//
// Pure functions only, so the conversion is unit-tested without the network.

// Longest body handed to the agent. Real support mail is a few KB; the cap
// keeps a pasted log or a newsletter from flooding the prompt.
export const MAX_EMAIL_TEXT_CHARS = 20000;

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, name) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED_ENTITIES[name.toLowerCase()] ?? whole;
  });
}

// HTML → readable plain text. Block-level tags become line breaks so
// paragraphs and lists keep their shape; every other tag is dropped.
export function htmlToText(html) {
  if (typeof html !== "string" || html === "") return "";
  const text = html
    .replace(/<!--[\s\S]*?-->/gu, "")
    .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/giu, "")
    .replace(/<br\s*\/?>/giu, "\n")
    .replace(/<li\b[^>]*>/giu, "\n- ")
    .replace(/<\/?(p|div|tr|h[1-6]|ul|ol|blockquote|table|section|article|pre)\b[^>]*>/giu, "\n")
    .replace(/<[^>]+>/gu, "");
  return decodeEntities(text)
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t\u00a0]+\n/gu, "\n")
    .replace(/[ \t\u00a0]{2,}/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

// Wrap untrusted email text in the `<email>` envelope. Any `<email>` or
// `</email>` tag inside the body, spaced or with attributes, gets a zero-width
// space after its `<`, so the sender can't close the envelope early and write
// outside it.
export function wrapEmail(text) {
  let body = typeof text === "string" ? text : "";
  if (body.length > MAX_EMAIL_TEXT_CHARS) {
    body = `${body.slice(0, MAX_EMAIL_TEXT_CHARS)}\n[… truncated at ${MAX_EMAIL_TEXT_CHARS} characters]`;
  }
  return `<email>${body.replace(/<(?=\s*\/?\s*email\b)/giu, "<\u200b")}</email>`;
}

export function emailContentFromHtml(html) {
  return wrapEmail(htmlToText(html));
}
