import type { PluginClientContext } from "@getpaseo/plugin/client";
import { Platform } from "react-native";
import {
  dictationCancelRpc,
  dictationChunkRpc,
  dictationEventsSub,
  dictationFinishRpc,
  dictationStartRpc,
  dictationTranscribeFileRpc,
} from "../shared/contracts";
import { composeDictationText } from "../shared/text";
import {
  isNativeRecorderAvailable,
  startNativeAudioRecording,
  type NativeRecordingHandle,
} from "./native-audio";
import type { VocallyStore } from "./store";
import { startWebPcmCapture, type WebPcmCaptureHandle } from "./web";

export type DictationPhase = "idle" | "starting" | "recording" | "finalizing";

export interface ComposerTextAdapter {
  composerId: string;
  getInputSnapshot(): { text: string; selection: { start: number; end: number } };
  getText(): string;
  replaceText(text: string, selection?: { start: number; end: number }): void;
  focus(): void;
  onError?(message: string): void;
}

export interface DictationSnapshot {
  readonly phase: DictationPhase;
  readonly activeComposerId: string | null;
  readonly volume: number;
}

interface ActiveDictationRun {
  composer: ComposerTextAdapter;
  mode: "web" | "native";
  sessionId: string | null;
  webCapture: WebPcmCaptureHandle | null;
  nativeCapture: NativeRecordingHandle | null;
  stopSub: (() => void) | null;
  seq: number;
  chunkChain: Promise<void>;
  prefix: string;
  suffix: string;
  lastAppliedText: string;
  /** Length of transcript prefix already locked in before a manual user edit. */
  anchoredTranscriptOffset: number;
  lastLiveTranscript: string;
  stopping: boolean;
  cancelled: boolean;
}

const IDLE_SNAPSHOT: DictationSnapshot = {
  phase: "idle",
  activeComposerId: null,
  volume: 0,
};

