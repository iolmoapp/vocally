import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  DEFAULT_VOCALLY_CONFIG,
  VOCALLY_SETTINGS_ID,
  vocallyConfigSchema,
  vocallySettingsSub,
  voiceStatusRpc,
  type VocallyConfig,
  type VoiceDiagnostics,
} from "../shared/contracts";

export interface VocallyStoreSnapshot {
  readonly loaded: boolean;
  readonly saving: boolean;
  readonly error: string | null;
  readonly config: VocallyConfig;
  readonly diagnostics: VoiceDiagnostics | null;
  readonly iconUri: string | null;
}

export interface VocallyStore {
  getOwnServerId(): string | null;
  getSnapshot(): VocallyStoreSnapshot;
  subscribe(listener: () => void): () => void;
  updateConfig(mutator: (current: VocallyConfig) => VocallyConfig): Promise<void>;
  refreshDiagnostics(force?: boolean): Promise<VoiceDiagnostics | null>;
  setIconUri(uri: string | null): void;
  dispose(): void;
}

const DIAGNOSTICS_TTL_MS = 15_000;
const INITIAL_READ_RETRY_MS = 1_500;
const MAX_WRITE_RETRIES = 3;

let activeStore: VocallyStore | null = null;
const storeSwapListeners = new Set<() => void>();

export function setActiveVocallyStore(store: VocallyStore | null): void {
  activeStore = store;
  for (const listener of storeSwapListeners) listener();
}

export function getActiveVocallyStore(): VocallyStore | null {
  return activeStore;
}

const DEFAULT_SNAPSHOT: VocallyStoreSnapshot = {
  loaded: false,
  saving: false,
  error: null,
  config: DEFAULT_VOCALLY_CONFIG,
  diagnostics: null,
  iconUri: null,
};

export function useVocallyStoreSnapshot(): VocallyStoreSnapshot {
  return useSyncExternalStore(
    (listener) => {
      let innerUnsub = activeStore ? activeStore.subscribe(listener) : () => {};
      const onSwap = () => {
        innerUnsub();
        innerUnsub = activeStore ? activeStore.subscribe(listener) : () => {};
        listener();
      };
      storeSwapListeners.add(onSwap);
      return () => {
        storeSwapListeners.delete(onSwap);
        innerUnsub();
      };
    },
    () => activeStore?.getSnapshot() ?? DEFAULT_SNAPSHOT,
    () => DEFAULT_SNAPSHOT,
  );
}

// Live Paseo theme bridge populated by our zero-UI ChatFooterItem.
let liveTheme: PluginHostProps["theme"] | null = null;
const themeListeners = new Set<() => void>();

export function setLiveVocallyTheme(theme: PluginHostProps["theme"]): void {
  if (liveTheme === theme) return;
  liveTheme = theme;
  for (const listener of themeListeners) listener();
}

export function useLiveVocallyTheme(): PluginHostProps["theme"] | null {
  return useSyncExternalStore(
    (listener) => {
      themeListeners.add(listener);
      return () => themeListeners.delete(listener);
    },
    () => liveTheme,
    () => liveTheme,
  );
}

function sameConfig(a: VocallyConfig, b: VocallyConfig): boolean {
  return (
    a.hideVoiceModeButton === b.hideVoiceModeButton &&
    a.inlineDictation === b.inlineDictation &&
    a.readAloudEnabled === b.readAloudEnabled &&
    a.dictationModelOverride === b.dictationModelOverride
  );
}

