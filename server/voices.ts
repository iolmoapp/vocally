/// <reference types="node" />
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalSttModelOption } from "../shared/contracts";

/**
 * Resolves Paseo's configured TTS and dictation STT providers in Paseo's exact precedence order:
 * environment variables -> ~/.paseo/config.json -> Paseo's live model catalog -> built-in defaults.
 */

export type TtsEngineFamily = "kokoro" | "kitten" | "vits";

export interface TtsEngine {
  family: TtsEngineFamily;
  model: string;
  voices?: string;
  tokens: string;
  dataDir?: string;
  lexicons?: string[];
  dictDir?: string;
  ruleFsts?: string[];
}

export type SttEngine =
  | { family: "transducer"; encoder: string; decoder: string; joiner: string; tokens: string }
  | { family: "whisper"; encoder: string; decoder: string; tokens: string }
  | { family: "sense_voice"; model: string; tokens: string }
  | { family: "dolphin"; model: string; tokens: string }
  | { family: "nemo_ctc"; model: string; tokens: string };

interface TtsVoiceSpec {
  label: string;
  extractedDir: string;
  engine: TtsEngine;
}

interface SttModelSpec {
  label: string;
  extractedDir: string;
  engine: SttEngine;
}

export type ResolvedTtsVoice =
  | {
      provider: "local";
      modelId: string;
      label: string;
      dir: string;
      engine: TtsEngine;
      speakerId: number;
      speed: number;
    }
  | {
      provider: "openai";
      apiKey?: string;
      endpoint: string;
      model: string;
      voice: string;
    };

export type ResolvedSttConfig =
  | {
      provider: "local";
      modelId: string;
      label: string;
      dir: string;
      engine: SttEngine;
      language?: string;
    }
  | {
      provider: "openai";
      apiKey?: string;
      endpoint: string;
      model: string;
      language?: string;
    };

const DEFAULT_LOCAL_TTS_MODEL = "kokoro-en-v0_19";
const DEFAULT_LOCAL_STT_MODEL = "parakeet-tdt-0.6b-v2-int8";

function piper(extractedDir: string, voice: string, label: string): TtsVoiceSpec {
  return {
    label,
    extractedDir,
    engine: { family: "vits", model: `${voice}.onnx`, tokens: "tokens.txt", dataDir: "espeak-ng-data" },
  };
}

function whisperSpec(tag: string, label: string): SttModelSpec {
  return {
    label,
    extractedDir: `sherpa-onnx-whisper-${tag}`,
    engine: {
      family: "whisper",
      encoder: `${tag}-encoder.int8.onnx`,
      decoder: `${tag}-decoder.int8.onnx`,
      tokens: `${tag}-tokens.txt`,
    },
  };
}

const PARAKEET_INT8_ENGINE: SttEngine = {
  family: "transducer",
  encoder: "encoder.int8.onnx",
  decoder: "decoder.int8.onnx",
  joiner: "joiner.int8.onnx",
  tokens: "tokens.txt",
};

const BUILT_IN_TTS_CATALOG: Record<string, TtsVoiceSpec> = {
  "kokoro-en-v0_19": {
    label: "Kokoro (English)",
    extractedDir: "kokoro-en-v0_19",
    engine: {
      family: "kokoro",
      model: "model.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
    },
  },
  "kokoro-int8-en-v0_19": {
    label: "Kokoro Lite (English)",
    extractedDir: "kokoro-int8-en-v0_19",
    engine: {
      family: "kokoro",
      model: "model.int8.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
    },
  },
  "kokoro-int8-multi-lang-v1_1": {
    label: "Kokoro (Chinese and English)",
    extractedDir: "kokoro-int8-multi-lang-v1_1",
    engine: {
      family: "kokoro",
      model: "model.int8.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
      lexicons: ["lexicon-us-en.txt", "lexicon-zh.txt"],
      dictDir: "dict",
      ruleFsts: ["date-zh.fst", "phone-zh.fst", "number-zh.fst"],
    },
  },
  "kitten-nano-en-v0_2-fp16": {
    label: "Kitten Nano (English)",
    extractedDir: "kitten-nano-en-v0_2-fp16",
    engine: {
      family: "kitten",
      model: "model.fp16.onnx",
      voices: "voices.bin",
      tokens: "tokens.txt",
      dataDir: "espeak-ng-data",
    },
  },
  "piper-en-us-libritts-r": piper("vits-piper-en_US-libritts_r-medium-int8", "en_US-libritts_r-medium", "Piper LibriTTS (US English)"),
  "piper-en-gb-alba": piper("vits-piper-en_GB-alba-medium-int8", "en_GB-alba-medium", "Piper Alba (British English)"),
  "piper-de-thorsten": piper("vits-piper-de_DE-thorsten-medium-int8", "de_DE-thorsten-medium", "Piper Thorsten (German)"),
  "piper-fr-siwis": piper("vits-piper-fr_FR-siwis-medium-int8", "fr_FR-siwis-medium", "Piper Siwis (French)"),
  "piper-es-davefx": piper("vits-piper-es_ES-davefx-medium-int8", "es_ES-davefx-medium", "Piper Davefx (Spanish)"),
};

