// Native mobile audio recorder using Paseo's bundled ExpoAudio and FileSystem native modules.
import { Platform } from "react-native";

interface NativeRecorder {
  readonly uri: string | null;
  readonly isRecording: boolean;
  prepareToRecordAsync(options?: object): Promise<void>;
  record(options?: object): unknown;
  stop(): Promise<void>;
  getStatus(): { durationMillis: number; metering?: number };
  release(): void;
}

interface NativeAudioModule {
  AudioRecorder: new (options: object) => NativeRecorder;
  requestRecordingPermissionsAsync(): Promise<{ granted: boolean; status: string }>;
  setAudioModeAsync(mode: object): Promise<void>;
}

interface NativeFile {
  readonly exists: boolean;
  base64(): Promise<string>;
  delete(): void;
  validatePath(): void;
}

interface NativeFileSystemModule {
  FileSystemFile: new (uri: string) => NativeFile;
}

export interface NativeRecordingHandle {
  stop(): Promise<{ base64: string; format: "m4a" | "mp4" }>;
  cancel(): Promise<void>;
}

function findExpoModule<T>(name: string): T | null {
  const expo = (globalThis as { expo?: { modules?: Record<string, unknown> } }).expo;
  try {
    return (expo?.modules?.[name] as T | undefined) ?? null;
  } catch {
    return null;
  }
}

function levelFromDecibels(db: number): number {
  const normalized = (db + 60) / 55;
  return Math.max(0, Math.min(1, normalized));
}

export function isNativeRecorderAvailable(): boolean {
  if (Platform.OS === "web") return false;
  return Boolean(findExpoModule<NativeAudioModule>("ExpoAudio") && findExpoModule<NativeFileSystemModule>("FileSystem"));
}

export async function startNativeAudioRecording(
  onVolume?: (level: number) => void,
): Promise<NativeRecordingHandle> {
  const audio = findExpoModule<NativeAudioModule>("ExpoAudio");
  const fileSystem = findExpoModule<NativeFileSystemModule>("FileSystem");
  if (!audio || !fileSystem) {
    throw new Error("Native microphone module is unavailable.");
  }

  const permission = await audio.requestRecordingPermissionsAsync();
  if (!permission.granted) {
    throw new Error("Microphone permission was denied.");
  }

  await audio.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: true });

  const common = {
    extension: ".m4a",
    sampleRate: 16_000,
    numberOfChannels: 1,
    bitRate: 32_000,
    isMeteringEnabled: true,
  };
  const opts =
    Platform.OS === "ios"
      ? { ...common, outputFormat: "aac ", audioQuality: 127 }
      : { ...common, outputFormat: "mpeg4", audioEncoder: "aac" };

  const recorder = new audio.AudioRecorder(opts);
  await recorder.prepareToRecordAsync();
  recorder.record();

  const meter = setInterval(() => {
    const { metering } = recorder.getStatus();
    onVolume?.(metering === undefined ? 0 : levelFromDecibels(metering));
  }, 100);

  const finish = async (): Promise<string | null> => {
    clearInterval(meter);
    onVolume?.(0);
    if (recorder.isRecording) await recorder.stop();
    const uri = recorder.uri;
    recorder.release();
    await audio.setAudioModeAsync({ playsInSilentMode: true, allowsRecording: false });
    return uri;
  };

  return {
    async stop() {
      const uri = await finish();
      if (!uri) throw new Error("Recording produced no audio file.");
      const file = new fileSystem.FileSystemFile(uri);
      file.validatePath();
      if (!file.exists) throw new Error("Recorded audio file could not be found.");
      const base64 = await file.base64();
      file.delete();
      return { base64, format: "m4a" };
    },
    async cancel() {
      const uri = await finish().catch(() => null);
      if (uri) {
        try {
          const file = new fileSystem.FileSystemFile(uri);
          file.validatePath();
          if (file.exists) file.delete();
        } catch {
          // Ignore cleanup error.
        }
      }
    },
  };
}
