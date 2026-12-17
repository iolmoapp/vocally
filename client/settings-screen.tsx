import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  Icon,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import type { ReadAloudPlayer } from "./player";
import { getActiveVocallyStore, useVocallyStoreSnapshot } from "./store";

const TEST_SPEECH_KEY = "vocally:settings-test";
const TEST_SPEECH_SAMPLE = "Vocally is ready. Assistant replies can be read aloud right from the turn footer.";

export function createVocallySettingsScreen(player: ReadAloudPlayer) {
  return function VocallySettingsScreen({ theme }: PluginSurfaceProps) {
    const store = getActiveVocallyStore();
    const snapshot = useVocallyStoreSnapshot();
    const toast = useToast();
    const testPhase = useSyncExternalStore(
      player.subscribe,
      () => player.phase(TEST_SPEECH_KEY),
      () => "idle" as const,
    );

    useEffect(() => {
      void store?.refreshDiagnostics(true);
    }, [store, snapshot.config.dictationModelOverride]);

    const { config, diagnostics, saving, error } = snapshot;
    const colors = theme.colors;

    const modelOptions = useMemo(() => {
      const items: Array<{ label: string; value: string }> = [
        {
          label: "Follow Paseo Settings (default)",
          value: "auto",
        },
      ];
      for (const model of diagnostics?.availableLocalSttModels ?? []) {
        if (!model.downloaded) continue;
        items.push({
          label: model.fast ? `${model.label} (Fast live streaming)` : model.label,
          value: model.id,
        });
      }
      if (
        config.dictationModelOverride !== "auto" &&
        !items.some((item) => item.value === config.dictationModelOverride)
      ) {
        items.push({
          label: `${config.dictationModelOverride} (not downloaded)`,
          value: config.dictationModelOverride,
        });
      }
      return items;
    }, [diagnostics?.availableLocalSttModels, config.dictationModelOverride]);

    const update = (patch: Partial<typeof config>) => {
      if (!store) return;
      void store.updateConfig((current) => ({ ...current, ...patch }));
    };

    const handleTestVoice = () => {
      if (testPhase !== "idle") {
        player.stop(TEST_SPEECH_KEY);
        return;
      }
      void player.play(TEST_SPEECH_KEY, TEST_SPEECH_SAMPLE, (err) => {
        toast.error(err instanceof Error ? err.message : "Could not play sample voice.");
      });
    };

    const renderStatusBadge = (ok: boolean | undefined, label: string | undefined) => {
      const dotColor =
        ok === undefined ? colors.foregroundMuted : ok ? colors.statusSuccess : colors.statusDanger;
      return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              width: 8,
              height: 8,
              borderRadius: 4,
              backgroundColor: dotColor,
            }}
          />
          <Text
            style={{
              color: colors.foreground,
              fontSize: theme.fontSize?.sm ?? 13,
              fontWeight: "500",
            }}
          >
            {label ?? "Checking…"}
          </Text>
        </View>
      );
    };

    return (
      <View style={{ gap: 16 }}>
        {error ? (
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: colors.statusDanger,
              backgroundColor: colors.surface1,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
            }}
          >
            <Icon name="TriangleAlert" size={16} color={colors.statusDanger} />
            <Text style={{ color: colors.foreground, fontSize: theme.fontSize?.sm ?? 13, flex: 1 }}>
              {error}
            </Text>
          </View>
        ) : null}

        <SettingsSection title="Composer">
          <SettingsCard>
            <SettingsSwitch
              label="Hide Voice mode button"
              hint="Hides the Voice mode button in the composer (including brand-new chats) while keeping Voice mode enabled via shortcut (⇧⌘D)."
              value={config.hideVoiceModeButton}
              disabled={saving}
              onValueChange={(value) => update({ hideVoiceModeButton: value })}
            />
            <SettingsSwitch
              label="Inline live dictation"
              hint="Clicking the microphone (or ⌘D) records your voice and streams transcribed text straight into the composer without showing Paseo's dictation overlay pill."
              value={config.inlineDictation}
              disabled={saving}
              onValueChange={(value) => update({ inlineDictation: value })}
            />
            <SettingsSelect
              label="Dictation model"
              hint="Defaults to your Paseo Settings > Voice > Dictation model. Parakeet models stream words significantly faster on CPU."
              value={config.dictationModelOverride}
              options={modelOptions}
              disabled={saving}
              onValueChange={(value) => update({ dictationModelOverride: value })}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Read aloud">
          <SettingsCard>
            <SettingsSwitch
              label="Show Read Aloud on replies"
              hint="Places the Read Aloud speaker button inline between Context Start and Turn metrics in every assistant turn footer."
              value={config.readAloudEnabled}
              disabled={saving}
              onValueChange={(value) => update({ readAloudEnabled: value })}
            />
            <SettingsAction
              label="Test speaking voice"
              hint="Plays a short sample using Paseo's configured speaking voice."
              actionLabel={testPhase === "idle" ? "Play sample" : "Stop"}
              disabled={diagnostics?.tts.ok === false}
              onPress={handleTestVoice}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="Voice engine status">
          <SettingsCard>
            <SettingsRow
              label="Dictation (STT)"
              hint={
                diagnostics?.stt.ok === false
                  ? diagnostics.stt.problem
                  : diagnostics?.stt.provider === "local" && diagnostics.stt.modelId?.includes("whisper")
                    ? "Local Whisper active. Switch to a downloaded Parakeet model above for faster live word-by-word updates."
                    : "Ready for live inline dictation."
              }
              error={diagnostics?.stt.ok === false ? diagnostics.stt.steps?.join(" ") ?? null : null}
            >
              {renderStatusBadge(diagnostics?.stt.ok, diagnostics?.stt.label)}
            </SettingsRow>
            <SettingsRow
              label="Speaking (TTS)"
              hint={
                diagnostics?.tts.ok === false
                  ? diagnostics.tts.problem
                  : "Ready for inline Read Aloud on assistant replies."
              }
              error={diagnostics?.tts.ok === false ? diagnostics.tts.steps?.join(" ") ?? null : null}
            >
              {renderStatusBadge(diagnostics?.tts.ok, diagnostics?.tts.label)}
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>
      </View>
    );
  };
}