const BUILT_IN_STT_CATALOG: Record<string, SttModelSpec> = {
  "parakeet-tdt-0.6b-v2-int8": {
    label: "Parakeet v2 (English)",
    extractedDir: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8",
    engine: PARAKEET_INT8_ENGINE,
  },
  "parakeet-tdt-110m-en-int8": {
    label: "Parakeet Small (English)",
    extractedDir: "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8",
    engine: PARAKEET_INT8_ENGINE,
  },
  "parakeet-tdt-0.6b-v3-int8": {
    label: "Parakeet v3 (25 EU languages)",
    extractedDir: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    engine: PARAKEET_INT8_ENGINE,
  },
  "whisper-tiny-en": whisperSpec("tiny.en", "Whisper Tiny (English)"),
  "whisper-base": whisperSpec("base", "Whisper Base"),
  "whisper-turbo": whisperSpec("turbo", "Whisper Turbo"),
  "sense-voice-int8": {
    label: "SenseVoice",
    extractedDir: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09",
    engine: { family: "sense_voice", model: "model.int8.onnx", tokens: "tokens.txt" },
  },
  "dolphin-base-int8": {
    label: "Dolphin",
    extractedDir: "sherpa-onnx-dolphin-base-ctc-multi-lang-int8-2025-04-02",
    engine: { family: "dolphin", model: "model.int8.onnx", tokens: "tokens.txt" },
  },
  "giga-am-v3-ru": {
    label: "GigaAM v3 (Russian)",
    extractedDir: "sherpa-onnx-nemo-transducer-punct-giga-am-v3-russian-2025-12-16",
    engine: {
      family: "transducer",
      encoder: "encoder.int8.onnx",
      decoder: "decoder.onnx",
      joiner: "joiner.onnx",
      tokens: "tokens.txt",
    },
  },
  "parakeet-tdt-ctc-0.6b-ja-int8": {
    label: "Parakeet (Japanese)",
    extractedDir: "sherpa-onnx-nemo-parakeet-tdt_ctc-0.6b-ja-35000-int8",
    engine: { family: "nemo_ctc", model: "model.int8.onnx", tokens: "tokens.txt" },
  },
};

type LiveCatalogEntry = {
  kind?: string;
  label?: string;
  extractedDir?: string;
  engine?: unknown;
};

type LiveCatalog = {
  SHERPA_ONNX_MODEL_CATALOG?: Record<string, LiveCatalogEntry>;
  DEFAULT_LOCAL_TTS_MODEL?: string;
  DEFAULT_LOCAL_STT_MODEL?: string;
};

let liveCatalog: LiveCatalog | null | undefined;

/** Reads Paseo's bundled model catalog directly so newly shipped voices/models work automatically. */
function readLiveCatalog(): LiveCatalog | null {
  if (liveCatalog !== undefined) return liveCatalog;
  liveCatalog = null;
  try {
    const entry = process.argv[1] ?? "";
    const file = path.resolve(path.dirname(entry), "../speech/providers/local/sherpa/model-catalog.js");
    if (entry.includes(`${path.sep}@getpaseo${path.sep}server${path.sep}`) && fs.existsSync(file)) {
      liveCatalog = require(file) as LiveCatalog;
    }
  } catch {
    liveCatalog = null;
  }
  return liveCatalog;
}

export function paseoHome(): string {
  const configured = process.env.PASEO_HOME?.trim();
  return configured ? path.resolve(configured) : path.join(os.homedir(), ".paseo");
}

export type DaemonConfig = {
  features?: {
    dictation?: {
      enabled?: unknown;
      stt?: Record<string, unknown>;
    };
    voiceMode?: {
      enabled?: unknown;
      tts?: Record<string, unknown>;
      stt?: Record<string, unknown>;
    };
  };
  providers?: {
    local?: { modelsDir?: unknown };
    openai?: { apiKey?: unknown; baseUrl?: unknown };
  };
  plugins?: Record<string, { path?: unknown; enabled?: unknown; directory?: unknown; source?: unknown } | undefined>;
};

export function readDaemonConfig(): DaemonConfig {
  try {
    return JSON.parse(fs.readFileSync(path.join(paseoHome(), "config.json"), "utf8")) as DaemonConfig;
  } catch {
    return {};
  }
}

