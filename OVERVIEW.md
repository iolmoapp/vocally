Vocally upgrades voice input, Voice mode access, and spoken assistant replies in Paseo without covering the composer or adding extra rows to the chat timeline.

## Live in-composer dictation

When you click the composer microphone button or press Cmd+D (Ctrl+D on Windows and Linux), Vocally records your voice without opening Paseo's full-composer dictation overlay pill. The microphone button turns into a red stop disc with a live volume halo, and transcribed text streams directly into the composer at your current cursor or selection as you speak.

- Preserves manual edits: if you type or fix a word in the composer while dictation is active, Vocally re-anchors at your cursor and appends only newly spoken text.
- Clean stop and submit: clicking the stop disc, pressing Cmd+D (Ctrl+D), pressing Escape, or submitting the prompt stops recording cleanly and flushes any remaining spoken words into the composer.
- Native Voice mode mute unaffected: while Paseo's realtime Voice mode is active on the current chat, the microphone button continues acting as Paseo's Voice mode mute toggle.

## Inline Read Aloud on assistant replies

Inspired by `paseo-read-aloud`, Vocally adds a speaker button directly inside each completed assistant turn footer, placed between Context Start and Turn metrics (or after Copy and Fork when metrics are absent). It works on both newly completed and historical replies without appending extra timeline items.

- Natural Markdown speech: strips code blocks, links, emoji, and Markdown formatting while keeping identifiers such as `snake_case`.
- Fast start and quick stop: prefetches the opening chunk on hover (for local voices) or press-in, synthesizes short sentence chunks with lookahead queueing and silence trimming, and cancels queued chunks immediately when stopped.
- Single active reader: only one reply speaks at a time across tabs, and playback continues if you scroll the turn out of view.

## Voice mode on brand-new chats and button toggle

When Voice mode is enabled in Paseo, Vocally also makes the Voice mode button and Shift+Cmd+D (Ctrl+Shift+D) shortcut available on brand-new draft chats before the first message is sent. Triggering Voice mode on a brand-new chat creates the agent using your currently selected provider, model, mode, thinking level, and provider options, switches the tab in place, and starts Paseo's native Voice mode.

In Settings > Plugins > Vocally, the Hide Voice mode button toggle lets you remove the Voice mode button from existing and brand-new composers while leaving Voice mode itself and its keyboard shortcut unchanged.

## Setup

No extra accounts, external binaries, or runtime npm dependencies are required on desktop hosts. Requires Paseo 0.21.6 or later on both the daemon and app.

1. Configure your preferred speaking (TTS) and dictation (STT) provider and models in Paseo Settings > Voice.
2. Open Settings > Plugins > Vocally (or run Vocally: Voice & dictation settings from the Command Center) to configure toggles, test your speaking voice, or optionally pick any downloaded local STT model (such as Parakeet v2 or v3) for faster live streaming without changing Paseo's Voice mode settings.
3. Supported platforms: Desktop (macOS, Windows, Linux) and Web stream 16 kHz mono PCM audio for live word-by-word transcription. iOS and Android record with Paseo's bundled native audio module and insert the transcript on stop.

## Settings, data access, and limitations

Settings are saved per host under Paseo's plugin settings (`Hide Voice mode button`, `Inline live dictation`, `Show Read Aloud on replies`, and `Dictation model`) and sync live across open tabs via a plugin subscription.

To resolve the voice and dictation models you already configured in Paseo, the server reads `$PASEO_HOME/config.json` (and Paseo's bundled speech model catalog when present) and inspects downloaded local speech model directories under `$PASEO_HOME/models/local-speech` (or your configured `providers.local.modelsDir`). Vocally never downloads or installs models or software on its own.

- Local speech processing: when local TTS or STT is selected, audio synthesis and speech recognition run entirely on the daemon machine using Paseo's bundled native `sherpa-onnx-node` runtime. The local STT recognizer automatically unloads after 15 minutes of inactivity to release memory.
- OpenAI or compatible endpoints: when OpenAI TTS or STT is configured in Paseo Settings > Voice, Vocally sends only the reply text chunks (for Read Aloud) or recorded speech audio (for dictation) to the endpoint and API key saved in your Paseo voice configuration.
- Mobile audio decoding: when an iOS or Android client sends a recorded `.m4a` clip to a daemon configured with local STT, the server writes a temporary file to the OS temp directory, decodes it to 16 kHz mono WAV via `afconvert` (macOS) or `ffmpeg` (Linux and Windows), and deletes both temporary files immediately after decoding.
- UI integration: inline turn footer placement, composer microphone interception, brand-new chat Voice mode launching, and Voice mode button hiding rely on Paseo's internal component props and shared `react/jsx-runtime`. If a future Paseo release changes those internals, Paseo falls back cleanly to its default UI.
