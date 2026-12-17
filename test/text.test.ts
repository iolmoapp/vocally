import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanSttOutput,
  composeDictationText,
  joinTranscriptParts,
  toChunks,
  toSpeech,
} from "../shared/text";

test("toSpeech strips markdown while keeping snake_case and code tokens", () => {
  const md = "## Summary\nUse **bold_name** and `my_var` -> [docs](https://example.com).\n```ts\nconst x = 1;\n```";
  const spoken = toSpeech(md);
  assert.match(spoken, /Summary/);
  assert.match(spoken, /bold_name/);
  assert.match(spoken, /my_var to docs/);
  assert.match(spoken, /\(code block\)/);
  assert.doesNotMatch(spoken, /https?:\/\//);
});

test("toChunks keeps first chunk short and preserves all words", () => {
  const text =
    "First short sentence. Second sentence is a bit longer so we can verify that chunk splitting keeps everything intact without dropping words.";
  const chunks = toChunks(text, 140, 50);
  assert.ok(chunks.length >= 2);
  assert.ok(chunks[0]!.length <= 50);
  assert.equal(chunks.join(" "), text);
});

test("composeDictationText inserts cleanly at start, middle, and end", () => {
  assert.deepEqual(composeDictationText("", "", "hello world"), {
    text: "hello world",
    caret: 11,
  });
  assert.deepEqual(composeDictationText("Fix", "", "the bug"), {
    text: "Fix the bug",
    caret: 11,
  });
  assert.deepEqual(composeDictationText("Fix ", " today", "the bug"), {
    text: "Fix the bug today",
    caret: 11,
  });
  assert.deepEqual(composeDictationText("Fix", "today", "the bug"), {
    text: "Fix the bug today",
    caret: 11,
  });
  assert.deepEqual(composeDictationText("Keep", " this", "   "), {
    text: "Keep this",
    caret: 4,
  });
});

test("joinTranscriptParts and cleanSttOutput handle punctuation and silence tags", () => {
  assert.equal(joinTranscriptParts("Hello", "world."), "Hello world.");
  assert.equal(joinTranscriptParts("Hello", ", world."), "Hello, world.");
  assert.equal(cleanSttOutput("  [BLANK_AUDIO] "), "");
  assert.equal(cleanSttOutput("(music) ..."), "");
  assert.equal(cleanSttOutput("<|en|> Hello   there! "), "Hello there!");
});