export function createDictationController(
  client: PluginClientContext,
  store: VocallyStore,
) {
  let snapshot: DictationSnapshot = IDLE_SNAPSHOT;
  let activeRun: ActiveDictationRun | null = null;
  const listeners = new Set<() => void>();

  function emit(next: DictationSnapshot): void {
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function applyTranscriptToComposer(run: ActiveDictationRun, fullTranscript: string): void {
    const prevFullLen = run.lastLiveTranscript.length;
    const cleanFull = fullTranscript.trim();
    run.lastLiveTranscript = cleanFull;

    const currentComposerText = run.composer.getText();
    if (currentComposerText !== run.lastAppliedText) {
      // The user manually edited the composer mid-dictation: re-anchor at current caret
      // so only newly spoken text after the previous transcript is inserted.
      const snap = run.composer.getInputSnapshot();
      const start = Math.max(0, Math.min(snap.selection.start, snap.text.length));
      const end = Math.max(start, Math.min(snap.selection.end, snap.text.length));
      run.prefix = snap.text.slice(0, start);
      run.suffix = snap.text.slice(end);
      run.anchoredTranscriptOffset = Math.min(prevFullLen, cleanFull.length);
      const delta = cleanFull.slice(run.anchoredTranscriptOffset).trim();
      if (!delta) {
        run.lastAppliedText = snap.text;
        return;
      }
    }

    const segmentToCompose =
      run.anchoredTranscriptOffset > 0
        ? cleanFull.slice(run.anchoredTranscriptOffset).trim()
        : cleanFull;

    const composed = composeDictationText(run.prefix, run.suffix, segmentToCompose);
    run.lastAppliedText = composed.text;
    run.composer.replaceText(composed.text, { start: composed.caret, end: composed.caret });
  }

  function markCommittedOffset(run: ActiveDictationRun, committedText: string): void {
    const currentText = run.composer.getText();
    if (currentText !== run.lastAppliedText) {
      run.anchoredTranscriptOffset = committedText.trim().length;
    }
  }

  async function start(composer: ComposerTextAdapter): Promise<void> {
    if (activeRun) {
      if (activeRun.composer.composerId === composer.composerId) {
        await stop();
        return;
      }
      await stop();
    }

    const snap = composer.getInputSnapshot();
    const startIdx = Math.max(0, Math.min(snap.selection.start, snap.text.length));
    const endIdx = Math.max(startIdx, Math.min(snap.selection.end, snap.text.length));

    const isWeb = Platform.OS === "web";
    if (!isWeb && !isNativeRecorderAvailable()) {
      composer.onError?.("Microphone capture is unavailable on this device.");
      return;
    }

    const run: ActiveDictationRun = {
      composer,
      mode: isWeb ? "web" : "native",
      sessionId: null,
      webCapture: null,
      nativeCapture: null,
      stopSub: null,
      seq: 0,
      chunkChain: Promise.resolve(),
      prefix: snap.text.slice(0, startIdx),
      suffix: snap.text.slice(endIdx),
      lastAppliedText: snap.text,
      anchoredTranscriptOffset: 0,
      lastLiveTranscript: "",
      stopping: false,
      cancelled: false,
    };

    activeRun = run;
    emit({ phase: "starting", activeComposerId: composer.composerId, volume: 0 });

    const modelOverride = store.getSnapshot().config.dictationModelOverride;

    try {
      if (isWeb) {
        const queuedPreStartChunks: string[] = [];

        const pushChunk = (pcmBase64: string) => {
          if (run.cancelled) return;
          if (!run.sessionId) {
            queuedPreStartChunks.push(pcmBase64);
            return;
          }
          const sid = run.sessionId;
          const seq = run.seq;
          run.seq += 1;
          run.chunkChain = run.chunkChain
            .then(() => client.rpc(dictationChunkRpc, { sessionId: sid, seq, pcmBase64 }))
            .then(() => undefined)
            .catch(() => undefined);
        };

        const [webCapture, started] = await Promise.all([
          startWebPcmCapture({
            onChunk: pushChunk,
            onVolume: (level) => {
              if (activeRun !== run || run.stopping || run.cancelled) return;
              if (Math.abs(snapshot.volume - level) >= 0.04) {
                emit({ phase: "recording", activeComposerId: composer.composerId, volume: level });
              }
            },
            onError: (err) => {
              composer.onError?.(err.message);
            },
          }),
          client.rpc(dictationStartRpc, { modelOverride }),
        ]);

        if (run.cancelled || activeRun !== run) {
          await webCapture.stop().catch(() => undefined);
          await client.rpc(dictationCancelRpc, { sessionId: started.sessionId }).catch(() => undefined);
          return;
        }

        run.webCapture = webCapture;
        run.sessionId = started.sessionId;

        run.stopSub = client.subscribe(
          dictationEventsSub,
          { sessionId: started.sessionId },
          (event) => {
            if (run.cancelled || activeRun !== run) return;
            if (event.type === "partial") {
              applyTranscriptToComposer(run, event.text);
              markCommittedOffset(run, event.committedText);
            } else if (event.type === "final") {
              if (event.text) {
                applyTranscriptToComposer(run, event.text);
              }
            } else if (event.type === "error") {
              composer.onError?.(event.message);
            }
          },
        );

        // Flush any PCM chunks recorded while the session was spinning up.
        for (const buffered of queuedPreStartChunks) {
          pushChunk(buffered);
        }
        queuedPreStartChunks.length = 0;

        emit({ phase: "recording", activeComposerId: composer.composerId, volume: 0 });
        composer.focus();
      } else {
        const nativeCapture = await startNativeAudioRecording((level) => {
          if (activeRun !== run || run.stopping || run.cancelled) return;
          if (Math.abs(snapshot.volume - level) >= 0.05) {
            emit({ phase: "recording", activeComposerId: composer.composerId, volume: level });
          }
        });
        if (run.cancelled || activeRun !== run) {
          await nativeCapture.cancel().catch(() => undefined);
          return;
        }
        run.nativeCapture = nativeCapture;
        emit({ phase: "recording", activeComposerId: composer.composerId, volume: 0 });
      }
    } catch (error) {
      if (activeRun === run) {
        activeRun = null;
        emit(IDLE_SNAPSHOT);
      }
      composer.onError?.(error instanceof Error ? error.message : "Could not start dictation.");
    }
  }

  async function stop(): Promise<void> {
    const run = activeRun;
    if (!run || run.stopping) return;
    run.stopping = true;
    emit({ phase: "finalizing", activeComposerId: run.composer.composerId, volume: 0 });

    try {
      if (run.mode === "web") {
        if (run.webCapture) {
          await run.webCapture.stop().catch(() => undefined);
          run.webCapture = null;
        }
        await run.chunkChain;
        if (run.sessionId) {
          const finalRes = await client.rpc(dictationFinishRpc, { sessionId: run.sessionId });
          if (finalRes.text) {
            applyTranscriptToComposer(run, finalRes.text);
          }
        }
      } else if (run.nativeCapture) {
        const recording = await run.nativeCapture.stop();
        run.nativeCapture = null;
        const modelOverride = store.getSnapshot().config.dictationModelOverride;
        const res = await client.rpc(dictationTranscribeFileRpc, {
          base64: recording.base64,
          format: recording.format,
          modelOverride,
        });
        if (res.text) {
          applyTranscriptToComposer(run, res.text);
        }
      }
    } catch (error) {
      run.composer.onError?.(error instanceof Error ? error.message : "Dictation failed.");
    } finally {
      run.stopSub?.();
      run.stopSub = null;
      if (activeRun === run) {
        activeRun = null;
        emit(IDLE_SNAPSHOT);
      }
    }
  }

  async function cancel(): Promise<void> {
    const run = activeRun;
    if (!run) return;
    run.cancelled = true;
    run.stopping = true;
    activeRun = null;
    emit(IDLE_SNAPSHOT);

    run.stopSub?.();
    run.stopSub = null;
    if (run.webCapture) {
      await run.webCapture.stop().catch(() => undefined);
      run.webCapture = null;
    }
    if (run.nativeCapture) {
      await run.nativeCapture.cancel().catch(() => undefined);
      run.nativeCapture = null;
    }
    if (run.sessionId) {
      await client.rpc(dictationCancelRpc, { sessionId: run.sessionId }).catch(() => undefined);
    }
  }

  async function toggle(composer: ComposerTextAdapter): Promise<void> {
    if (activeRun && activeRun.composer.composerId === composer.composerId) {
      await stop();
      return;
    }
    await start(composer);
  }

  function stopIfComposer(composerId: string): void {
    if (activeRun?.composer.composerId === composerId) {
      void stop();
    }
  }

  function isActiveFor(composerId: string): boolean {
    return snapshot.activeComposerId === composerId && snapshot.phase !== "idle";
  }

  return {
    start,
    stop,
    cancel,
    toggle,
    stopIfComposer,
    isActiveFor,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      void cancel();
      listeners.clear();
    },
  };
}

export type DictationController = ReturnType<typeof createDictationController>;
