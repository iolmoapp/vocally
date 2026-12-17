import { toChunks, toSpeech } from "../shared/text";

/**
 * Reads one assistant reply at a time with prefetching and gapless lookahead playback.
 * Free of React and Paseo imports so it stays unit-testable.
 */

export type ReadAloudPhase = "idle" | "loading" | "playing" | "stopping";
export type AudioData = { base64: string; mimeType: string; durationMs?: number };

export interface PlayerHost {
  speak(text: string, session: string): Promise<AudioData>;
  cancel(session: string): Promise<unknown>;
  playAudio(audio: AudioData): Promise<void>;
}

export const PLAYER_DEFAULTS = {
  lookahead: 2,
  handoffMs: 250,
};

type Run = { key: string; session: string; stopped: boolean };

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
const newSession = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 10);

export function createReadAloudPlayer(host: PlayerHost, options = PLAYER_DEFAULTS) {
  let current: { run: Run; phase: Exclude<ReadAloudPhase, "idle"> } | null = null;
  const listeners = new Set<() => void>();
  const warm = new Map<string, { session: string; first: Promise<AudioData | null> }>();

  function setPhase(run: Run, phase: ReadAloudPhase) {
    if (current && current.run !== run) return;
    current = phase === "idle" ? null : { run, phase };
    for (const listener of listeners) listener();
  }

  function stopRun(run: Run) {
    if (run.stopped) return;
    run.stopped = true;
    host.cancel(run.session).catch(() => undefined);
    if (current?.run === run) setPhase(run, "stopping");
  }

  function prefetch(key: string, text: string) {
    if (warm.has(key)) return;
    const first = toChunks(toSpeech(text))[0];
    if (!first) return;
    const session = newSession();
    warm.set(key, { session, first: host.speak(first, session).catch(() => null) });
    if (warm.size > 20) {
      const oldest = warm.keys().next().value;
      if (oldest !== undefined) warm.delete(oldest);
    }
  }

  async function play(key: string, text: string, onError: (error: unknown) => void) {
    if (current) stopRun(current.run);
    const cached = warm.get(key);
    warm.delete(key);

    const run: Run = { key, session: cached?.session ?? newSession(), stopped: false };
    current = { run, phase: "loading" };
    setPhase(run, "loading");

    const chunks = toChunks(toSpeech(text));
    if (chunks.length === 0) {
      run.stopped = true;
      setPhase(run, "idle");
      return;
    }

    const pending: Promise<AudioData>[] = [];
    const request = (index: number) => {
      if (index >= chunks.length || index in pending) return;
      const speak = () => host.speak(chunks[index]!, run.session);
      pending[index] =
        index === 0 && cached ? cached.first.then((audio) => audio ?? speak()) : speak();
      pending[index]!.catch(() => undefined);
    };

    let queued: Promise<void> = Promise.resolve();
    let handoff: Promise<void> = Promise.resolve();
    try {
      for (let index = 0; index < chunks.length; index += 1) {
        for (let ahead = 0; ahead <= options.lookahead; ahead += 1) request(index + ahead);
        const audio = await pending[index]!;
        if (run.stopped) break;
        await handoff;
        if (run.stopped) break;
        setPhase(run, "playing");
        const started = queued;
        const done = host.playAudio(audio).catch(() => {
          run.stopped = true;
        });
        queued = done;
        const duration = audio.durationMs;
        handoff =
          duration === undefined
            ? done
            : Promise.race([done, started.then(() => delay(duration - options.handoffMs))]);
      }
    } catch (error) {
      if (!run.stopped) onError(error);
    } finally {
      await queued;
      run.stopped = true;
      setPhase(run, "idle");
    }
  }

  return {
    play,
    prefetch,
    stop(key: string) {
      if (current?.run.key === key) stopRun(current.run);
    },
    stopAll() {
      if (current) stopRun(current.run);
    },
    phase(key: string): ReadAloudPhase {
      return current?.run.key === key ? current.phase : "idle";
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type ReadAloudPlayer = ReturnType<typeof createReadAloudPlayer>;
