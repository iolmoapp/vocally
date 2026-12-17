// The only client module that accesses browser/Electron Web Audio and MediaDevices APIs.
// On iOS and Android every export is a safe no-op / returns null.
import { Platform } from "react-native";

export interface WebPcmCaptureHandle {
  stop(): Promise<void>;
}

export interface WebPcmCaptureOptions {
  onChunk(pcmBase64: string): void;
  onVolume?(level: number): void;
  onError?(error: Error): void;
}

interface MediaTrackLike {
  stop(): void;
}

interface MediaStreamLike {
  getTracks(): MediaTrackLike[];
}

interface AudioProcessingEventLike {
  inputBuffer: {
    getChannelData(channel: number): Float32Array;
  };
}

interface ScriptProcessorNodeLike {
  onaudioprocess: ((event: AudioProcessingEventLike) => void) | null;
  connect(dest: unknown): void;
  disconnect(): void;
}

interface GainNodeLike {
  gain: { value: number };
  connect(dest: unknown): void;
  disconnect(): void;
}

interface MediaStreamSourceLike {
  connect(dest: unknown): void;
  disconnect(): void;
}

interface AudioContextLike {
  sampleRate: number;
  destination: unknown;
  createMediaStreamSource(stream: MediaStreamLike): MediaStreamSourceLike;
  createScriptProcessor(bufferSize: number, inputChannels: number, outputChannels: number): ScriptProcessorNodeLike;
  createGain(): GainNodeLike;
  close(): Promise<void>;
}

interface BrowserAudioEnv {
  AudioContext?: new () => AudioContextLike;
  webkitAudioContext?: new () => AudioContextLike;
  btoa?: (binary: string) => string;
  navigator?: {
    mediaDevices?: {
      getUserMedia(constraints: object): Promise<MediaStreamLike>;
    };
  };
}

const TARGET_SAMPLE_RATE = 16_000;
/** ~320ms of 16kHz mono PCM16 per emitted chunk for snappy live streaming with minimal RPC overhead. */
const CHUNK_SAMPLES = 5_120;

function resampleToPcm16(input: Float32Array, inputRate: number, outputRate: number): Int16Array {
  if (input.length === 0) return new Int16Array(0);
  if (inputRate === outputRate) {
    const out = new Int16Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = Math.max(-1, Math.min(1, input[i]!));
      out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
    }
    return out;
  }
  const ratio = inputRate / outputRate;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLength);
  for (let i = 0; i < outLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
    const s = Math.max(-1, Math.min(1, a + (b - a) * frac));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

function concatInt16(a: Int16Array, b: Int16Array): Int16Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const merged = new Int16Array(a.length + b.length);
  merged.set(a, 0);
  merged.set(b, a.length);
  return merged;
}

function int16ToBase64(samples: Int16Array, btoaFn: (binary: string) => string): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  let binary = "";
  const stride = 0x4000;
  for (let i = 0; i < bytes.length; i += stride) {
    const slice = bytes.subarray(i, Math.min(i + stride, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoaFn(binary);
}

/**
 * Starts live 16kHz mono PCM16 microphone capture on desktop (Electron) and web browsers.
 */
export async function startWebPcmCapture(
  options: WebPcmCaptureOptions,
): Promise<WebPcmCaptureHandle> {
  if (Platform.OS !== "web") {
    throw new Error("Web PCM capture is only available on desktop and web.");
  }
  const env = globalThis as unknown as BrowserAudioEnv;
  const mediaDevices = env.navigator?.mediaDevices;
  const AudioCtx = env.AudioContext ?? env.webkitAudioContext;
  const btoaFn = env.btoa;
  if (!mediaDevices?.getUserMedia || !AudioCtx || !btoaFn) {
    throw new Error("Browser microphone capture is unavailable in this environment.");
  }

  let stream: MediaStreamLike;
  try {
    stream = await mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        noiseSuppression: true,
        echoCancellation: true,
        autoGainControl: true,
      },
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    if (name === "NotAllowedError") {
      throw new Error("Microphone permission was denied.");
    }
    if (name === "NotFoundError") {
      throw new Error("No microphone was found.");
    }
    throw new Error(error instanceof Error ? error.message : "Could not access the microphone.");
  }

  const context = new AudioCtx();
  const source = context.createMediaStreamSource(stream);
  const processor = context.createScriptProcessor(4096, 1, 1);
  const gain = context.createGain();
  gain.gain.value = 0;

  let active = true;
  let pending: Int16Array<ArrayBufferLike> = new Int16Array(0);

  processor.onaudioprocess = (event) => {
    if (!active) return;
    const channel = event.inputBuffer.getChannelData(0);
    let sumSq = 0;
    for (let i = 0; i < channel.length; i += 1) {
      const s = channel[i]!;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, channel.length));
    options.onVolume?.(Math.min(1, Math.max(0, rms * 2.4)));

    const resampled = resampleToPcm16(channel, context.sampleRate, TARGET_SAMPLE_RATE);
    pending = concatInt16(pending, resampled);
    while (pending.length >= CHUNK_SAMPLES) {
      const piece = pending.slice(0, CHUNK_SAMPLES);
      pending = pending.slice(CHUNK_SAMPLES);
      options.onChunk(int16ToBase64(piece, btoaFn));
    }
  };

  source.connect(processor);
  processor.connect(gain);
  gain.connect(context.destination);

  let stopped = false;
  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      active = false;
      options.onVolume?.(0);
      try {
        processor.onaudioprocess = null;
        processor.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      try {
        source.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      try {
        gain.disconnect();
      } catch {
        // Ignore teardown errors.
      }
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore teardown errors.
        }
      }
      try {
        await context.close();
      } catch {
        // Ignore teardown errors.
      }
      if (pending.length > 0) {
        const tail = pending;
        pending = new Int16Array(0);
        options.onChunk(int16ToBase64(tail, btoaFn));
      }
    },
  };
}
