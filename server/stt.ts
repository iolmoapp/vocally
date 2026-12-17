/// <reference types="node" />
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { DictationEvent, SpeechEndpointStatus } from "../shared/contracts";
import { cleanSttOutput, joinTranscriptParts } from "../shared/text";
import {
  encodeWavFromPcm16,
  requiredEngineFiles,
  resolveSttConfig,
  type ResolvedSttConfig,
  type SttEngine,
} from "./voices";

const execFileAsync = promisify(execFile);

type LocalStt = Extract<ResolvedSttConfig, { provider: "local" }>;
type OpenAiStt = Extract<ResolvedSttConfig, { provider: "openai" }>;

const SAMPLE_RATE = 16_000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;
const SILENCE_PEAK_THRESHOLD = 320;
const PRE_ROLL_MAX_BYTES = Math.round(0.32 * BYTES_PER_SECOND);
const PAUSE_COMMIT_MS = 900;
const MIN_SPEECH_TO_COMMIT_MS = 280;
const MAX_ACTIVE_LOCAL_MS = 14_000;
const MAX_ACTIVE_OPENAI_MS = 6_000;
const MIN_DECODE_BYTES = Math.round(0.28 * BYTES_PER_SECOND);
const IDLE_UNLOAD_MS = 15 * 60_000;
const OPENAI_TIMEOUT_MS = 45_000;

const STT_THREADS = Math.max(
  2,
  Math.min(6, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 2)),
);

interface LocalRecognizerHandle {
  decodePcm16(pcm16: Buffer): Promise<string>;
  dispose(): void;
}

function buildSttModelConfig(dir: string, engine: SttEngine, language?: string) {
  const file = (name: string) => path.join(dir, name);
  switch (engine.family) {
    case "transducer":
      return {
        transducer: {
          encoder: file(engine.encoder),
          decoder: file(engine.decoder),
          joiner: file(engine.joiner),
        },
        modelType: "nemo_transducer",
      };
    case "whisper":
      return {
        whisper: {
          encoder: file(engine.encoder),
          decoder: file(engine.decoder),
          language: language ?? "",
          task: "transcribe",
        },
      };
    case "sense_voice":
      return {
        senseVoice: {
          model: file(engine.model),
          language: language ?? "",
          useInverseTextNormalization: 1,
        },
      };
    case "dolphin":
      return { dolphin: { model: file(engine.model) } };
    case "nemo_ctc":
      return { nemoCtc: { model: file(engine.model) } };
  }
}

function pcm16PeakAndRms(pcm16: Buffer): { peak: number; rms: number } {
  const sampleCount = pcm16.length >> 1;
  if (sampleCount === 0) return { peak: 0, rms: 0 };
  let peak = 0;
  let sumSq = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const s = pcm16.readInt16LE(i * 2);
    const abs = s < 0 ? -s : s;
    if (abs > peak) peak = abs;
    const norm = s / 32768;
    sumSq += norm * norm;
  }
  return { peak, rms: Math.sqrt(sumSq / sampleCount) };
}

function pcm16ToNormalizedFloat32(pcm16: Buffer): Float32Array | null {
  const sampleCount = pcm16.length >> 1;
  if (sampleCount === 0) return null;
  const { peak } = pcm16PeakAndRms(pcm16);
  if (peak < SILENCE_PEAK_THRESHOLD) return null;

  const peakFloat = peak / 32768;
  const targetPeak = 0.6;
  const maxGain = 50;
  const gain = peakFloat > 0 && peakFloat < targetPeak ? Math.min(maxGain, targetPeak / peakFloat) : 1;

  const out = new Float32Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    const v = (pcm16.readInt16LE(i * 2) / 32768) * gain;
    out[i] = v > 1 ? 1 : v < -1 ? -1 : v;
  }
  return out;
}

interface SherpaOfflineStream {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
  free?: () => void;
}

interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decode(stream: SherpaOfflineStream): void;
  decodeAsync?: (stream: SherpaOfflineStream) => Promise<{ text?: string } | string>;
  getResult(stream: SherpaOfflineStream): { text?: string } | string;
  free?: () => void;
}

interface SherpaNodeModule {
  OfflineRecognizer?: {
    new (config: unknown): SherpaOfflineRecognizer;
    createAsync?: (config: unknown) => Promise<SherpaOfflineRecognizer>;
  };
}

