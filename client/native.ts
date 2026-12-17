import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import {
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Ref,
} from "react";
import { ActivityIndicator, Platform, Pressable, View } from "react-native";
import * as jsxRuntimeNs from "react/jsx-runtime";
import type { ComposerTextAdapter, DictationController } from "./dictation";
import type { ReadAloudPlayer } from "./player";
import { useLiveVocallyTheme, type VocallyStore } from "./store";

type JsxFn = (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown;

interface MutableJsxRuntime {
  jsx: JsxFn;
  jsxs: JsxFn;
  [key: symbol]: unknown;
}

export interface HostToastLike {
  show?: (message: string, options?: { variant?: string }) => void;
  error?: (message: string) => void;
}

export interface VocallyRuntimeHandler {
  getOwnServerId: () => string | null;
  store: VocallyStore;
  player: ReadAloudPlayer;
  dictation: DictationController;
}

interface PatchedRuntimeState {
  origJsx: JsxFn;
  origJsxs: JsxFn;
  handlers: Set<VocallyRuntimeHandler>;
}

interface WrappedSlotProps {
  __vocallyOrigType: unknown;
  __vocallyOrigFn: JsxFn;
  __vocallyProps: Record<string, unknown>;
}

interface AgentContextValue {
  agentId: string;
  serverId?: string;
  toast?: HostToastLike;
}

interface TurnContextValue {
  turnKey: string;
  getContent: () => string;
}

interface DraftAgentControlsLike {
  selectedProvider?: string | null;
  selectedMode?: string | null;
  selectedModel?: string | null;
  effectiveModelId?: string | null;
  selectedThinkingOptionId?: string | null;
  options?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
  isModelLoading?: boolean;
}

interface DraftContextValue {
  serverId: string;
  workspaceId: string;
  tabId: string;
  draftId: string;
  onCreated: (agent: unknown) => void;
}

interface DraftControlsContextValue {
  cwd: string;
  agentControls: DraftAgentControlsLike;
}

interface DaemonClientLike {
  isConnected?: boolean;
  getLastServerInfoMessage?: () => {
    capabilities?: {
      voice?: {
        voice?: { enabled?: boolean; reason?: string };
      };
    };
  } | null;
  createAgent?: (req: Record<string, unknown>) => Promise<{ id: string } & Record<string, unknown>>;
}

interface VoiceRuntimeLike {
  startVoice: (serverId: string, agentId: string) => Promise<void>;
  stopVoice: () => Promise<void>;
  isVoiceModeForAgent: (serverId: string, agentId: string) => boolean;
  toggleMute: () => void;
  isVoiceSwitching?: boolean;
}

interface MessageInputHandle {
  focus?: () => void;
  isFocused?: () => boolean;
  blur?: () => void;
  getText?: () => string;
  getInputSnapshot?: () => { text: string; selection: { start: number; end: number } };
  replaceText?: (text: string, selection?: { start: number; end: number }) => void;
  setSelection?: (selection: { start: number; end: number }) => void;
  runKeyboardAction?: (action: string) => boolean;
  getNativeElement?: () => unknown;
}

interface ComposerContextValue {
  composerId: string;
  serverId?: string;
  adapter: ComposerTextAdapter;
  handler: VocallyRuntimeHandler;
}

const PATCH_STATE_KEY = Symbol.for("vocally.jsxRuntimePatch.v2");
const HOVER_PREFETCH_MS = 250;

const VocallyAgentCtx = createContext<AgentContextValue | null>(null);
const VocallyTurnCtx = createContext<TurnContextValue | null>(null);
const VocallyDraftCtx = createContext<DraftContextValue | null>(null);
const VocallyDraftControlsCtx = createContext<DraftControlsContextValue | null>(null);
const VocallyComposerCtx = createContext<ComposerContextValue | null>(null);

const liveToastByAgent = new Map<string, HostToastLike>();
let latestKnownToast: HostToastLike | null = null;
let liveVoiceRuntime: VoiceRuntimeLike | null = null;

function isVoiceRuntimeObject(value: unknown): value is VoiceRuntimeLike {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.startVoice === "function" &&
    typeof v.stopVoice === "function" &&
    typeof v.isVoiceModeForAgent === "function" &&
    typeof v.toggleMute === "function"
  );
}

