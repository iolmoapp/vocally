/**
 * Pure text helpers for Read Aloud speech synthesis and live dictation text composition.
 * Zero external imports so they run and test cleanly everywhere.
 */

/** Longest reply read per press (~20 minutes of speech). */
export const MAX_SPOKEN_CHARS = 20_000;

/**
 * Turns Markdown into speakable text: drops code blocks, links, emoji, and formatting marks
 * while preserving characters inside identifiers and math (snake_case, C#, a > b).
 */
export function toSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, "\n(code block)\n")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "link")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s*(?:>\s?)+/gm, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s*(?:\|\s*:?-+:?\s*)+\|?\s*$|^\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/gm, "")
    .replace(/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/gm, "")
    .replace(/^[ \t]*\|[ \t]*|[ \t]*\|[ \t]*$/gm, "")
    .replace(/[ \t]*\|[ \t]*/g, ", ")
    .replace(/\s*(?:->|=>|[→⇒])\s*/g, " to ")
    .replace(/[←↔]/g, " ")
    .replace(/\p{Extended_Pictographic}️?/gu, "")
    .replace(/(\*\*|__|~~)(?=\S)([\s\S]*?\S)\1/g, "$2")
    .replace(/~~/g, "")
    .replace(/(?<![\p{L}\p{N}])[*_](?=\S)|(?<=\S)[*_](?![\p{L}\p{N}])/gu, "")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .slice(0, MAX_SPOKEN_CHARS);
}

function sentences(text: string): string[] {
  const raw = text.match(/[^.!?;\n]+[.!?;]*["')\]]*\s*|\n/g) ?? [text];
  const merged: string[] = [];
  for (const piece of raw) {
    const previous = merged[merged.length - 1];
    if (previous !== undefined && previous !== "\n" && piece !== "\n" && !/\s$/.test(previous)) {
      merged[merged.length - 1] = previous + piece;
    } else {
      merged.push(piece);
    }
  }
  return merged;
}

function splitLong(sentence: string, size: number): string[] {
  const parts: string[] = [];
  let current = "";
  for (let token of sentence.match(/\S+\s*/g) ?? []) {
    while (token.length > size) {
      if (current) parts.push(current);
      current = "";
      parts.push(token.slice(0, size));
      token = token.slice(size);
    }
    if (current && (current + token).length > size) {
      const clause = /^([\s\S]*[,:;–—)]\s+)([\s\S]*)$/.exec(current);
      if (clause && clause[1].length >= size * 0.4) {
        parts.push(clause[1]);
        current = clause[2];
      } else {
        parts.push(current);
        current = "";
      }
      if (current && (current + token).length > size) {
        parts.push(current);
        current = "";
      }
    }
    current += token;
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Splits text into short chunks so playback starts fast and Stop takes effect quickly.
 */
export function toChunks(text: string, maxSize = 140, firstSize = 50): string[] {
  const chunks: string[] = [];
  let current = "";
  const limit = () => (chunks.length ? maxSize : firstSize);
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const sentence of sentences(text)) {
    if (current && (current + sentence).length > limit()) flush();
    if (sentence.length <= limit()) {
      current += sentence;
      continue;
    }
    for (const part of splitLong(sentence, limit())) {
      if (current && (current + part).length > limit()) flush();
      current += part;
      if (current.length >= limit()) flush();
    }
  }
  flush();
  return chunks.filter((chunk) => /[\p{L}\p{N}]/u.test(chunk));
}

/** Joins two dictation segments with clean spacing. */
export function joinTranscriptParts(first: string, second: string): string {
  const a = first.trim();
  const b = second.trim();
  if (!a) return b;
  if (!b) return a;
  if (/^[,.;:!?)]/.test(b)) return `${a}${b}`;
  return `${a} ${b}`;
}

/**
 * Composes live dictation text between existing composer prefix and suffix, returning the new full
 * string and caret position right after the inserted transcript.
 */
export function composeDictationText(
  prefix: string,
  suffix: string,
  transcript: string,
): { text: string; caret: number } {
  const clean = transcript.trim();
  if (!clean) {
    return { text: `${prefix}${suffix}`, caret: prefix.length };
  }
  const leadingSpace = prefix.length > 0 && !/\s$/.test(prefix) ? " " : "";
  const trailingSpace = suffix.length > 0 && !/^\s/.test(suffix) ? " " : "";
  const inserted = `${leadingSpace}${clean}`;
  return {
    text: `${prefix}${inserted}${trailingSpace}${suffix}`,
    caret: prefix.length + inserted.length,
  };
}

/** Filters known non-speech Whisper artifacts emitted on silence or background noise. */
export function cleanSttOutput(raw: string): string {
  const trimmed = raw
    .replace(/\[(?:BLANK_AUDIO|MUSIC|SILENCE|APPLAUSE|LAUGHTER|NOISE|INAUDIBLE)\]/gi, "")
    .replace(/\((?:music|silence|applause|laughter|background noise|inaudible|typing)\)/gi, "")
    .replace(/<\|[^|]+?\|>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!trimmed) return "";
  // Drop pure punctuation-only hallucinations.
  if (!/[\p{L}\p{N}]/u.test(trimmed)) return "";
  return trimmed;
}