let cachedSttEngine: { key: string; ready: Promise<LocalRecognizerHandle> } | null = null;
let sttEngineError: { key: string; message: string } | null = null;
let sttDecodeQueue: Promise<unknown> = Promise.resolve();
let idleUnloadTimer: ReturnType<typeof setTimeout> | null = null;

function touchSttIdleTimer(): void {
  if (idleUnloadTimer) clearTimeout(idleUnloadTimer);
  idleUnloadTimer = setTimeout(() => {
    idleUnloadTimer = null;
    if (sessions.size === 0) {
      disposeSttEngine();
    }
  }, IDLE_UNLOAD_MS);
}

function retireSttEngine(old: { ready: Promise<LocalRecognizerHandle> }): void {
  const drained = sttDecodeQueue;
  void Promise.all([old.ready, drained])
    .then(([handle]) => handle.dispose())
    .catch(() => undefined);
}

export function disposeSttEngine(): void {
  if (idleUnloadTimer) {
    clearTimeout(idleUnloadTimer);
    idleUnloadTimer = null;
  }
  if (cachedSttEngine) retireSttEngine(cachedSttEngine);
  cachedSttEngine = null;
}

function loadLocalRecognizer(stt: LocalStt): Promise<LocalRecognizerHandle> {
  const key = `${stt.dir}|${stt.modelId}|${stt.language ?? ""}`;
  touchSttIdleTimer();
  if (cachedSttEngine?.key === key) return cachedSttEngine.ready;
  if (cachedSttEngine) retireSttEngine(cachedSttEngine);

  const ready = (async (): Promise<LocalRecognizerHandle> => {
    const missing = requiredEngineFiles(stt.engine).filter(
      (name) => !fs.existsSync(path.join(stt.dir, name)),
    );
    if (missing.length) {
      throw new Error(
        `Dictation model '${stt.label}' is not downloaded. Download it in Paseo Settings > Voice.`,
      );
    }

    const specifier = ["sherpa-onnx", "node"].join("-");
    let sherpa: SherpaNodeModule;
    try {
      sherpa = require(specifier) as SherpaNodeModule;
    } catch {
      throw new Error("Local speech runtime (sherpa-onnx-node) is unavailable on this Paseo host.");
    }
    const Rec = sherpa.OfflineRecognizer;
    if (!Rec) {
      throw new Error("Local STT engine (OfflineRecognizer) is unavailable on this Paseo host.");
    }

    const recognizerConfig = {
      featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
      modelConfig: {
        ...buildSttModelConfig(stt.dir, stt.engine, stt.language),
        tokens: path.join(stt.dir, stt.engine.tokens),
        numThreads: STT_THREADS,
        provider: "cpu",
        debug: 0,
      },
      decodingMethod: "greedy_search",
      maxActivePaths: 4,
    };

    const recognizer =
      typeof Rec.createAsync === "function"
        ? await Rec.createAsync(recognizerConfig)
        : new Rec(recognizerConfig);

    return {
      async decodePcm16(pcm16: Buffer): Promise<string> {
        const samples = pcm16ToNormalizedFloat32(pcm16);
        if (!samples) return "";

        const task = sttDecodeQueue.then(async () => {
          const stream = recognizer.createStream();
          try {
            stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
            let rawResult: { text?: string } | string;
            if (typeof recognizer.decodeAsync === "function") {
              rawResult = await recognizer.decodeAsync(stream);
            } else {
              recognizer.decode(stream);
              rawResult = recognizer.getResult(stream);
            }
            const text =
              typeof rawResult === "object" && rawResult && "text" in rawResult
                ? String(rawResult.text ?? "")
                : String(rawResult ?? "");
            return cleanSttOutput(text);
          } finally {
            stream.free?.();
          }
        });
        sttDecodeQueue = task.catch(() => undefined);
        return task;
      },
      dispose() {
        recognizer.free?.();
      },
    };
  })();

  cachedSttEngine = { key, ready };
  ready.then(
    () => {
      if (sttEngineError?.key === key) sttEngineError = null;
    },
    (error: unknown) => {
      if (cachedSttEngine?.ready === ready) cachedSttEngine = null;
      const missing = requiredEngineFiles(stt.engine).some(
        (name) => !fs.existsSync(path.join(stt.dir, name)),
      );
      if (!missing) {
        sttEngineError = { key, message: error instanceof Error ? error.message : String(error) };
      }
    },
  );
  return ready;
}

