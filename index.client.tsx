import type { PluginChatFooterItemProps, PluginClientContext } from "@getpaseo/plugin/client";
import { useEffect } from "react";
import {
  cancelSpeechRpc,
  getListingAssetsRpc,
  synthesizeSpeechRpc,
} from "./shared/contracts";
import { createDictationController } from "./client/dictation";
import { installVocallyReactOverrides } from "./client/native";
import { createReadAloudPlayer } from "./client/player";
import { createVocallySettingsScreen } from "./client/settings-screen";
import {
  createVocallyStore,
  setActiveVocallyStore,
  setLiveVocallyTheme,
} from "./client/store";

function VocallyThemeBridge({ theme }: PluginChatFooterItemProps) {
  useEffect(() => {
    setLiveVocallyTheme(theme);
  }, [theme]);
  return null;
}

export default function contribute(client: PluginClientContext) {
  const cleanups: Array<() => void> = [];

  const store = createVocallyStore(client);
  setActiveVocallyStore(store);
  cleanups.push(() => {
    setActiveVocallyStore(null);
    store.dispose();
  });

  const player = createReadAloudPlayer({
    speak: (text, session) => client.rpc(synthesizeSpeechRpc, { text, session }),
    cancel: (session) => client.rpc(cancelSpeechRpc, { session }),
    playAudio: (audio) => client.playAudio(audio),
  });
  cleanups.push(() => player.stopAll());

  const dictation = createDictationController(client, store);
  cleanups.push(() => dictation.dispose());

  // Preload Vocally's icon so Settings -> Plugins replaces the placeholder "V" tile immediately.
  void client
    .rpc(getListingAssetsRpc, {})
    .then((assets) => {
      if (assets.iconUri) store.setIconUri(assets.iconUri);
    })
    .catch(() => undefined);

  const stopOverrides = installVocallyReactOverrides({
    getOwnServerId: () => store.getOwnServerId(),
    store,
    player,
    dictation,
  });
  if (stopOverrides) {
    cleanups.push(stopOverrides);
  }

  cleanups.push(
    client.addChatFooterItem({
      id: "vocally-theme-bridge",
      Component: VocallyThemeBridge,
    }),
  );

  cleanups.push(
    client.addSettingsScreen({
      id: "settings",
      title: "Vocally",
      icon: "AudioLines",
      Component: createVocallySettingsScreen(player),
    }),
  );

  cleanups.push(
    client.addCommandCenterItem({
      id: "vocally-open-settings",
      title: "Vocally: Voice & dictation settings",
      icon: "AudioLines",
      keywords: ["vocally", "voice", "dictation", "mic", "read aloud", "tts", "stt"],
      context: "global",
      onSelect({ openSettings }) {
        openSettings("settings");
      },
    }),
  );

  return () => {
    for (let i = cleanups.length - 1; i >= 0; i -= 1) {
      cleanups[i]!();
    }
  };
}