function parseHexRgb(color: string): [number, number, number] | null {
  const hex = color.trim();
  if (!hex.startsWith("#")) return null;
  const raw = hex.slice(1);
  if (raw.length === 3) {
    const r = Number.parseInt(raw[0]! + raw[0]!, 16);
    const g = Number.parseInt(raw[1]! + raw[1]!, 16);
    const b = Number.parseInt(raw[2]! + raw[2]!, 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  if (raw.length === 6) {
    const r = Number.parseInt(raw.slice(0, 2), 16);
    const g = Number.parseInt(raw.slice(2, 4), 16);
    const b = Number.parseInt(raw.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? null : [r, g, b];
  }
  return null;
}

/** Matches Paseo's `colors.surface3` disc fill on both dark and light themes. */
function resolveSurface3Color(colors: PluginHostProps["theme"]["colors"] | undefined): string {
  if (!colors) return "#3f3f46";
  const hostSurface3 = (colors as Record<string, string | undefined>).surface3;
  if (typeof hostSurface3 === "string" && hostSurface3.length > 0) {
    return hostSurface3;
  }
  const base = parseHexRgb(colors.surface2);
  const fg = parseHexRgb(colors.foreground);
  if (!base || !fg) return colors.surface2;
  const lum = (0.2126 * base[0] + 0.7152 * base[1] + 0.0722 * base[2]) / 255;
  const mix = lum < 0.5 ? 0.14 : 0.09;
  const r = Math.round(base[0] + (fg[0] - base[0]) * mix);
  const g = Math.round(base[1] + (fg[1] - base[1]) * mix);
  const b = Math.round(base[2] + (fg[2] - base[2]) * mix);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

function resolveMutableJsxRuntime(): MutableJsxRuntime | null {
  const candidates: MutableJsxRuntime[] = [];
  let cur: unknown = jsxRuntimeNs;
  for (let depth = 0; depth < 5 && cur && typeof cur === "object"; depth += 1) {
    const obj = cur as MutableJsxRuntime & { default?: unknown };
    if (typeof obj.jsx === "function" && typeof obj.jsxs === "function") {
      candidates.push(obj);
    }
    if (obj.default && obj.default !== cur) {
      cur = obj.default;
    } else {
      break;
    }
  }
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const candidate = candidates[i]!;
    const jsxDesc = Object.getOwnPropertyDescriptor(candidate, "jsx");
    const jsxsDesc = Object.getOwnPropertyDescriptor(candidate, "jsxs");
    if (
      jsxDesc &&
      jsxsDesc &&
      (jsxDesc.writable || jsxDesc.configurable) &&
      (jsxsDesc.writable || jsxsDesc.configurable)
    ) {
      return candidate;
    }
  }
  return null;
}

function pickHandler(
  handlers: Set<VocallyRuntimeHandler>,
  serverId: string | undefined,
): VocallyRuntimeHandler | null {
  let fallback: VocallyRuntimeHandler | null = null;
  for (const h of handlers) {
    const own = h.getOwnServerId();
    if (own && serverId && own === serverId) return h;
    if (!own || !serverId) fallback = h;
  }
  return fallback;
}

function isVocallyLocalPluginTileProps(props: Record<string, unknown>): boolean {
  if (props.name !== "Vocally" || props.icon) return false;
  if (props.size !== undefined && props.size !== "lg" && props.size !== "md") return false;
  for (const key of Object.keys(props)) {
    if (key !== "name" && key !== "size" && key !== "icon" && key !== "key") return false;
  }
  return true;
}

/**
 * Matches Paseo's `View style={Y.actions}` inside `AssistantTurnFooter`:
 * children = [TurnCopyButton | null, AssistantForkMenu | null, TurnMetricsButton | null].
 */
function isAssistantTurnActionsRow(props: Record<string, unknown>): boolean {
  if (!Array.isArray(props.children) || props.children.length !== 3) return false;
  const [c0, c1, c2] = props.children;
  let matched = 0;

  if (c0 !== null && c0 !== undefined && c0 !== false) {
    if (!isValidElement(c0)) return false;
    const p = c0.props as { getContent?: unknown } | null | undefined;
    if (typeof p?.getContent !== "function") return false;
    matched += 1;
  }
  if (c1 !== null && c1 !== undefined && c1 !== false) {
    if (!isValidElement(c1)) return false;
    const p = c1.props as { onFork?: unknown } | null | undefined;
    if (typeof p?.onFork !== "function") return false;
    matched += 1;
  }
  if (c2 !== null && c2 !== undefined && c2 !== false) {
    if (!isValidElement(c2)) return false;
    const p = c2.props as { metrics?: unknown } | null | undefined;
    if (!Array.isArray(p?.metrics)) return false;
    matched += 1;
  }

  return matched > 0;
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return;
  if (typeof ref === "function") {
    ref(value);
  } else if (typeof ref === "object" && "current" in ref) {
    (ref as { current: T | null }).current = value;
  }
}

function createVocallyRuntimeComponents(state: PatchedRuntimeState) {
  const { origJsx } = state;

  function VocallyAgentProvider(props: {
    agentId: string;
    serverId?: string;
    toast?: HostToastLike;
    children: unknown;
  }) {
    const { agentId, serverId, toast, children } = props;
    useEffect(() => {
      if (toast) {
        liveToastByAgent.set(agentId, toast);
        latestKnownToast = toast;
        if (liveToastByAgent.size > 100) {
          const oldest = liveToastByAgent.keys().next().value;
          if (oldest !== undefined) liveToastByAgent.delete(oldest);
        }
      }
    }, [agentId, toast]);

    const value = useMemo<AgentContextValue>(
      () => ({ agentId, serverId, toast }),
      [agentId, serverId, toast],
    );
    return origJsx(VocallyAgentCtx.Provider, { value, children });
  }

  function VocallyDraftProvider({
    __vocallyOrigType: OrigType,
    __vocallyOrigFn: origFn,
    __vocallyProps: props,
  }: WrappedSlotProps) {
    const value = useMemo<DraftContextValue>(
      () => ({
        serverId: String(props.serverId),
        workspaceId: String(props.workspaceId),
        tabId: String(props.tabId),
        draftId: String(props.draftId),
        onCreated: props.onCreated as (agent: unknown) => void,
      }),
      [props.serverId, props.workspaceId, props.tabId, props.draftId, props.onCreated],
    );
    return origJsx(VocallyDraftCtx.Provider, {
      value,
      children: origFn(OrigType, props),
    });
  }

  function VocallyDraftControlsProvider({
    __vocallyOrigType: OrigType,
    __vocallyOrigFn: origFn,
    __vocallyProps: props,
  }: WrappedSlotProps) {
    const draft = useContext(VocallyDraftCtx);
    const cwd = typeof props.cwd === "string" ? props.cwd : "";
    const agentControls = props.agentControls as DraftAgentControlsLike;
    const value = useMemo<DraftControlsContextValue | null>(
      () => (draft ? { cwd, agentControls } : null),
      [draft, cwd, agentControls],
    );
    const inner = origFn(OrigType, props);
    if (!value) return inner;
    return origJsx(VocallyDraftControlsCtx.Provider, { value, children: inner });
  }

  function VocallyDraftVoiceModeButton(props: {
    disabled: boolean;
    loading: boolean;
    onPress: () => void;
  }) {
    const theme = useLiveVocallyTheme();
    const [hovered, setHovered] = useState(false);
    const isTouch = Platform.OS !== "web";
    const discSize = isTouch ? 36 : 28;
    const iconSize = isTouch ? 20 : 16;
    const fgColor = theme?.colors.foreground ?? "#f4f4f5";
    const mutedColor = theme?.colors.foregroundMuted ?? "#a1a1aa";
    const discBg = resolveSurface3Color(theme?.colors);

    return origJsx(Pressable, {
      onPress: props.onPress,
      onHoverIn: () => setHovered(true),
      onHoverOut: () => setHovered(false),
      disabled: props.disabled || props.loading,
      accessibilityRole: "button",
      accessibilityLabel: "Enable Voice mode",
      testID: "vocally-draft-voice-mode-button",
      ...(Platform.OS === "web" ? { title: "Voice mode" } : {}),
      style: ({ pressed }: { pressed: boolean }) => ({
        width: discSize,
        height: discSize,
        borderRadius: discSize / 2,
        backgroundColor: discBg,
        alignItems: "center",
        justifyContent: "center",
        opacity: props.disabled || props.loading ? 0.5 : pressed ? 0.7 : 1,
      }),
      children: props.loading
        ? origJsx(ActivityIndicator, { size: "small", color: "#ffffff" })
        : origJsx(Icon, {
            name: "AudioLines",
            size: iconSize,
            color: hovered || isTouch ? fgColor : mutedColor,
          }),
    });
  }

  function VocallyReadAloudButton() {
    const agent = useContext(VocallyAgentCtx);
    const turn = useContext(VocallyTurnCtx);
    const theme = useLiveVocallyTheme();
    const [hovered, setHovered] = useState(false);
    const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const handler = pickHandler(state.handlers, agent?.serverId);
    const snapshot = useSyncExternalStore(
      useCallback(
        (listener) => (handler ? handler.store.subscribe(listener) : () => {}),
        [handler],
      ),
      () => handler?.store.getSnapshot() ?? null,
      () => null,
    );

    const turnKey = turn?.turnKey ?? "";
    const phase = useSyncExternalStore(
      useCallback(
        (listener) => (handler ? handler.player.subscribe(listener) : () => {}),
        [handler],
      ),
      () => (handler && turnKey ? handler.player.phase(turnKey) : "idle"),
      () => "idle" as const,
    );

    useEffect(() => {
      if (!handler || !snapshot?.config.readAloudEnabled) return;
      void handler.store.refreshDiagnostics(false);
    }, [handler, snapshot?.config.readAloudEnabled]);

    useEffect(
      () => () => {
        if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
      },
      [],
    );

    if (!handler || !turn || snapshot?.config.readAloudEnabled === false) {
      return null;
    }

    const ttsStatus = snapshot?.diagnostics?.tts ?? null;
    const broken = ttsStatus?.ok === false;
    const busy = phase !== "idle";

    const fgColor = theme?.colors.foreground ?? "#f4f4f5";
    const mutedColor = theme?.colors.foregroundMuted ?? "#8e939e";
    const dangerColor = theme?.colors.statusDanger ?? "#ef4444";

    const label = broken
      ? `Read aloud unavailable: ${ttsStatus?.problem ?? "Check Paseo Voice settings"}`
      : phase === "stopping"
        ? "Stopping read aloud"
        : busy
          ? "Stop reading"
          : "Read aloud";

    const iconName = broken
      ? "TriangleAlert"
      : phase === "loading"
        ? "LoaderCircle"
        : phase === "playing" || phase === "stopping"
          ? "Square"
          : "Volume2";

    const showToastError = (message: string) => {
      const toast =
        agent?.toast ??
        (agent?.agentId ? liveToastByAgent.get(agent.agentId) : null) ??
        latestKnownToast;
      toast?.error?.(message);
    };

    const handlePressIn = () => {
      if (broken || busy) return;
      const text = turn.getContent();
      if (text?.trim()) {
        handler.player.prefetch(turn.turnKey, text);
      }
    };

    const handlePress = () => {
      if (broken) {
        const hint = ttsStatus?.steps?.[0] ? ` ${ttsStatus.steps[0]}` : "";
        showToastError(`${ttsStatus?.problem ?? "Read aloud unavailable."}${hint}`);
        void handler.store.refreshDiagnostics(true);
        return;
      }
      if (busy) {
        handler.player.stop(turn.turnKey);
        return;
      }
      const text = turn.getContent();
      if (!text?.trim()) {
        showToastError("Nothing to read aloud in this reply.");
        return;
      }
      void handler.player.play(turn.turnKey, text, (error) => {
        void handler.store.refreshDiagnostics(true).then((diag) => {
          const problem = diag?.tts.ok === false ? diag.tts.problem : null;
          const msg =
            problem ??
            (error instanceof Error ? error.message : "Read aloud failed.");
          showToastError(msg);
        });
      });
    };

    const handleHoverIn = () => {
      setHovered(true);
      if (broken || busy || ttsStatus?.provider !== "local") return;
      hoverTimerRef.current = setTimeout(() => {
        const text = turn.getContent();
        if (text?.trim()) {
          handler.player.prefetch(turn.turnKey, text);
        }
      }, HOVER_PREFETCH_MS);
    };

    const handleHoverOut = () => {
      setHovered(false);
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    };

    return origJsx(Pressable, {
      onPressIn: handlePressIn,
      onPress: handlePress,
      onHoverIn: handleHoverIn,
      onHoverOut: handleHoverOut,
      disabled: phase === "stopping",
      accessibilityRole: "button",
      accessibilityLabel: label,
      accessibilityState: {
        busy: phase === "loading" || phase === "stopping",
        disabled: phase === "stopping",
      },
      hitSlop: 4,
      testID: "vocally-read-aloud-button",
      ...(Platform.OS === "web" ? { title: label } : {}),
      style: ({ pressed }: { pressed: boolean }) => ({
        width: 24,
        height: 24,
        borderRadius: 6,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: busy
          ? "rgba(161, 161, 170, 0.22)"
          : hovered
            ? "rgba(161, 161, 170, 0.14)"
            : "transparent",
        opacity: phase === "stopping" ? 0.4 : pressed ? 0.65 : 1,
      }),
      children: origJsx(Icon, {
        name: iconName,
        size: 14,
        color: broken ? dangerColor : busy || hovered ? fgColor : mutedColor,
      }),
    });
  }

  function VocallyAssistantTurnFooterWrapper({
    __vocallyOrigType: OrigType,
    __vocallyOrigFn: origFn,
    __vocallyProps: props,
  }: WrappedSlotProps) {
    const agent = useContext(VocallyAgentCtx);
    const instanceId = useId();
    const getContent =
      typeof props.getContent === "function" ? (props.getContent as () => string) : null;

    const completedAt = props.completedAt instanceof Date ? props.completedAt.getTime() : "";
    const durationMs = typeof props.durationMs === "number" ? props.durationMs : "";

    const turnValue = useMemo<TurnContextValue | null>(() => {
      if (!getContent) return null;
      const agentPart = agent?.agentId ?? "chat";
      const stableId = completedAt !== "" ? `${completedAt}:${durationMs}` : instanceId;
      return {
        turnKey: `${agentPart}:${stableId}`,
        getContent,
      };
    }, [agent?.agentId, completedAt, durationMs, instanceId, getContent]);

    const inner = origFn(OrigType, props);
    if (!turnValue) return inner;
    return origJsx(VocallyTurnCtx.Provider, { value: turnValue, children: inner });
  }

  function VocallyTurnActionsRowWrapper({
    __vocallyOrigType: OrigType,
    __vocallyOrigFn: origFn,
    __vocallyProps: props,
  }: WrappedSlotProps) {
    const turn = useContext(VocallyTurnCtx);
    if (!turn || !Array.isArray(props.children) || props.children.length !== 3) {
      return origFn(OrigType, props);
    }
    const [copySlot, forkSlot, metricsSlot] = props.children;
    // Order: [Copy, Fork (+ Forkly Context Start), Read Aloud speaker, Turn Metrics].
    return origFn(OrigType, {
      ...props,
      children: [
        copySlot,
        forkSlot,
        origJsx(VocallyReadAloudButton, {}, "vocally-read-aloud"),
        metricsSlot,
      ],
    });
  }

  function VocallyMessageInputWrapper({
    __vocallyOrigType: OrigType,
    __vocallyOrigFn: origFn,
    __vocallyProps: props,
  }: WrappedSlotProps) {
    const {
      ref: parentRef,
      voiceModeContent,
      onSubmit: origOnSubmit,
      onQueue: origOnQueue,
      onChangeText: origOnChangeText,
      value: controlledValue,
      ...rest
    } = props;

    const alreadyWrapped = useContext(VocallyComposerCtx);
    const draftCtx = useContext(VocallyDraftCtx);
    const draftControlsCtx = useContext(VocallyDraftControlsCtx);
    const composerId = useId();
    const innerRef = useRef<MessageInputHandle | null>(null);
    const latestValueRef = useRef(typeof controlledValue === "string" ? controlledValue : "");
    latestValueRef.current = typeof controlledValue === "string" ? controlledValue : "";
    const [startingDraftVoice, setStartingDraftVoice] = useState(false);
    const startingDraftVoiceRef = useRef(false);

    const serverId =
      typeof rest.voiceServerId === "string" && rest.voiceServerId ? rest.voiceServerId : undefined;
    const agentId =
      typeof rest.voiceAgentId === "string" && rest.voiceAgentId ? rest.voiceAgentId : undefined;
    const daemonClient =
      rest.client && typeof rest.client === "object"
        ? (rest.client as DaemonClientLike)
        : null;

    const handler = pickHandler(state.handlers, serverId);
    const snapshot = useSyncExternalStore(
      useCallback(
        (listener) => (handler ? handler.store.subscribe(listener) : () => {}),
        [handler],
      ),
      () => handler?.store.getSnapshot() ?? null,
      () => null,
    );

    useEffect(() => {
      if (!handler || !draftCtx) return;
      void handler.store.refreshDiagnostics(false);
    }, [handler, draftCtx]);

    const hideVoiceModeButton = snapshot?.config.hideVoiceModeButton === true;
    const inlineDictation = snapshot?.config.inlineDictation !== false;

    const serverVoiceCapability =
      daemonClient?.getLastServerInfoMessage?.()?.capabilities?.voice?.voice?.enabled;
    const hostVoiceModeEnabled =
      typeof serverVoiceCapability === "boolean"
        ? serverVoiceCapability
        : snapshot?.diagnostics?.voiceModeEnabled === true;

    const canOfferDraftVoice = Boolean(
      draftCtx &&
        draftControlsCtx &&
        voiceModeContent == null &&
        rest.inputMode !== "terminal" &&
        rest.readOnly !== true &&
        hostVoiceModeEnabled,
    );

    const showToastError = useCallback(
      (message: string) => {
        const toast = (agentId ? liveToastByAgent.get(agentId) : null) ?? latestKnownToast;
        toast?.error?.(message);
      },
      [agentId],
    );

    const startDraftVoiceMode = useCallback(async () => {
      if (startingDraftVoiceRef.current || !draftCtx || !draftControlsCtx) return;
      if (!daemonClient?.isConnected || typeof daemonClient.createAgent !== "function") {
        showToastError("Host is not connected.");
        return;
      }
      const voice = liveVoiceRuntime;
      if (!voice) {
        showToastError("Voice runtime is not ready yet.");
        return;
      }
      const controls = draftControlsCtx.agentControls;
      const provider =
        typeof controls.selectedProvider === "string" && controls.selectedProvider.trim()
          ? controls.selectedProvider.trim()
          : "";
      if (!provider) {
        showToastError("Select a model before starting Voice mode.");
        return;
      }
      if (!draftControlsCtx.cwd) {
        showToastError("Workspace directory is not ready yet.");
        return;
      }

      startingDraftVoiceRef.current = true;
      setStartingDraftVoice(true);
      try {
        const cfg: Record<string, unknown> = {
          provider,
          cwd: draftControlsCtx.cwd,
        };
        if (typeof controls.selectedMode === "string" && controls.selectedMode) {
          cfg.modeId = controls.selectedMode;
        }
        const modelId =
          typeof controls.effectiveModelId === "string" && controls.effectiveModelId
            ? controls.effectiveModelId
            : typeof controls.selectedModel === "string" && controls.selectedModel
              ? controls.selectedModel
              : null;
        if (modelId) cfg.model = modelId;
        if (
          typeof controls.selectedThinkingOptionId === "string" &&
          controls.selectedThinkingOptionId
        ) {
          cfg.thinkingOptionId = controls.selectedThinkingOptionId;
        }
        if (
          controls.options &&
          typeof controls.options === "object" &&
          Object.keys(controls.options).length > 0
        ) {
          cfg.providerOptions = controls.options;
        }

        const metadata =
          controls.metadata &&
          typeof controls.metadata === "object" &&
          Object.keys(controls.metadata).length > 0
            ? controls.metadata
            : undefined;

        const created = await daemonClient.createAgent({
          workspaceId: draftCtx.workspaceId,
          config: cfg,
          ...(metadata ? { metadata } : {}),
          idempotencyKey: `vocally-voice:${draftCtx.draftId}:${Date.now()}`,
        });

        draftCtx.onCreated(created);
        await voice.startVoice(draftCtx.serverId, created.id);
      } catch (error) {
        startingDraftVoiceRef.current = false;
        setStartingDraftVoice(false);
        showToastError(
          error instanceof Error ? error.message : "Failed to start Voice mode on new chat.",
        );
      }
    }, [draftCtx, draftControlsCtx, daemonClient, showToastError]);

    const adapter = useMemo<ComposerTextAdapter>(
      () => ({
        composerId,
        getInputSnapshot() {
          const snap = innerRef.current?.getInputSnapshot?.();
          if (snap) return snap;
          const text = innerRef.current?.getText?.() ?? latestValueRef.current;
          return { text, selection: { start: text.length, end: text.length } };
        },
        getText() {
          return innerRef.current?.getText?.() ?? latestValueRef.current;
        },
        replaceText(text, selection) {
          if (innerRef.current?.replaceText) {
            innerRef.current.replaceText(text, selection);
          } else if (typeof origOnChangeText === "function") {
            (origOnChangeText as (t: string) => void)(text);
          }
        },
        focus() {
          innerRef.current?.focus?.();
        },
        onError(message) {
          showToastError(message);
        },
      }),
      [composerId, origOnChangeText, showToastError],
    );

    useEffect(
      () => () => {
        handler?.dictation.stopIfComposer(composerId);
      },
      [handler, composerId],
    );

    const inlineDictationRef = useRef(inlineDictation);
    inlineDictationRef.current = inlineDictation;
    const handlerRef = useRef(handler);
    handlerRef.current = handler;
    const canOfferDraftVoiceRef = useRef(canOfferDraftVoice);
    canOfferDraftVoiceRef.current = canOfferDraftVoice;
    const startDraftVoiceRef = useRef(startDraftVoiceMode);
    startDraftVoiceRef.current = startDraftVoiceMode;

    // Proxy MessageInput's imperative handle so Cmd+D / Escape route to Vocally dictation and
    // Shift+Cmd+D starts Voice mode seamlessly on brand-new draft chats too.
    const handleInnerRef = useCallback(
      (instance: MessageInputHandle | null) => {
        innerRef.current = instance;
        if (!instance) {
          assignRef(parentRef as Ref<MessageInputHandle> | undefined, null);
          return;
        }
        const proxy: MessageInputHandle = {
          focus: () => instance.focus?.(),
          isFocused: () => instance.isFocused?.() ?? false,
          blur: () => instance.blur?.(),
          getText: () => instance.getText?.() ?? latestValueRef.current,
          getInputSnapshot: () =>
            instance.getInputSnapshot?.() ?? {
              text: latestValueRef.current,
              selection: {
                start: latestValueRef.current.length,
                end: latestValueRef.current.length,
              },
            },
          replaceText: (text, selection) => instance.replaceText?.(text, selection),
          setSelection: (selection) => instance.setSelection?.(selection),
          getNativeElement: () => instance.getNativeElement?.(),
          runKeyboardAction: (action: string) => {
            if (action === "voice-toggle" && canOfferDraftVoiceRef.current) {
              void startDraftVoiceRef.current();
              return true;
            }
            const h = handlerRef.current;
            if (h && inlineDictationRef.current) {
              if (action === "dictation-toggle") {
                void h.dictation.toggle(adapter);
                return true;
              }
              if (action === "dictation-cancel" && h.dictation.isActiveFor(composerId)) {
                void h.dictation.stop();
                return true;
              }
              if (action === "dictation-confirm" && h.dictation.isActiveFor(composerId)) {
                void h.dictation.stop();
                return false;
              }
            }
            return instance.runKeyboardAction ? instance.runKeyboardAction(action) : false;
          },
        };
        assignRef(parentRef as Ref<MessageInputHandle> | undefined, proxy);
      },
      [parentRef, adapter, composerId],
    );

    const wrappedOnSubmit = useMemo(() => {
      if (typeof origOnSubmit !== "function") return origOnSubmit;
      return (...args: unknown[]) => {
        if (handlerRef.current?.dictation.isActiveFor(composerId)) {
          void handlerRef.current.dictation.stop();
        }
        return (origOnSubmit as (...a: unknown[]) => unknown)(...args);
      };
    }, [origOnSubmit, composerId]);

    const wrappedOnQueue = useMemo(() => {
      if (typeof origOnQueue !== "function") return origOnQueue;
      return (...args: unknown[]) => {
        if (handlerRef.current?.dictation.isActiveFor(composerId)) {
          void handlerRef.current.dictation.stop();
        }
        return (origOnQueue as (...a: unknown[]) => unknown)(...args);
      };
    }, [origOnQueue, composerId]);

    const ctxValue = useMemo<ComposerContextValue | null>(
      () => (handler ? { composerId, serverId, adapter, handler } : null),
      [composerId, serverId, adapter, handler],
    );

    const draftVoiceButton = useMemo(() => {
      if (!canOfferDraftVoice || hideVoiceModeButton) return null;
      const isConnected = daemonClient?.isConnected !== false;
      const isModelLoading = draftControlsCtx?.agentControls.isModelLoading === true;
      return origJsx(VocallyDraftVoiceModeButton, {
        disabled: !isConnected || Boolean(rest.disabled) || isModelLoading,
        loading: startingDraftVoice,
        onPress: () => void startDraftVoiceMode(),
      });
    }, [
      canOfferDraftVoice,
      hideVoiceModeButton,
      daemonClient?.isConnected,
      rest.disabled,
      draftControlsCtx?.agentControls.isModelLoading,
      startingDraftVoice,
      startDraftVoiceMode,
    ]);

    if (alreadyWrapped) {
      return origFn(OrigType, props);
    }

    const effectiveVoiceModeContent = hideVoiceModeButton
      ? null
      : voiceModeContent ?? draftVoiceButton;

    const nextProps: Record<string, unknown> = {
      ...rest,
      ref: handleInnerRef,
      value: controlledValue,
      onChangeText: origOnChangeText,
      onSubmit: wrappedOnSubmit,
      ...(origOnQueue !== undefined ? { onQueue: wrappedOnQueue } : {}),
      voiceModeContent: effectiveVoiceModeContent,
    };

    const inner = origFn(OrigType, nextProps);
    if (!ctxValue) return inner;
    return origJsx(VocallyComposerCtx.Provider, { value: ctxValue, children: inner });
  }

  function VocallyMicButtonWrapper({
    __vocallyOrigType: OrigType,
    __vocallyOrigFn: origFn,
    __vocallyProps: props,
  }: WrappedSlotProps) {
    const {
      onVoicePress: origOnVoicePress,
      isDictationStartEnabled: origStartEnabled,
      voiceButtonAccessibilityLabel: origA11yLabel,
      renderVoiceButtonIcon: origRenderIcon,
      voiceTooltipText: origTooltipText,
      isRealtimeVoiceForCurrentAgent,
      ...rest
    } = props;

    const composerCtx = useContext(VocallyComposerCtx);
    const theme = useLiveVocallyTheme();
    const handler = composerCtx?.handler ?? null;

    const storeSnap = useSyncExternalStore(
      useCallback(
        (listener) => (handler ? handler.store.subscribe(listener) : () => {}),
        [handler],
      ),
      () => handler?.store.getSnapshot() ?? null,
      () => null,
    );

    const dictSnap = useSyncExternalStore(
      useCallback(
        (listener) => (handler ? handler.dictation.subscribe(listener) : () => {}),
        [handler],
      ),
      () => handler?.dictation.getSnapshot() ?? null,
      () => null,
    );

    const inlineDictation = storeSnap?.config.inlineDictation !== false;
    const isRealtime = isRealtimeVoiceForCurrentAgent === true;

    const isActiveHere = Boolean(
      composerCtx &&
        dictSnap?.activeComposerId === composerCtx.composerId &&
        dictSnap.phase !== "idle",
    );
    const phase = isActiveHere ? dictSnap!.phase : "idle";
    const volume = isActiveHere ? dictSnap!.volume : 0;

    const handlePress = useCallback(() => {
      if (!composerCtx || !handler || !inlineDictation || isRealtime) {
        if (typeof origOnVoicePress === "function") {
          (origOnVoicePress as () => void)();
        }
        return;
      }
      void handler.dictation.toggle(composerCtx.adapter);
    }, [composerCtx, handler, inlineDictation, isRealtime, origOnVoicePress]);

    const destructiveColor = theme?.colors.statusDanger ?? "#ef4444";
    const fgColor = theme?.colors.foreground ?? "#f4f4f5";
    const isTouch = Platform.OS !== "web";
    const discSize = isTouch ? 34 : 28;

    const renderIcon = useCallback(
      (renderState: unknown) => {
        if (!inlineDictation || isRealtime || phase === "idle") {
          return typeof origRenderIcon === "function"
            ? (origRenderIcon as (s: unknown) => unknown)(renderState)
            : null;
        }
        if (phase === "finalizing") {
          return origJsx(View, {
            style: {
              width: discSize,
              height: discSize,
              borderRadius: discSize / 2,
              alignItems: "center",
              justifyContent: "center",
            },
            children: origJsx(ActivityIndicator, { size: "small", color: fgColor }),
          });
        }
        const haloOpacity = Math.min(0.45, 0.14 + volume * 0.35);
        const haloSpread = Math.round(volume * 3);
        return origJsx(View, {
          style: {
            width: discSize,
            height: discSize,
            borderRadius: discSize / 2,
            backgroundColor: destructiveColor,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: haloSpread > 0 ? haloSpread : 0,
            borderColor: `rgba(239, 68, 68, ${haloOpacity.toFixed(2)})`,
          },
          children: origJsx(View, {
            style: {
              width: isTouch ? 12 : 10,
              height: isTouch ? 12 : 10,
              borderRadius: 2.5,
              backgroundColor: "#ffffff",
            },
          }),
        });
      },
      [
        inlineDictation,
        isRealtime,
        phase,
        volume,
        origRenderIcon,
        discSize,
        fgColor,
        destructiveColor,
        isTouch,
      ],
    );

    if (!composerCtx || !handler || !inlineDictation || isRealtime) {
      return origFn(OrigType, props);
    }

    const activeLabel =
      phase === "finalizing"
        ? "Transcribing…"
        : phase === "recording" || phase === "starting"
          ? "Stop dictation"
          : origTooltipText;

    return origFn(OrigType, {
      ...rest,
      onVoicePress: handlePress,
      isDictationStartEnabled: isActiveHere ? phase !== "finalizing" : Boolean(origStartEnabled),
      voiceButtonAccessibilityLabel: phase === "idle" ? origA11yLabel : activeLabel,
      renderVoiceButtonIcon: renderIcon,
      voiceTooltipText: activeLabel,
      isRealtimeVoiceForCurrentAgent,
    });
  }

  function VocallyPluginTileWrapper({
    __vocallyOrigType: OrigType,
    __vocallyOrigFn: origFn,
    __vocallyProps: props,
  }: WrappedSlotProps) {
    const handler = pickHandler(state.handlers, undefined);
    const iconUri = useSyncExternalStore(
      useCallback(
        (listener) => (handler ? handler.store.subscribe(listener) : () => {}),
        [handler],
      ),
      () => handler?.store.getSnapshot().iconUri ?? null,
      () => null,
    );
    return origFn(OrigType, iconUri ? { ...props, icon: iconUri } : props);
  }

  return {
    VocallyAgentProvider,
    VocallyDraftProvider,
    VocallyDraftControlsProvider,
    VocallyAssistantTurnFooterWrapper,
    VocallyTurnActionsRowWrapper,
    VocallyMessageInputWrapper,
    VocallyMicButtonWrapper,
    VocallyPluginTileWrapper,
  };
}

/**
 * Installs Vocally's cross-platform react/jsx-runtime hooks.
 * Wrappers receive private `{ __vocallyOrigType, __vocallyOrigFn, __vocallyProps }` payloads so
 * upstream plugins (such as Forkly) never double-wrap the same underlying component.
 */
export function installVocallyReactOverrides(
  handler: VocallyRuntimeHandler,
): (() => void) | null {
  const runtime = resolveMutableJsxRuntime();
  if (!runtime) return null;

  let state = runtime[PATCH_STATE_KEY] as PatchedRuntimeState | undefined;
  if (!state) {
    const origJsx = runtime.jsx;
    const origJsxs = runtime.jsxs;
    state = {
      origJsx,
      origJsxs,
      handlers: new Set(),
    };

    const {
      VocallyAgentProvider,
      VocallyDraftProvider,
      VocallyDraftControlsProvider,
      VocallyAssistantTurnFooterWrapper,
      VocallyTurnActionsRowWrapper,
      VocallyMessageInputWrapper,
      VocallyMicButtonWrapper,
      VocallyPluginTileWrapper,
    } = createVocallyRuntimeComponents(state);

    const wrapCall = (orig: JsxFn): JsxFn =>
      function vocallyJsx(type: unknown, props: Record<string, unknown>, key?: unknown): unknown {
        if (props && typeof props === "object" && state!.handlers.size > 0) {
          const resolvedKey = key !== undefined ? key : props.key;

          // 0a. Observe Paseo's live VoiceRuntime from VoiceProvider or MessageInput overlay props.
          if ("value" in props && isVoiceRuntimeObject(props.value)) {
            liveVoiceRuntime = props.value;
          } else if ("showRealtimeOverlay" in props && isVoiceRuntimeObject(props.voice)) {
            liveVoiceRuntime = props.voice;
          }

          // 0b. WorkspaceDraftComposer: capture workspaceId, draftId, and onCreated for brand-new chat Voice mode.
          if (
            typeof props.draftId === "string" &&
            typeof props.tabId === "string" &&
            typeof props.workspaceId === "string" &&
            typeof props.serverId === "string" &&
            typeof props.onCreated === "function" &&
            "editingSession" in props &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== VocallyDraftProvider
          ) {
            return origJsx(
              VocallyDraftProvider,
              { __vocallyOrigType: type, __vocallyOrigFn: orig, __vocallyProps: props },
              resolvedKey,
            );
          }

          // 0c. Composer inside WorkspaceDraftComposer: capture live cwd & selected draft agentControls.
          if (
            typeof props.agentId === "string" &&
            typeof props.workspaceId === "string" &&
            typeof props.cwd === "string" &&
            typeof props.onSubmitMessage === "function" &&
            props.agentControls &&
            typeof props.agentControls === "object" &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== VocallyDraftControlsProvider
          ) {
            return origJsx(
              VocallyDraftControlsProvider,
              { __vocallyOrigType: type, __vocallyOrigFn: orig, __vocallyProps: props },
              resolvedKey,
            );
          }

          // 1. AgentStreamView root: capture agentId, serverId, and host toast.
          if (
            props.streamItems !== undefined &&
            typeof props.agentId === "string" &&
            props.context &&
            typeof props.context === "object" &&
            type !== VocallyAgentProvider
          ) {
            const ctx = props.context as Record<string, unknown>;
            const serverId =
              typeof props.serverId === "string" && props.serverId
                ? props.serverId
                : typeof ctx.serverId === "string" && ctx.serverId
                  ? ctx.serverId
                  : undefined;
            const toast =
              props.toast && typeof props.toast === "object"
                ? (props.toast as HostToastLike)
                : undefined;
            const inner = orig(type, props);
            return origJsx(
              VocallyAgentProvider,
              { agentId: props.agentId, serverId, toast, children: inner },
              resolvedKey,
            );
          }

          // 2. AssistantTurnFooter: provide reply getContent + stable turn key.
          if (
            "completedAt" in props &&
            "durationMs" in props &&
            "metrics" in props &&
            "onFork" in props &&
            "getContent" in props &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== VocallyAssistantTurnFooterWrapper
          ) {
            return origJsx(
              VocallyAssistantTurnFooterWrapper,
              { __vocallyOrigType: type, __vocallyOrigFn: orig, __vocallyProps: props },
              resolvedKey,
            );
          }

          // 3. AssistantTurnFooter actions row -> place Read Aloud speaker between Context Start and Turn Metrics.
          if (
            isAssistantTurnActionsRow(props) &&
            typeof type !== "string" &&
            type !== VocallyTurnActionsRowWrapper
          ) {
            return origJsx(
              VocallyTurnActionsRowWrapper,
              { __vocallyOrigType: type, __vocallyOrigFn: orig, __vocallyProps: props },
              resolvedKey,
            );
          }

          // 4. MessageInput -> inline dictation controller + Voice Mode toggle + brand-new chat Voice Mode.
          if (
            typeof props.onSubmit === "function" &&
            typeof props.onChangeText === "function" &&
            "isReadyForDictation" in props &&
            "voiceModeContent" in props &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== VocallyMessageInputWrapper
          ) {
            return origJsx(
              VocallyMessageInputWrapper,
              { __vocallyOrigType: type, __vocallyOrigFn: orig, __vocallyProps: props },
              resolvedKey,
            );
          }

          // 5. Composer Mic button -> toggles Vocally inline live dictation instead of DictationOverlay.
          if (
            typeof props.onVoicePress === "function" &&
            "isDictationStartEnabled" in props &&
            "isRealtimeVoiceForCurrentAgent" in props &&
            "renderVoiceButtonIcon" in props &&
            "voiceButtonStyle" in props &&
            "voiceTooltipText" in props &&
            (typeof type === "function" || (typeof type === "object" && type !== null)) &&
            type !== VocallyMicButtonWrapper
          ) {
            return origJsx(
              VocallyMicButtonWrapper,
              { __vocallyOrigType: type, __vocallyOrigFn: orig, __vocallyProps: props },
              resolvedKey,
            );
          }

          // 6. Local PluginTile for Vocally in Settings -> Plugins.
          if (
            type !== VocallyPluginTileWrapper &&
            typeof type === "function" &&
            isVocallyLocalPluginTileProps(props)
          ) {
            return origJsx(
              VocallyPluginTileWrapper,
              { __vocallyOrigType: type, __vocallyOrigFn: orig, __vocallyProps: props },
              resolvedKey,
            );
          }
        }
        return orig(type, props, key);
      };

    try {
      runtime.jsx = wrapCall(origJsx);
      runtime.jsxs = wrapCall(origJsxs);
      runtime[PATCH_STATE_KEY] = state;
    } catch {
      runtime.jsx = origJsx;
      runtime.jsxs = origJsxs;
      return null;
    }
  }

  state.handlers.add(handler);
  return () => {
    state!.handlers.delete(handler);
    if (state!.handlers.size === 0 && runtime[PATCH_STATE_KEY] === state) {
      runtime.jsx = state!.origJsx;
      runtime.jsxs = state!.origJsxs;
      delete runtime[PATCH_STATE_KEY];
    }
  };
}