export function createVocallyStore(client: PluginClientContext): VocallyStore {
  const rpc = settingsRpc(VOCALLY_SETTINGS_ID);
  const listeners = new Set<() => void>();
  let ownServerId: string | null = null;
  let revision: string | null = null;
  let disposed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let writeChain: Promise<void> = Promise.resolve();
  let diagnosticsCheckedAt = 0;
  let diagnosticsPending: Promise<VoiceDiagnostics | null> | null = null;

  let snapshot: VocallyStoreSnapshot = {
    loaded: false,
    saving: false,
    error: null,
    config: { ...DEFAULT_VOCALLY_CONFIG },
    diagnostics: null,
    iconUri: null,
  };

  function emit(patch: Partial<VocallyStoreSnapshot>): void {
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  }

  void client.paseo.hosts
    .list()
    .then((directory) => {
      ownServerId = directory.self.serverId;
    })
    .catch(() => undefined);

  async function readFromHost(allowRetry: boolean): Promise<void> {
    if (disposed) return;
    try {
      const res = await client.rpc(rpc.read, {});
      if (disposed) return;
      revision = res.revision;
      if (res.status === "ready") {
        const nextConfig = vocallyConfigSchema.parse(res.values);
        emit({ loaded: true, error: null, config: nextConfig });
      } else {
        emit({ loaded: true, error: res.error });
      }
    } catch (error) {
      if (disposed) return;
      emit({
        error: error instanceof Error ? error.message : "Failed to load Vocally settings",
      });
      if (allowRetry && retryTimer === null) {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          void readFromHost(false);
        }, INITIAL_READ_RETRY_MS);
      }
    }
  }

  async function persistMutation(
    mutator: (current: VocallyConfig) => VocallyConfig,
  ): Promise<void> {
    if (disposed) return;
    const optimistic = vocallyConfigSchema.parse(mutator(snapshot.config));
    if (!sameConfig(snapshot.config, optimistic)) {
      emit({ config: optimistic, saving: true, error: null });
    } else {
      emit({ saving: true, error: null });
    }

    for (let attempt = 0; attempt < MAX_WRITE_RETRIES; attempt += 1) {
      if (disposed) return;
      if (revision === null) {
        const readRes = await client.rpc(rpc.read, {});
        if (disposed) return;
        revision = readRes.revision;
        if (readRes.status === "ready") {
          const fresh = vocallyConfigSchema.parse(readRes.values);
          emit({ config: vocallyConfigSchema.parse(mutator(fresh)) });
        }
      }

      const writeRes = await client.rpc(rpc.write, {
        revision: revision!,
        values: snapshot.config as unknown as Record<string, never>,
      });
      if (disposed) return;

      if (writeRes.status === "saved") {
        revision = writeRes.revision;
        const saved = vocallyConfigSchema.parse(writeRes.values);
        emit({ config: saved, saving: false, error: null, loaded: true });
        return;
      }

      if (writeRes.status === "conflict") {
        const latest = await client.rpc(rpc.read, {});
        if (disposed) return;
        revision = latest.revision;
        const base =
          latest.status === "ready"
            ? vocallyConfigSchema.parse(latest.values)
            : { ...DEFAULT_VOCALLY_CONFIG };
        emit({ config: vocallyConfigSchema.parse(mutator(base)) });
        continue;
      }

      emit({ saving: false, error: writeRes.error });
      return;
    }

    emit({ saving: false, error: "Could not save Vocally settings after concurrent updates." });
  }

  function updateConfig(mutator: (current: VocallyConfig) => VocallyConfig): Promise<void> {
    const run = writeChain.then(
      () => persistMutation(mutator),
      () => persistMutation(mutator),
    );
    writeChain = run.catch(() => undefined);
    return run;
  }

  function refreshDiagnostics(force = false): Promise<VoiceDiagnostics | null> {
    if (disposed) return Promise.resolve(null);
    if (diagnosticsPending) return diagnosticsPending;
    if (!force && snapshot.diagnostics && Date.now() - diagnosticsCheckedAt < DIAGNOSTICS_TTL_MS) {
      return Promise.resolve(snapshot.diagnostics);
    }
    const pending = client
      .rpc(voiceStatusRpc, { modelOverride: snapshot.config.dictationModelOverride })
      .then((diag) => {
        if (!disposed) {
          diagnosticsCheckedAt = Date.now();
          emit({ diagnostics: diag });
        }
        return diag;
      })
      .catch(() => snapshot.diagnostics)
      .finally(() => {
        if (diagnosticsPending === pending) diagnosticsPending = null;
      });
    diagnosticsPending = pending;
    return pending;
  }

  void readFromHost(true);

  const stopSub = client.subscribe(
    vocallySettingsSub,
    {},
    (event) => {
      if (disposed) return;
      if (event.revision !== revision) {
        void readFromHost(false);
      }
    },
  );

  return {
    getOwnServerId: () => ownServerId,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    updateConfig,
    refreshDiagnostics,
    setIconUri(uri) {
      if (snapshot.iconUri === uri) return;
      emit({ iconUri: uri });
    },
    dispose() {
      disposed = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      stopSub();
      listeners.clear();
    },
  };
}
