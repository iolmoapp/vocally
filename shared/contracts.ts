import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const VOCALLY_SETTINGS_ID = "vocally";

export const vocallyConfigSchema = z.object({
  hideVoiceModeButton: z.boolean().catch(false),
  inlineDictation: z.boolean().catch(true),
  readAloudEnabled: z.boolean().catch(true),
  dictationModelOverride: z.string().catch("auto"),
});

export type VocallyConfig = z.output<typeof vocallyConfigSchema>;

export const DEFAULT_VOCALLY_CONFIG: Readonly<VocallyConfig> = {
  hideVoiceModeButton: false,
  inlineDictation: true,
  readAloudEnabled: true,
  dictationModelOverride: "auto",
};

export const vocallySettings = defineSettings({
  id: VOCALLY_SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: vocallyConfigSchema,
});

export const vocallySettingsSub = defineSubscription({
  name: "vocally.settings.changes",
  input: z.object({}),
  event: z.object({
    revision: z.string(),
  }),
});

export const speechEndpointStatusSchema = z.object({
  ok: z.boolean(),
  label: z.string(),
  provider: z.enum(["local", "openai", "unknown"]).optional(),
  modelId: z.string().optional(),
  problem: z.string().optional(),
  steps: z.array(z.string()).optional(),
});

export type SpeechEndpointStatus = z.output<typeof speechEndpointStatusSchema>;

export const localSttModelOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  downloaded: z.boolean(),
  fast: z.boolean(),
});

export type LocalSttModelOption = z.output<typeof localSttModelOptionSchema>;

export const voiceStatusRpc = defineRpc({
  name: "vocally.speech.status",
  input: z.object({
    modelOverride: z.string().optional(),
  }),
  output: z.object({
    tts: speechEndpointStatusSchema,
    stt: speechEndpointStatusSchema,
    voiceModeEnabled: z.boolean(),
    availableLocalSttModels: z.array(localSttModelOptionSchema),
  }),
});

export type VoiceDiagnostics = z.output<typeof voiceStatusRpc.output>;

export const synthesizeSpeechRpc = defineRpc({
  name: "vocally.speech.synthesize",
  input: z.object({
    text: z.string().min(1).max(2000),
    session: z.string().max(100).optional(),
  }),
  output: z.object({
    base64: z.string(),
    mimeType: z.string(),
    durationMs: z.number().optional(),
  }),
});

export const cancelSpeechRpc = defineRpc({
  name: "vocally.speech.cancel",
  input: z.object({
    session: z.string().max(100),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const dictationStartRpc = defineRpc({
  name: "vocally.dictation.start",
  input: z.object({
    modelOverride: z.string().optional(),
  }),
  output: z.object({
    sessionId: z.string(),
    label: z.string(),
    provider: z.enum(["local", "openai"]),
  }),
});

export const dictationChunkRpc = defineRpc({
  name: "vocally.dictation.chunk",
  input: z.object({
    sessionId: z.string().min(1).max(100),
    seq: z.number().int().min(0),
    pcmBase64: z.string().max(512_000),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const dictationFinishRpc = defineRpc({
  name: "vocally.dictation.finish",
  input: z.object({
    sessionId: z.string().min(1).max(100),
  }),
  output: z.object({
    text: z.string(),
  }),
});

export const dictationCancelRpc = defineRpc({
  name: "vocally.dictation.cancel",
  input: z.object({
    sessionId: z.string().min(1).max(100),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const dictationTranscribeFileRpc = defineRpc({
  name: "vocally.dictation.transcribe_file",
  input: z.object({
    base64: z.string().min(1).max(20_000_000),
    format: z.enum(["m4a", "mp4", "wav", "webm"]),
    modelOverride: z.string().optional(),
  }),
  output: z.object({
    text: z.string(),
  }),
});

export const dictationEventsSub = defineSubscription({
  name: "vocally.dictation.events",
  input: z.object({
    sessionId: z.string().min(1).max(100),
  }),
  event: z.discriminatedUnion("type", [
    z.object({
      type: z.literal("partial"),
      text: z.string(),
      committedText: z.string(),
      partialText: z.string(),
    }),
    z.object({
      type: z.literal("final"),
      text: z.string(),
    }),
    z.object({
      type: z.literal("error"),
      message: z.string(),
    }),
  ]),
});

export type DictationEvent = z.output<typeof dictationEventsSub.event>;

export const getListingAssetsRpc = defineRpc({
  name: "vocally.assets.get",
  input: z.object({}),
  output: z.object({
    iconUri: z.string().nullable(),
  }),
});
