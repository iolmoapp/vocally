/// <reference types="node" />
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpeechEndpointStatus } from "../shared/contracts";
import {
  requiredEngineFiles,
  resolveTtsVoice,
  type ResolvedTtsVoice,
  type TtsEngine,
} from "./voices";

type SpeechFile = { base64: string; mimeType: string; durationMs?: number };
type LocalVoice = Extract<ResolvedTtsVoice, { provider: "local" }>;
type OpenAiVoice = Extract<ResolvedTtsVoice, { provider: "openai" }>;

const cancelled = new Set<string>();
const inFlight = new Map<string, Set<AbortController>>();

class Cancelled extends Error {
  constructor() {
    super("Read aloud was stopped");
  }
}

function isCancelled(session: string | undefined): boolean {
  return session !== undefined && cancelled.has(session);
}

export async function cancelTts({ session }: { session: string }): Promise<{ ok: boolean }> {
  cancelled.add(session);
  if (cancelled.size > 200) {
    const oldest = cancelled.values().next().value;
    if (oldest !== undefined) cancelled.delete(oldest);
  }
  for (const controller of inFlight.get(session) ?? []) controller.abort();
  inFlight.delete(session);
  return { ok: true };
}

const OPENAI_TIMEOUT_MS = 60_000;

async function synthesizeOpenAi(
  voice: OpenAiVoice,
  text: string,
  session?: string,
): Promise<SpeechFile> {
  if (!voice.apiKey) {
    throw new Error("OpenAI TTS is selected in Paseo's voice settings but no API key is configured.");
  }
  const controller = new AbortController();
  if (session) {
    const set = inFlight.get(session) ?? new Set<AbortController>();
    set.add(controller);
    inFlight.set(session, set);
  }
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(OPENAI_TIMEOUT_MS)]);
  const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(voice.endpoint);
  const requestSpeech = (format: "mp3" | "wav") =>
    fetch(voice.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${voice.apiKey}`,
      },
      body: JSON.stringify({
        model: voice.model,
        voice: voice.voice,
        input: text,
        response_format: format,
      }),
      signal: signal as unknown as RequestInit["signal"],
    });
  try {
    let format: "mp3" | "wav" = isLoopback ? "wav" : "mp3";
    let response = await requestSpeech(format);
    if (!response.ok) {
      let detail = (await response.text().catch(() => "")).slice(0, 200).trim();
      if (format === "mp3" && response.status === 400 && /unsupported_response_format|\bwav\b/i.test(detail)) {
        format = "wav";
        response = await requestSpeech(format);
        if (!response.ok) {
          detail = (await response.text().catch(() => "")).slice(0, 200).trim();
          throw new Error(`OpenAI TTS request failed (${response.status})${detail ? `: ${detail}` : ""}`);
        }
      } else {
        throw new Error(`OpenAI TTS request failed (${response.status})${detail ? `: ${detail}` : ""}`);
      }
    }
    const contentType = response.headers.get("content-type")?.split(";")[0]?.trim();
    const mimeType = contentType?.startsWith("audio/")
      ? contentType
      : format === "wav"
        ? "audio/wav"
        : "audio/mpeg";
    return { base64: Buffer.from(await response.arrayBuffer()).toString("base64"), mimeType };
  } catch (error) {
    if (controller.signal.aborted) throw new Cancelled();
    if (signal.aborted) throw new Error("OpenAI TTS request timed out.");
    throw error;
  } finally {
    const set = session ? inFlight.get(session) : undefined;
    set?.delete(controller);
    if (session && set?.size === 0) inFlight.delete(session);
  }
}

type Audio = { samples: Float32Array | number[]; sampleRate: number };
interface LocalTtsEngine {
  generate(text: string, sid: number, speed: number): Promise<Audio>;
  dispose(): void;
}

const NATIVE_THREADS = Math.max(2, Math.min(4, (os.availableParallelism?.() ?? os.cpus().length) - 1));

function modelBlock(dir: string, engine: TtsEngine) {
  const file = (name: string) => path.join(dir, name);
  const shared = { model: file(engine.model), tokens: file(engine.tokens), lengthScale: 1.0 };
  switch (engine.family) {
    case "kokoro":
      return {
        kokoro: {
          ...shared,
          voices: file(engine.voices ?? "voices.bin"),
          dataDir: engine.dataDir ? file(engine.dataDir) : "",
          lexicon: (engine.lexicons ?? []).map(file).join(","),
          dictDir: engine.dictDir ? file(engine.dictDir) : "",
        },
      };
    case "kitten":
      return {
        kitten: {
          ...shared,
          voices: file(engine.voices ?? "voices.bin"),
          dataDir: engine.dataDir ? file(engine.dataDir) : "",
        },
      };
    case "vits":
      return {
        vits: {
          ...shared,
          dataDir: engine.dataDir ? file(engine.dataDir) : "",
        },
      };
  }
}

/** Uses Paseo's native sherpa-onnx-node runtime via non-literal require through Paseo's resolver. */
function nativeTtsEngine(voice: LocalVoice): LocalTtsEngine {
  const specifier = ["sherpa-onnx", "node"].join("-");
  let sherpa: {
    OfflineTts?: new (config: unknown) => {
      generateAsync(input: object): Promise<Audio>;
      free?: () => void;
    };
  };
  try {
    sherpa = require(specifier);
  } catch {
    throw new Error("Local speech runtime (sherpa-onnx-node) is unavailable on this Paseo host.");
  }
  if (typeof sherpa.OfflineTts !== "function") {
    throw new Error("Local TTS engine (OfflineTts) is unavailable on this Paseo host.");
  }
  const tts = new sherpa.OfflineTts({
    model: {
      numThreads: NATIVE_THREADS,
      debug: false,
      provider: "cpu",
      ...modelBlock(voice.dir, voice.engine),
    },
    maxNumSentences: 1,
    ruleFsts:
      voice.engine.family === "kokoro"
        ? (voice.engine.ruleFsts ?? []).map((name) => path.join(voice.dir, name)).join(",")
        : "",
  });
  return {
    // Electron rejects external native buffers across IPC, so ask sherpa for a copied array.
    generate: (text, sid, speed) =>
      tts.generateAsync({ text, sid, speed, enableExternalBuffer: false }),
    dispose: () => tts.free?.(),
  };
}

let engine: { key: string; ready: Promise<LocalTtsEngine> } | null = null;
let engineError: { key: string; message: string } | null = null;
let queue: Promise<unknown> = Promise.resolve();

function retire(old: { ready: Promise<LocalTtsEngine> }) {
  const drained = queue;
  void Promise.all([old.ready, drained])
    .then(([local]) => local.dispose())
    .catch(() => undefined);
}

export function disposeTtsEngine(): void {
  if (engine) retire(engine);
  engine = null;
}

function localTtsEngine(voice: LocalVoice): Promise<LocalTtsEngine> {
  const key = `${voice.dir}|${voice.modelId}`;
  if (engine?.key === key) return engine.ready;
  if (engine) retire(engine);
  const ready = (async () => {
    const missing = requiredEngineFiles(voice.engine).filter(
      (name) => !fs.existsSync(path.join(voice.dir, name)),
    );
    if (missing.length) {
      throw new Error(
        `Paseo's voice '${voice.label}' is not downloaded. Download it in Paseo Settings > Voice.`,
      );
    }
    return nativeTtsEngine(voice);
  })();
  engine = { key, ready };
  ready.then(
    () => {
      if (engineError?.key === key) engineError = null;
    },
    (error: unknown) => {
      if (engine?.ready === ready) engine = null;
      const missing = requiredEngineFiles(voice.engine).some(
        (name) => !fs.existsSync(path.join(voice.dir, name)),
      );
      if (!missing) {
        engineError = { key, message: error instanceof Error ? error.message : String(error) };
      }
    },
  );
  return ready;
}