async function transcribeOpenAiBuffer(
  stt: OpenAiStt,
  audioBytes: Buffer,
  fileName: string,
  mimeType: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (!stt.apiKey) {
    throw new Error("OpenAI dictation is selected in Paseo's voice settings but no API key is configured.");
  }
  const signal = abortSignal
    ? AbortSignal.any([abortSignal, AbortSignal.timeout(OPENAI_TIMEOUT_MS)])
    : AbortSignal.timeout(OPENAI_TIMEOUT_MS);

  const form = new FormData();
  const copy = new Uint8Array(audioBytes.length);
  copy.set(audioBytes);
  form.append("file", new Blob([copy], { type: mimeType }), fileName);
  form.append("model", stt.model);
  form.append("response_format", "json");
  if (stt.language) form.append("language", stt.language);
  form.append(
    "prompt",
    "Transcribe only what the speaker says. Preserve punctuation and casing. Return empty text for silence.",
  );

  const response = await fetch(stt.endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${stt.apiKey}` },
    body: form as unknown as RequestInit["body"],
    signal: signal as unknown as RequestInit["signal"],
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200).trim();
    throw new Error(`OpenAI STT request failed (${response.status})${detail ? `: ${detail}` : ""}`);
  }
  const payload = (await response.json().catch(() => ({}))) as { text?: unknown };
  return cleanSttOutput(typeof payload.text === "string" ? payload.text : "");
}

// ---------- Live streaming dictation sessions ----------

interface DictationSession {
  id: string;
  stt: ResolvedSttConfig;
  abortController: AbortController;
  subscribers: Set<(event: DictationEvent) => void>;
  lastEvent: DictationEvent | null;
  closed: boolean;
  finishing: boolean;

  committedText: string;
  partialText: string;
  lastEmittedText: string;

  /** Pre-roll buffer held while silent so word onsets are never clipped. */
  preRoll: Buffer;
  /** Audio of the currently active utterance since the last commit. */
  activePcm: Buffer;
  hasSpeech: boolean;
  speechMs: number;
  silentMs: number;
  noiseFloor: number;

  lastDecodedBytes: number;
  lastDecodeEndedAt: number;
  decoding: boolean;
  pendingDecode: boolean;
  commitChain: Promise<void>;
  partialTimer: ReturnType<typeof setTimeout> | null;
}

const sessions = new Map<string, DictationSession>();

function emitEvent(session: DictationSession, event: DictationEvent): void {
  session.lastEvent = event;
  for (const listener of session.subscribers) {
    listener(event);
  }
}

function emitLiveTranscript(session: DictationSession): void {
  const fullText = joinTranscriptParts(session.committedText, session.partialText);
  if (fullText === session.lastEmittedText) return;
  session.lastEmittedText = fullText;
  emitEvent(session, {
    type: "partial",
    text: fullText,
    committedText: session.committedText,
    partialText: session.partialText,
  });
}

async function decodePcmSegment(
  stt: ResolvedSttConfig,
  pcm16: Buffer,
  abortSignal?: AbortSignal,
): Promise<string> {
  if (pcm16.length < MIN_DECODE_BYTES) return "";
  const { peak } = pcm16PeakAndRms(pcm16);
  if (peak < SILENCE_PEAK_THRESHOLD) return "";
  if (stt.provider === "local") {
    const handle = await loadLocalRecognizer(stt);
    return handle.decodePcm16(pcm16);
  }
  const wav = encodeWavFromPcm16(pcm16, SAMPLE_RATE);
  return transcribeOpenAiBuffer(stt, wav, "dictation.wav", "audio/wav", abortSignal);
}

function scheduleLocalPartialDecode(session: DictationSession): void {
  if (session.closed || session.finishing || session.stt.provider !== "local") return;
  if (!session.hasSpeech || session.activePcm.length < MIN_DECODE_BYTES) return;
  if (session.activePcm.length <= session.lastDecodedBytes) return;

  if (session.decoding) {
    session.pendingDecode = true;
    return;
  }

  const minGapMs = session.stt.engine.family === "whisper" ? 500 : 250;
  const elapsed = Date.now() - session.lastDecodeEndedAt;
  if (elapsed < minGapMs) {
    if (!session.partialTimer) {
      session.partialTimer = setTimeout(() => {
        session.partialTimer = null;
        scheduleLocalPartialDecode(session);
      }, minGapMs - elapsed);
    }
    return;
  }

  void runLocalPartialDecode(session);
}

async function runLocalPartialDecode(session: DictationSession): Promise<void> {
  if (session.closed || session.finishing || session.decoding || session.stt.provider !== "local") {
    return;
  }
  const snapshot = session.activePcm;
  if (!session.hasSpeech || snapshot.length < MIN_DECODE_BYTES) return;

  session.decoding = true;
  session.pendingDecode = false;
  const snapshotBytes = snapshot.length;

  try {
    const text = await decodePcmSegment(session.stt, snapshot, session.abortController.signal);
    if (session.closed || session.finishing) return;
    // Only apply if this utterance wasn't committed & cleared while decode was in flight.
    if (session.activePcm.length >= snapshotBytes) {
      session.lastDecodedBytes = snapshotBytes;
      if (text) {
        session.partialText = text;
        emitLiveTranscript(session);
      }
    }
  } catch (error) {
    if (!session.closed && !session.abortController.signal.aborted) {
      emitEvent(session, {
        type: "error",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    session.decoding = false;
    session.lastDecodeEndedAt = Date.now();
    if (session.pendingDecode && !session.closed && !session.finishing) {
      session.pendingDecode = false;
      scheduleLocalPartialDecode(session);
    }
  }
}

function enqueueUtteranceCommit(session: DictationSession, pcmToCommit: Buffer): void {
  if (pcmToCommit.length < MIN_DECODE_BYTES) return;
  const next = session.commitChain.then(async () => {
    if (session.closed) return;
    try {
      const text = await decodePcmSegment(session.stt, pcmToCommit, session.abortController.signal);
      if (session.closed) return;
      if (text) {
        session.committedText = joinTranscriptParts(session.committedText, text);
      }
      // Clear stale partial belonging to the committed utterance if no new speech has started yet.
      if (!session.hasSpeech) {
        session.partialText = "";
      }
      emitLiveTranscript(session);
    } catch (error) {
      if (!session.closed && !session.abortController.signal.aborted) {
        emitEvent(session, {
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  });
  session.commitChain = next.catch(() => undefined);
}

function commitActiveUtterance(session: DictationSession): void {
  const pcm = session.activePcm;
  session.activePcm = Buffer.alloc(0);
  session.hasSpeech = false;
  session.speechMs = 0;
  session.silentMs = 0;
  session.lastDecodedBytes = 0;
  if (session.partialTimer) {
    clearTimeout(session.partialTimer);
    session.partialTimer = null;
  }
  enqueueUtteranceCommit(session, pcm);
}

export async function startDictationSession({
  modelOverride,
}: {
  modelOverride?: string;
}): Promise<{ sessionId: string; label: string; provider: "local" | "openai" }> {
  const stt = resolveSttConfig(modelOverride);
  if (stt.provider === "openai" && !stt.apiKey) {
    throw new Error("OpenAI dictation is selected in Paseo's voice settings, but no API key is configured.");
  }
  if (stt.provider === "local") {
    const missing = requiredEngineFiles(stt.engine).filter(
      (name) => !fs.existsSync(path.join(stt.dir, name)),
    );
    if (missing.length) {
      throw new Error(
        `Dictation model '${stt.label}' is not downloaded. Download it in Paseo Settings > Voice.`,
      );
    }
    // Kick off async model warmup immediately so recording audio buffers without waiting.
    void loadLocalRecognizer(stt).catch(() => undefined);
  }

  const id = crypto.randomUUID();
  const session: DictationSession = {
    id,
    stt,
    abortController: new AbortController(),
    subscribers: new Set(),
    lastEvent: null,
    closed: false,
    finishing: false,
    committedText: "",
    partialText: "",
    lastEmittedText: "",
    preRoll: Buffer.alloc(0),
    activePcm: Buffer.alloc(0),
    hasSpeech: false,
    speechMs: 0,
    silentMs: 0,
    noiseFloor: 0.006,
    lastDecodedBytes: 0,
    lastDecodeEndedAt: 0,
    decoding: false,
    pendingDecode: false,
    commitChain: Promise.resolve(),
    partialTimer: null,
  };
  sessions.set(id, session);
  touchSttIdleTimer();
  return {
    sessionId: id,
    label: stt.provider === "local" ? stt.label : `OpenAI · ${stt.model}`,
    provider: stt.provider,
  };
}

export async function pushDictationChunk({
  sessionId,
  pcmBase64,
}: {
  sessionId: string;
  seq: number;
  pcmBase64: string;
}): Promise<{ ok: boolean }> {
  const session = sessions.get(sessionId);
  if (!session || session.closed || session.finishing) return { ok: false };
  const chunk = Buffer.from(pcmBase64, "base64");
  if (chunk.length === 0) return { ok: true };

  const chunkMs = (chunk.length / BYTES_PER_SECOND) * 1000;
  const { peak, rms } = pcm16PeakAndRms(chunk);
  const speechThreshold = Math.max(0.011, session.noiseFloor * 2.6);
  const isSpeechChunk = peak >= SILENCE_PEAK_THRESHOLD && rms >= speechThreshold;

  if (!isSpeechChunk && !session.hasSpeech) {
    session.noiseFloor = session.noiseFloor * 0.9 + Math.min(rms, 0.03) * 0.1;
    const combinedPre = session.preRoll.length ? Buffer.concat([session.preRoll, chunk]) : chunk;
    session.preRoll =
      combinedPre.length > PRE_ROLL_MAX_BYTES
        ? combinedPre.subarray(combinedPre.length - PRE_ROLL_MAX_BYTES)
        : combinedPre;
    return { ok: true };
  }

  if (isSpeechChunk) {
    if (!session.hasSpeech) {
      session.hasSpeech = true;
      session.activePcm = session.preRoll.length ? Buffer.concat([session.preRoll, chunk]) : chunk;
      session.preRoll = Buffer.alloc(0);
    } else {
      session.activePcm = Buffer.concat([session.activePcm, chunk]);
    }
    session.speechMs += chunkMs;
    session.silentMs = 0;
  } else {
    // Trailing silence during an active utterance.
    session.activePcm = Buffer.concat([session.activePcm, chunk]);
    session.silentMs += chunkMs;
  }

  const activeMs = (session.activePcm.length / BYTES_PER_SECOND) * 1000;
  const maxActiveMs = session.stt.provider === "openai" ? MAX_ACTIVE_OPENAI_MS : MAX_ACTIVE_LOCAL_MS;

  if (
    (session.silentMs >= PAUSE_COMMIT_MS && session.speechMs >= MIN_SPEECH_TO_COMMIT_MS) ||
    activeMs >= maxActiveMs
  ) {
    commitActiveUtterance(session);
  } else {
    scheduleLocalPartialDecode(session);
  }

  return { ok: true };
}

export async function finishDictationSession({
  sessionId,
}: {
  sessionId: string;
}): Promise<{ text: string }> {
  const session = sessions.get(sessionId);
  if (!session) return { text: "" };
  session.finishing = true;
  if (session.partialTimer) {
    clearTimeout(session.partialTimer);
    session.partialTimer = null;
  }

  // Wait for any already-queued utterance commits first.
  await session.commitChain;

  if (session.hasSpeech && session.activePcm.length >= MIN_DECODE_BYTES) {
    const remaining = session.activePcm;
    session.activePcm = Buffer.alloc(0);
    try {
      const tailText = await decodePcmSegment(session.stt, remaining, session.abortController.signal);
      if (tailText) {
        session.committedText = joinTranscriptParts(session.committedText, tailText);
      } else if (session.partialText) {
        session.committedText = joinTranscriptParts(session.committedText, session.partialText);
      }
    } catch (error) {
      // Fall back to best live partial if final decode fails.
      if (session.partialText) {
        session.committedText = joinTranscriptParts(session.committedText, session.partialText);
      } else {
        cleanupSession(sessionId);
        throw error;
      }
    }
  } else if (session.partialText) {
    session.committedText = joinTranscriptParts(session.committedText, session.partialText);
  }

  const finalText = session.committedText.trim();
  emitEvent(session, { type: "final", text: finalText });
  cleanupSession(sessionId);
  return { text: finalText };
}

export async function cancelDictationSession({
  sessionId,
}: {
  sessionId: string;
}): Promise<{ ok: boolean }> {
  cleanupSession(sessionId);
  return { ok: true };
}

function cleanupSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;
  session.closed = true;
  if (session.partialTimer) {
    clearTimeout(session.partialTimer);
    session.partialTimer = null;
  }
  session.abortController.abort();
  session.subscribers.clear();
  sessions.delete(sessionId);
  touchSttIdleTimer();
}

export function subscribeDictationSession(
  sessionId: string,
  listener: (event: DictationEvent) => void,
): () => void {
  const session = sessions.get(sessionId);
  if (!session || session.closed) return () => {};
  session.subscribers.add(listener);
  if (session.lastEvent) {
    listener(session.lastEvent);
  }
  return () => {
    session.subscribers.delete(listener);
  };
}

export function disposeAllDictationSessions(): void {
  for (const id of Array.from(sessions.keys())) {
    cleanupSession(id);
  }
  disposeSttEngine();
}

// ---------- Single-file fallback (mobile ExpoAudio .m4a recordings) ----------

async function decodeFileToPcm16(inputPath: string): Promise<Buffer> {
  const outPath = `${inputPath}.wav`;
  try {
    if (process.platform === "darwin") {
      await execFileAsync("afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", inputPath, outPath]);
    } else {
      await execFileAsync("ffmpeg", ["-y", "-i", inputPath, "-ar", "16000", "-ac", "1", "-f", "wav", outPath]);
    }
    const wav = fs.readFileSync(outPath);
    // Locate "data" chunk inside the converted RIFF WAV file.
    let offset = 12;
    while (offset + 8 <= wav.length) {
      const id = wav.toString("ascii", offset, offset + 4);
      const size = wav.readUInt32LE(offset + 4);
      if (id === "data") {
        return wav.subarray(offset + 8, Math.min(wav.length, offset + 8 + size));
      }
      offset += 8 + size + (size % 2);
    }
    return wav.subarray(44);
  } finally {
    try {
      fs.unlinkSync(outPath);
    } catch {
      // Ignore cleanup error.
    }
  }
}

export async function transcribeAudioFile({
  base64,
  format,
  modelOverride,
}: {
  base64: string;
  format: "m4a" | "mp4" | "wav" | "webm";
  modelOverride?: string;
}): Promise<{ text: string }> {
  const stt = resolveSttConfig(modelOverride);
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length === 0) return { text: "" };

  if (stt.provider === "openai") {
    const mime =
      format === "wav" ? "audio/wav" : format === "webm" ? "audio/webm" : "audio/mp4";
    const text = await transcribeOpenAiBuffer(stt, bytes, `recording.${format}`, mime);
    return { text };
  }

  const tmpPath = path.join(os.tmpdir(), `vocally-${crypto.randomUUID()}.${format}`);
  fs.writeFileSync(tmpPath, bytes);
  try {
    const pcm16 =
      format === "wav" && bytes.length > 44
        ? bytes.subarray(44)
        : await decodeFileToPcm16(tmpPath);
    const handle = await loadLocalRecognizer(stt);
    const text = await handle.decodePcm16(pcm16);
    return { text };
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error.
    }
  }
}

const DICTATION_SETTINGS = "Open Paseo Settings > Voice > Dictation.";

export async function checkSttStatus(modelOverride?: string): Promise<SpeechEndpointStatus> {
  let stt: ResolvedSttConfig;
  try {
    stt = resolveSttConfig(modelOverride);
  } catch (error) {
    return {
      ok: false,
      label: "Unknown dictation model",
      provider: "unknown",
      problem: error instanceof Error ? error.message : "Paseo's dictation settings couldn't be read.",
      steps: [DICTATION_SETTINGS, "Choose Local or OpenAI and select a dictation model."],
    };
  }

  if (stt.provider === "openai") {
    if (stt.apiKey) {
      return { ok: true, label: `OpenAI · ${stt.model}`, provider: "openai", modelId: stt.model };
    }
    return {
      ok: false,
      label: `OpenAI · ${stt.model}`,
      provider: "openai",
      modelId: stt.model,
      problem: "OpenAI is selected for dictation, but no API key is saved.",
      steps: [DICTATION_SETTINGS, "Enter your OpenAI API key or switch Provider to Local."],
    };
  }

  const missing = requiredEngineFiles(stt.engine).filter(
    (name) => !fs.existsSync(path.join(stt.dir, name)),
  );
  if (missing.length) {
    return {
      ok: false,
      label: stt.label,
      provider: "local",
      modelId: stt.modelId,
      problem: `Selected dictation model (${stt.label}) is not downloaded.`,
      steps: [DICTATION_SETTINGS, `Download ${stt.label} or choose another downloaded model.`],
    };
  }

  const key = `${stt.dir}|${stt.modelId}|${stt.language ?? ""}`;
  if (sttEngineError?.key === key) {
    return {
      ok: false,
      label: stt.label,
      provider: "local",
      modelId: stt.modelId,
      problem: `${stt.label} couldn't be loaded: ${sttEngineError.message}`,
      steps: [DICTATION_SETTINGS, `Re-download ${stt.label} or pick a different model.`],
    };
  }

  return { ok: true, label: stt.label, provider: "local", modelId: stt.modelId };
}
