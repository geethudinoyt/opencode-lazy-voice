// Speech summarising helpers for Lazy.
// Lazy only reads the gist of an agent reply aloud (never code, logs or long detail) unless the
// user explicitly asks for the full reply. Pure functions, zero dependencies.

const SUMMARY_RE = /^\s*(?:[-*>#]+\s*)?\*{0,2}(summary for lazy|lazy summary|summary)\*{0,2}\s*[:\-–—]\s*\*{0,2}\s*(.+)$/i;

/** Remove the most common Markdown decoration from inline text. */
export function cleanInline(text) {
  return String(text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=$|[\s).,!?:;])/g, "$1$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Turn Markdown into plain paragraphs (code blocks dropped, list items kept as short paragraphs). */
export function stripMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let inCode = false;
  let paragraph = [];
  const flush = () => {
    if (paragraph.length) {
      out.push(cleanInline(paragraph.join(" ")));
      paragraph = [];
    }
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (/^```/.test(line) || /^~~~/.test(line)) {
      inCode = !inCode;
      flush();
      continue;
    }
    if (inCode) continue;
    if (!line) {
      flush();
      continue;
    }
    // Table separator rows and pipe formatting.
    if (/^\|?\s*:?-{2,}/.test(line)) continue;
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      flush();
      out.push(cleanInline(heading[1]));
      continue;
    }
    const bullet = line.match(/^\s*(?:[-*+•]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      flush();
      const cleaned = cleanInline(bullet[1]);
      if (cleaned) out.push(cleaned);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      flush();
      const cleaned = cleanInline(line.replace(/^\s*\|/, "").replace(/\|\s*$/, "").replace(/\s*\|\s*/g, ", "));
      if (cleaned) out.push(cleaned);
      continue;
    }
    paragraph.push(line.replace(/^\s*>\s?/, ""));
  }
  flush();
  return out;
}

/** The explicit "Summary for Lazy: ..." line if the agent wrote one (last match wins). */
export function extractSummaryMarker(text) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let found = "";
  let inCode = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const m = line.match(SUMMARY_RE);
    if (m) found = cleanInline(m[2]);
  }
  return found;
}

function splitSentences(paragraph) {
  return paragraph
    .split(/(?<=[.!?…])\s+/)
    .map((s) => cleanInline(s))
    .filter(Boolean);
}

function truncateWords(text, maxChars) {
  const t = String(text ?? "").trim();
  if (t.length <= maxChars) return t;
  const cut = t.slice(0, Math.max(1, maxChars - 1));
  const at = cut.lastIndexOf(" ");
  let out = (at > maxChars * 0.5 ? cut.slice(0, at) : cut).replace(/[\s,;:\-–—]+$/, "");
  if (out && !/[.!?…]$/.test(out)) out += "…";
  return out;
}

const OPENER_RE = /^(?:sure|okay|ok|done|great|alright|all right|got it|will do|happy to help|i'?ll\b|i will\b|i am going to\b|i'?m going to\b|let me\b|first,?\s+i'?ll\b|now\s+i'?ll\b|looking\b|checking\b|running\b|i'?m checking\b|i'?ll check\b)/i;
const TRIVIAL_RE = /^(?:done|finished|completed|all set|ok|okay|sure|yes|no|great|thanks|here(?:'s| is) (?:the )?(?:summary|result))[.!]*$/i;

function prepareSentences(text) {
  const paragraphs = stripMarkdown(text);
  const sentences = [];
  for (const p of paragraphs) {
    for (const s of splitSentences(p)) {
      const t = s.replace(/^[\-–—:;,\s]+|[\s:;,]+$/g, "").trim();
      if (t) sentences.push(t);
    }
  }
  return sentences;
}

/**
 * Short spoken gist of an agent reply.
 * - prefers an explicit "Summary for Lazy: ..." line written by the agent
 * - otherwise picks the first meaningful sentence(s), skipping "I'll check..." openers
 * - never returns code fences or long detail; max ~maxChars characters
 */
export function summarizeForSpeech(text, { maxChars = 260, maxSentences = 2 } = {}) {
  const raw = String(text ?? "").trim();
  if (!raw) return "";
  const marker = extractSummaryMarker(raw);
  if (marker) return truncateWords(marker, Math.max(maxChars, 200));
  const sentences = prepareSentences(raw);
  if (!sentences.length) return "";
  const meaningful = sentences.filter((s) => !TRIVIAL_RE.test(s) && !OPENER_RE.test(s));
  const pool = meaningful.length ? meaningful : sentences;
  // A short reply is already its own summary.
  const joined = pool.join(" ");
  if (joined.length <= maxChars && pool.length <= maxSentences + 1) return joined;
  let out = "";
  let used = 0;
  for (const s of pool) {
    if (used >= maxSentences) break;
    if (out && (out.length + 1 + s.length) > maxChars) break;
    if (!out && s.length > maxChars) {
      out = truncateWords(s, maxChars);
      used++;
      break;
    }
    out = out ? out + " " + s : s;
    used++;
  }
  return out || truncateWords(pool[0], maxChars);
}

/** Look for an explicit progress signal in a reply (Markdown checklist or a percentage). */
export function progressFromText(text) {
  const raw = String(text ?? "");
  const boxRe = /^\s*[-*+]\s*\[([ xX])\]\s+/gm;
  let total = 0;
  let done = 0;
  let m;
  while ((m = boxRe.exec(raw))) {
    total++;
    if (m[1].toLowerCase() === "x") done++;
  }
  if (total >= 2) return { kind: "checklist", done, total, percent: Math.round((done / total) * 100) };
  const pctRe = /(?:^|[^\d])(\d{1,3})\s?%/g;
  let last = null;
  while ((m = pctRe.exec(raw))) {
    const n = Number(m[1]);
    if (n >= 0 && n <= 100) last = n;
  }
  if (last != null && /\b(?:complete|completed|completion|progress|done|finished|implemented|ready)\b/i.test(raw)) {
    return { kind: "percent", percent: last };
  }
  return null;
}

/** Turn a spoken or typed instruction into a short title for prompts and logs. */
export function titleFromInstruction(text, maxWords = 9) {
  const words = cleanInline(text)
    .replace(/^(?:please\s+)?(?:can you\s+|could you\s+|would you\s+)?/i, "")
    .replace(/^(?:set\s+(?:a\s+|the\s+)?goal(?:\s+to|\s+for|\s+of)?|make\s+it\s+(?:a\s+)?goal\s+to|goal\s*[:,]?)\s+/i, "")
    .split(/\s+/)
    .filter(Boolean);
  const slice = words.slice(0, maxWords).join(" ");
  if (!slice) return "Voice request";
  return slice.charAt(0).toUpperCase() + slice.slice(1) + (words.length > maxWords ? "…" : "");
}
