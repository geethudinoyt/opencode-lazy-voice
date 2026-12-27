// Turns markdown-ish agent output into clean, listenable plain text for TTS.
// No dependencies. Designed for spoken-word clarity: code, URLs, markup and
// decorations are removed; structure becomes pauses and punctuation.

const ENTITIES = {
  "&amp;": " and ",
  "&lt;": " less than ",
  "&gt;": " greater than ",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

function stripFencedCode(text, announceCode) {
  // ```lang ... ``` or ~~~ ... ~~~ (also unclosed fence at end of message)
  return text.replace(
    /(^|\n)[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\2[ \t]*(?=\n|$)|$)/g,
    (_match, pre) => pre + (announceCode ? "\nCode block.\n" : "\n"),
  );
}

function stripIndentedCode(text) {
  // Indented (4-space / tab) code blocks: drop lines that are clearly code.
  const lines = text.split("\n");
  const out = [];
  let inCode = false;
  for (const line of lines) {
    const isIndented = /^( {4}|\t)\S/.test(line);
    if (isIndented && (inCode || /[{};=<>()[\]]|^\s*(?:\/\/|#include|def |function |class |const |let |var |import |from )/.test(line))) {
      inCode = true;
      continue;
    }
    if (inCode && line.trim() === "") continue;
    inCode = false;
    out.push(line);
  }
  return out.join("\n");
}

function isTableSeparator(line) {
  // |---|---| or ---|--- or --- (horizontal rule)
  return /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
}

function convertTableRow(line) {
  const pieces = line.split("|");
  if (pieces.length < 3) return line;
  const cells = pieces
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
  if (cells.length < 2) return line;
  return cells.join(", ");
}

export function sanitizeForSpeech(raw, opts = {}) {
  const stripCode = opts.stripCode !== false;
  const announceCode = opts.announceCode === true;
  const maxChars = Number.isFinite(opts.maxChars) ? opts.maxChars : 12000;

  let text = String(raw ?? "").replace(/\r\n?/g, "\n");
  // Control characters (keep \n and \t for now)
  text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ");

  // Code
  if (stripCode) {
    text = stripFencedCode(text, announceCode);
    text = stripIndentedCode(text);
  } else {
    // Keep the code itself, only drop the ``` / ~~~ fence marker lines.
    text = text.replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*$/gm, "");
  }

  // Images / links / references
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1");
  // Bare URLs (keep trailing sentence punctuation)
  text = text.replace(/\bhttps?:\/\/[^\s)>\]"']+/g, (m) => {
    const trailing = m.match(/[.,;:!?]+$/);
    return "link" + (trailing ? trailing[0] : "");
  });
  // HTML tags
  text = text.replace(/<\/?[a-zA-Z][^>\n]*>/g, " ");
  // HTML entities
  text = text.replace(/&(?:amp|lt|gt|quot|#39|apos|nbsp);/g, (m) => ENTITIES[m] ?? " ");

  // Line-oriented markdown
  const lines = text.split("\n").map((line) => {
    if (isTableSeparator(line)) return "";
    if (/^\s*\|.*\|\s*$/.test(line) || line.split("|").length >= 3) return convertTableRow(line);
    return line;
  });

  let body = lines.join("\n");
  body = body.replace(/^\s{0,3}>\s?/gm, ""); // blockquotes
  body = body.replace(/^\s{0,3}#{1,6}\s+/gm, ""); // headings
  body = body.replace(/^\s{0,3}[-*+]\s+\[[ xX]\]\s+/gm, ""); // task list items
  body = body.replace(/^\s{0,3}[-*+]\s+/gm, ""); // bullets (but not bold **)
  body = body.replace(/^\s{0,3}\d{1,3}[.)]\s+/gm, ""); // numbered lists
  body = body.replace(/^\s{0,3}([*_-])\s*\1\s*\1[\s*_-]*$/gm, ""); // horizontal rules

  // Inline emphasis
  body = body.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2");
  body = body.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1");
  body = body.replace(/(^|[\s(])\*(?=\S)([^*\n]*?\S)\*(?=[\s).,!?:;]|$)/gm, "$1$2");
  body = body.replace(/(^|[\s(])_(?=\S)([^_\n]*?\S)_(?=[\s).,!?:;]|$)/gm, "$1$2");

  // Inline code -> speakable code (underscores become spaces so snake_case is readable)
  body = body.replace(/`+([^`\n]+?)`+/g, (_m, code) => String(code).replace(/_/g, " "));

  // Symbols & typography
  body = body
    .replace(/[→➜➔⇒]/g, " to ")
    .replace(/=>/g, " implies ")
    .replace(/->/g, " to ")
    .replace(/[•·]/g, ", ")
    .replace(/[–—]/g, ", ")
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\uFE0F\u200D\u20E3]/g, "")
    .replace(/&/g, " and ");

  // Join lines into sentences
  const cleanLines = body
    .split("\n")
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l) => l.length > 0);

  let out = "";
  for (const line of cleanLines) {
    if (!out) {
      out = line;
    } else if (/[.!?:;,…]$/.test(out)) {
      out += " " + line;
    } else if (/[,]$/.test(out)) {
      out += " " + line;
    } else {
      out += ". " + line;
    }
  }

  // Tidy punctuation and whitespace
  out = out
    .replace(/([.!?])(\s*[.!?])+/g, "$1")
    .replace(/\s+([,.!?;:])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+\./g, ".")
    .trim();
  out = out.replace(/^[\s,.;:!?\-]+/, "");

  if (out.length === 0) return "";

  if (Number.isFinite(maxChars) && out.length > maxChars) {
    const cut = out.slice(0, maxChars);
    const at = cut.lastIndexOf(" ");
    out = (at > maxChars * 0.6 ? cut.slice(0, at) : cut).trim() + ". Response truncated.";
  }
  return out;
}
