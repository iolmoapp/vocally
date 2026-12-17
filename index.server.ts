import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getListingAssets } from "./server/assets";
import {
  cancelDictationSession,
  checkSttStatus,
  disposeAllDictationSessions,
  finishDictationSession,
  pushDictationChunk,
  startDictationSession,
  subscribeDictationSession,
  transcribeAudioFile,
} from "./server/stt";
import { cancelTts, checkTtsStatus, disposeTtsEngine, synthesizeTts } from "./server/tts";
import { isVoiceModeEnabled, listLocalSttModels } from "./server/voices";
import {
  cancelSpeechRpc,
  dictationCancelRpc,
  dictationChunkRpc,
  dictationEventsSub,
  dictationFinishRpc,
  dictationStartRpc,
  dictationTranscribeFileRpc,
  getListingAssetsRpc,
  synthesizeSpeechRpc,
  vocallySettings,
  vocallySettingsSub,
  voiceStatusRpc,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(vocallySettings);
  const settingsListeners = new Set<(revision: string) => void>();

  const stopSettingsWatch = settings.subscribe((state) => {
    for (const notify of settingsListeners) {
      notify(state.revision);
    }
  });

  server.handle(vocallySettingsSub, (_input, { push, signal }) => {
    const notify = (revision: string) => {
      if (signal.aborted) return;
      void push({ revision }).catch(() => undefined);
    };
    settingsListeners.add(notify);
    const cleanup = () => {
      settingsListeners.delete(notify);
    };
    signal.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  });

  server.handle(getListingAssetsRpc, getListingAssets);

  server.handle(synthesizeSpeechRpc, synthesizeTts);
  server.handle(cancelSpeechRpc, cancelTts);

  server.handle(voiceStatusRpc, async ({ modelOverride }) => {
    let effectiveOverride = modelOverride;
    if (effectiveOverride === undefined) {
      const current = await settings.read().catch(() => null);
      if (current?.status === "ready") {
        effectiveOverride = current.values.dictationModelOverride;
      }
    }
    const [tts, stt] = await Promise.all([
      checkTtsStatus(),
      checkSttStatus(effectiveOverride),
    ]);
    return {
      tts,
      stt,
      voiceModeEnabled: isVoiceModeEnabled(),
      availableLocalSttModels: listLocalSttModels(),
    };
  });

  server.handle(dictationStartRpc, startDictationSession);
  server.handle(dictationChunkRpc, pushDictationChunk);
  server.handle(dictationFinishRpc, finishDictationSession);
  server.handle(dictationCancelRpc, cancelDictationSession);
  server.handle(dictationTranscribeFileRpc, transcribeAudioFile);

  server.handle(dictationEventsSub, ({ sessionId }, { push, signal }) => {
    const unsubscribe = subscribeDictationSession(sessionId, (event) => {
      if (signal.aborted) return;
      void push(event).catch(() => undefined);
    });
    const cleanup = () => {
      unsubscribe();
    };
    signal.addEventListener("abort", cleanup, { once: true });
    return cleanup;
  });

  return () => {
    stopSettingsWatch();
    settingsListeners.clear();
    disposeAllDictationSessions();
    disposeTtsEngine();
  };
}