function first(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

export function localModelsDir(
  env: NodeJS.ProcessEnv = process.env,
  config: DaemonConfig = readDaemonConfig(),
): string {
  return (
    first(env.PASEO_LOCAL_MODELS_DIR, config.providers?.local?.modelsDir) ??
    path.join(paseoHome(), "models", "local-speech")
  );
}

export function requiredEngineFiles(engine: TtsEngine | SttEngine): string[] {
  return Object.entries(engine).flatMap(([key, value]) =>
    key === "family" ? [] : typeof value === "string" ? [value] : Array.isArray(value) ? value : [],
  );
}

function lookupTtsVoice(modelId: string): TtsVoiceSpec | undefined {
  const live = readLiveCatalog()?.SHERPA_ONNX_MODEL_CATALOG?.[modelId];
  if (live?.kind === "tts" && live.extractedDir && live.engine) {
    return {
      label: live.label ?? modelId,
      extractedDir: live.extractedDir,
      engine: live.engine as TtsEngine,
    };
  }
  return BUILT_IN_TTS_CATALOG[modelId];
}

function lookupSttModel(modelId: string): SttModelSpec | undefined {
  const live = readLiveCatalog()?.SHERPA_ONNX_MODEL_CATALOG?.[modelId];
  if (live?.kind === "stt-offline" && live.extractedDir && live.engine) {
    return {
      label: live.label ?? modelId,
      extractedDir: live.extractedDir,
      engine: live.engine as SttEngine,
    };
  }
  return BUILT_IN_STT_CATALOG[modelId];
}

export function resolveTtsVoice(
  env: NodeJS.ProcessEnv = process.env,
  config: DaemonConfig = readDaemonConfig(),
): ResolvedTtsVoice {
  const tts = config.features?.voiceMode?.tts ?? {};
  const provider = (first(env.PASEO_VOICE_TTS_PROVIDER, tts.provider) ?? "local").toLowerCase();

  if (provider === "openai") {
    const openai = tts.provider === "openai" ? tts : {};
    const baseUrl =
      first(openai.baseUrl, config.providers?.openai?.baseUrl, env.OPENAI_TTS_BASE_URL, env.OPENAI_BASE_URL) ??
      "https://api.openai.com/v1";
    return {
      provider: "openai",
      apiKey: first(openai.apiKey, config.providers?.openai?.apiKey, env.OPENAI_TTS_API_KEY, env.OPENAI_API_KEY),
      endpoint: baseUrl.replace(/\/+$/, "") + "/audio/speech",
      model: first(env.TTS_MODEL, openai.model) ?? "tts-1",
      voice: first(env.TTS_VOICE, openai.voice) ?? "alloy",
    };
  }
  if (provider !== "local") {
    throw new Error(`Paseo's text-to-speech provider '${provider}' isn't supported by Vocally.`);
  }

  const local = tts.provider === "local" ? tts : {};
  const defaultModel = readLiveCatalog()?.DEFAULT_LOCAL_TTS_MODEL ?? DEFAULT_LOCAL_TTS_MODEL;
  const modelId = (first(env.PASEO_VOICE_LOCAL_TTS_MODEL, local.model) ?? defaultModel).toLowerCase();
  const spec = lookupTtsVoice(modelId);
  if (!spec) {
    throw new Error(`Paseo's voice '${modelId}' isn't recognized by Vocally.`);
  }
  const modelsDir = localModelsDir(env, config);
  const speakerId = Number(first(env.PASEO_VOICE_LOCAL_TTS_SPEAKER_ID, local.speakerId) ?? 0);
  const speed = Number(first(env.PASEO_VOICE_LOCAL_TTS_SPEED, local.speed) ?? 1);
  return {
    provider: "local",
    modelId,
    label: spec.label,
    dir: path.join(modelsDir, spec.extractedDir),
    engine: spec.engine,
    speakerId: Number.isInteger(speakerId) ? speakerId : 0,
    speed: Number.isFinite(speed) && speed > 0 ? speed : 1,
  };
}

export function resolveSttConfig(
  modelOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
  config: DaemonConfig = readDaemonConfig(),
): ResolvedSttConfig {
  const override = modelOverride?.trim();
  const modelsDir = localModelsDir(env, config);

  // Explicit local model override from Vocally settings takes precedence over Paseo's dictation model.
  if (override && override !== "auto") {
    const spec = lookupSttModel(override.toLowerCase());
    if (!spec) {
      throw new Error(`Dictation model '${override}' isn't recognized by Vocally.`);
    }
    return {
      provider: "local",
      modelId: override.toLowerCase(),
      label: spec.label,
      dir: path.join(modelsDir, spec.extractedDir),
      engine: spec.engine,
    };
  }

  const dictationStt = config.features?.dictation?.stt ?? {};
  const voiceStt = config.features?.voiceMode?.stt ?? {};
  const provider = (
    first(env.PASEO_DICTATION_STT_PROVIDER, dictationStt.provider, voiceStt.provider) ?? "local"
  ).toLowerCase();

  if (provider === "openai") {
    const openai = dictationStt.provider === "openai" ? dictationStt : voiceStt.provider === "openai" ? voiceStt : {};
    const baseUrl =
      first(openai.baseUrl, config.providers?.openai?.baseUrl, env.OPENAI_STT_BASE_URL, env.OPENAI_BASE_URL) ??
      "https://api.openai.com/v1";
    return {
      provider: "openai",
      apiKey: first(openai.apiKey, config.providers?.openai?.apiKey, env.OPENAI_STT_API_KEY, env.OPENAI_API_KEY),
      endpoint: baseUrl.replace(/\/+$/, "") + "/audio/transcriptions",
      model: first(env.PASEO_DICTATION_STT_MODEL, env.STT_MODEL, openai.model) ?? "whisper-1",
      language: first(env.PASEO_DICTATION_LANGUAGE, openai.language),
    };
  }

  if (provider !== "local") {
    throw new Error(`Paseo's dictation provider '${provider}' isn't supported by Vocally.`);
  }

  const local = dictationStt.provider === "local" ? dictationStt : voiceStt.provider === "local" ? voiceStt : {};
  const defaultModel = readLiveCatalog()?.DEFAULT_LOCAL_STT_MODEL ?? DEFAULT_LOCAL_STT_MODEL;
  const modelId = (
    first(env.PASEO_DICTATION_LOCAL_STT_MODEL, env.PASEO_VOICE_LOCAL_STT_MODEL, local.model) ?? defaultModel
  ).toLowerCase();
  const spec = lookupSttModel(modelId);
  if (!spec) {
    throw new Error(`Paseo's dictation model '${modelId}' isn't recognized by Vocally.`);
  }
  return {
    provider: "local",
    modelId,
    label: spec.label,
    dir: path.join(modelsDir, spec.extractedDir),
    engine: spec.engine,
    language: first(env.PASEO_DICTATION_LANGUAGE, local.language),
  };
}

/** Lists all known local STT models and flags which ones are downloaded and fast for live streaming. */
export function listLocalSttModels(
  env: NodeJS.ProcessEnv = process.env,
  config: DaemonConfig = readDaemonConfig(),
): LocalSttModelOption[] {
  const modelsDir = localModelsDir(env, config);
  const catalog: Record<string, SttModelSpec> = { ...BUILT_IN_STT_CATALOG };
  const live = readLiveCatalog()?.SHERPA_ONNX_MODEL_CATALOG;
  if (live) {
    for (const [id, entry] of Object.entries(live)) {
      if (entry.kind === "stt-offline" && entry.extractedDir && entry.engine) {
        catalog[id] = {
          label: entry.label ?? id,
          extractedDir: entry.extractedDir,
          engine: entry.engine as SttEngine,
        };
      }
    }
  }

  const options: LocalSttModelOption[] = [];
  for (const [id, spec] of Object.entries(catalog)) {
    const dir = path.join(modelsDir, spec.extractedDir);
    const downloaded = requiredEngineFiles(spec.engine).every((name) => fs.existsSync(path.join(dir, name)));
    const fast = spec.engine.family !== "whisper";
    options.push({ id, label: spec.label, downloaded, fast });
  }
  options.sort((a, b) => {
    if (a.downloaded !== b.downloaded) return a.downloaded ? -1 : 1;
    if (a.fast !== b.fast) return a.fast ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
  return options;
}

export function isVoiceModeEnabled(
  env: NodeJS.ProcessEnv = process.env,
  config: DaemonConfig = readDaemonConfig(),
): boolean {
  const candidates = [env.PASEO_VOICE_MODE_ENABLED, config.features?.voiceMode?.enabled];
  for (const raw of candidates) {
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "string") {
      const lower = raw.trim().toLowerCase();
      if (["1", "true", "yes", "y", "on"].includes(lower)) return true;
      if (["0", "false", "no", "n", "off"].includes(lower)) return false;
    }
  }
  return false;
}

/** Wraps raw 16-bit mono PCM bytes in a RIFF WAV header. */
export function encodeWavFromPcm16(pcm16: Buffer, sampleRate = 16000): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm16.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm16.length, 40);
  return Buffer.concat([header, pcm16]);
}