function trimSilence(samples: ArrayLike<number>, sampleRate: number): { start: number; end: number } {
  const threshold = 0.01;
  let start = 0;
  let end = samples.length;
  while (start < end && Math.abs(samples[start]!) < threshold) start += 1;
  while (end > start && Math.abs(samples[end - 1]!) < threshold) end -= 1;
  if (start >= end) return { start: 0, end: 0 };
  return {
    start: Math.max(0, start - Math.round(sampleRate * 0.03)),
    end: Math.min(samples.length, end + Math.round(sampleRate * 0.12)),
  };
}

function encodeWavFloat32(
  samples: ArrayLike<number>,
  sampleRate: number,
  start = 0,
  end = samples.length,
): Buffer {
  const count = Math.max(0, end - start);
  const buffer = Buffer.alloc(44 + count * 2);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + count * 2, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(count * 2, 40);
  const pcm = new Int16Array(buffer.buffer, buffer.byteOffset + 44, count);
  for (let i = 0; i < count; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[start + i]!));
    pcm[i] = Math.round(value < 0 ? value * 0x8000 : value * 0x7fff);
  }
  return buffer;
}

async function synthesizeLocal(
  voice: LocalVoice,
  text: string,
  session?: string,
): Promise<SpeechFile> {
  const local = await localTtsEngine(voice);
  const run = queue.then(() => {
    if (isCancelled(session)) throw new Cancelled();
    return local.generate(text, voice.speakerId, voice.speed);
  });
  queue = run.catch(() => undefined);
  const audio = await run;
  const { start, end } = trimSilence(audio.samples, audio.sampleRate);
  return {
    base64: encodeWavFloat32(audio.samples, audio.sampleRate, start, end).toString("base64"),
    mimeType: "audio/wav",
    durationMs: ((end - start) / audio.sampleRate) * 1000,
  };
}

