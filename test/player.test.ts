import assert from "node:assert/strict";
import test from "node:test";
import { createReadAloudPlayer, type AudioData } from "../client/player";

test("player synthesizes chunks in order and supports stop", async () => {
  const spoken: string[] = [];
  const cancelled: string[] = [];
  const played: AudioData[] = [];

  const player = createReadAloudPlayer(
    {
      async speak(text) {
        spoken.push(text);
        return { base64: Buffer.from(text).toString("base64"), mimeType: "audio/wav", durationMs: 20 };
      },
      async cancel(session) {
        cancelled.push(session);
        return { ok: true };
      },
      async playAudio(audio) {
        played.push(audio);
        await new Promise((r) => setTimeout(r, 15));
      },
    },
    { lookahead: 1, handoffMs: 5 },
  );

  const errors: unknown[] = [];
  await player.play(
    "turn-1",
    "Hello world, this is the first sentence for playback. Here is a second sentence that definitely spills into chunk two.",
    (err) => errors.push(err),
  );

  assert.equal(errors.length, 0);
  assert.ok(spoken.length >= 2);
  assert.equal(played.length, spoken.length);
  assert.equal(player.phase("turn-1"), "idle");

  // Verify stop cancels in-flight session cleanly.
  const slowPlayer = createReadAloudPlayer(
    {
      async speak(text) {
        await new Promise((r) => setTimeout(r, 25));
        return { base64: Buffer.from(text).toString("base64"), mimeType: "audio/wav", durationMs: 50 };
      },
      async cancel(session) {
        cancelled.push(session);
        return { ok: true };
      },
      async playAudio() {
        await new Promise((r) => setTimeout(r, 50));
      },
    },
    { lookahead: 0, handoffMs: 10 },
  );

  const run = slowPlayer.play(
    "turn-2",
    "One. Two. Three. Four.",
    (err) => errors.push(err),
  );
  await new Promise((r) => setTimeout(r, 10));
  slowPlayer.stop("turn-2");
  await run;
  assert.ok(cancelled.length >= 1);
  assert.equal(slowPlayer.phase("turn-2"), "idle");
});
