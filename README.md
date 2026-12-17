# Vocally

Live in-composer dictation without the overlay pill, inline Read Aloud on assistant replies, and brand-new chat Voice mode with an optional button toggle for [Paseo](https://paseo.sh). Inspired by [paseo-read-aloud](https://github.com/average-crumb/paseo-read-aloud).

![Vocally Hero](assets/hero.png)

## Features

- **Live in-composer dictation (no overlay pill):** Clicking the composer microphone or pressing `⌘D` (`Ctrl+D`) records your voice directly in place without hiding the composer behind Paseo's white dictation pill. The mic turns into a red stop disc with a subtle live audio halo, and words stream straight into the input box at your cursor as you speak.
- **Preserves mid-dictation manual edits:** Type or correct words while recording and Vocally re-anchors cleanly at your caret so only newly spoken text is inserted. Clicking stop, pressing `⌘D`, pressing `Escape`, or submitting the prompt flushes any remaining words cleanly.
- **Inline Read Aloud in the turn footer:** Places a speaker button between Context Start and Turn metrics on every completed assistant reply — working on both historical and new turns without polluting the chat timeline. Cleans Markdown into natural speech, prefetches on hover/press-in, trims silence, and plays gapless short chunks for instant start and fast stop.
- **Voice mode on brand-new chats:** When Voice mode is enabled in Paseo, Vocally surfaces the Voice mode button (and enables `⇧⌘D` / `Ctrl+Shift+D`) on brand-new draft chats as well — automatically creating the chat in-place with your chosen provider, model, mode, and thinking settings and entering Paseo's native Voice mode immediately.
- **Optional Voice mode button toggle:** Keep Paseo's Voice mode feature and `⇧⌘D` shortcut 100% unchanged while toggling **Hide Voice mode button** on or off in **Settings → Plugins → Vocally** with instant cross-tab sync.
- **Fast local model override & live diagnostics:** Automatically follows Paseo's **Settings → Voice** configuration for both TTS and STT, lets you test your speaking voice directly in settings, and optionally select any downloaded local model (such as Parakeet v2/v3) for sub-second live streaming on CPU.

![Inline Read Aloud on Assistant Replies](assets/read-aloud.png)

![Voice Mode on Brand-New Chats & Button Toggle](assets/voice-mode.png)

![Vocally Settings & Supported Backends](assets/settings.png)

## Supported Speech Backends

| Capability | Local (`sherpa-onnx-node`) | Cloud / Custom API |
| --- | --- | --- |
| **Dictation (STT)** | Parakeet TDT v2 / v3 / Small / Ja, Whisper Turbo / Base / Tiny, SenseVoice, Dolphin, GigaAM | OpenAI & OpenAI-compatible `/audio/transcriptions` |
| **Read Aloud (TTS)** | Kokoro (EN / Multi-lang), Kitten Nano, Piper (US/UK EN, DE, FR, ES) | OpenAI & OpenAI-compatible `/audio/speech` (`mp3` with `wav` fallback) |
| **Voice Mode** | Uses Paseo's native Voice mode runtime unchanged | Uses Paseo's native Voice mode runtime unchanged |

## Platform Support

- **Desktop (macOS, Windows, Linux) & Web:** Full live 16 kHz PCM16 streaming dictation, inline Read Aloud, brand-new chat Voice mode, and live settings sync.
- **iOS & Android:** Inline Read Aloud, brand-new chat Voice mode, Voice mode button toggle, and native `ExpoAudio` dictation (inserts transcript into composer on stop).

## Requirements

- Paseo `>=0.21.6` (daemon & app)
- Speech models downloaded in **Paseo Settings → Voice** (or an OpenAI-compatible API key configured there)
- Zero extra runtime npm dependencies

## Installation

Install from the Paseo plugin marketplace:

```bash
paseo plugin add iolmoapp/vocally
```

Or directly from GitHub:

```bash
paseo plugin add git:iolmoapp/vocally
```

## Development

```bash
npm run typecheck
npm test
paseo plugin reload vocally
```

## License

MIT