export async function synthesizeTts({
  text,
  session,
}: {
  text: string;
  session?: string;
}): Promise<SpeechFile> {
  if (!text.trim()) throw new Error("Nothing to read aloud");
  if (isCancelled(session)) throw new Cancelled();
  const voice = resolveTtsVoice();
  return voice.provider === "openai"
    ? synthesizeOpenAi(voice, text, session)
    : synthesizeLocal(voice, text, session);
}

const SPEAKING_SETTINGS = "Open Paseo Settings > Voice > Voice mode > Speaking.";

export async function checkTtsStatus(): Promise<SpeechEndpointStatus> {
  let voice: ResolvedTtsVoice;
  try {
    voice = resolveTtsVoice();
  } catch (error) {
    return {
      ok: false,
      label: "Unknown voice",
      provider: "unknown",
      problem: error instanceof Error ? error.message : "Paseo's voice settings couldn't be read.",
      steps: [SPEAKING_SETTINGS, "Choose Local or OpenAI and select a speaking voice."],
    };
  }

  if (voice.provider === "openai") {
    if (voice.apiKey) {
      return { ok: true, label: `OpenAI · ${voice.voice}`, provider: "openai", modelId: voice.model };
    }
    return {
      ok: false,
      label: `OpenAI · ${voice.voice}`,
      provider: "openai",
      modelId: voice.model,
      problem: "OpenAI is selected for speaking, but no API key is saved.",
      steps: [SPEAKING_SETTINGS, "Enter your OpenAI API key or switch Provider to Local."],
    };
  }

  const missing = requiredEngineFiles(voice.engine).filter(
    (name) => !fs.existsSync(path.join(voice.dir, name)),
  );
  if (missing.length) {
    return {
      ok: false,
      label: voice.label,
      provider: "local",
      modelId: voice.modelId,
      problem: `Selected voice (${voice.label}) is not downloaded.`,
      steps: [SPEAKING_SETTINGS, `Download ${voice.label} or choose another downloaded voice.`],
    };
  }

  const key = `${voice.dir}|${voice.modelId}`;
  if (engineError?.key === key) {
    return {
      ok: false,
      label: voice.label,
      provider: "local",
      modelId: voice.modelId,
      problem: `${voice.label} couldn't be loaded: ${engineError.message}`,
      steps: [SPEAKING_SETTINGS, `Re-download ${voice.label} or choose a different voice.`],
    };
  }

  // Warm the local TTS engine gently on status check when a chat is open so first press is instant.
  setTimeout(() => void localTtsEngine(voice).catch(() => undefined), 0);
  return { ok: true, label: voice.label, provider: "local", modelId: voice.modelId };
}
