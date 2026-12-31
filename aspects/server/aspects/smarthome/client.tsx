import { Clipboard } from "@ark-ui/react/clipboard";
import { Collapsible } from "@ark-ui/react/collapsible";
import { Dialog } from "@ark-ui/react/dialog";
import { Field } from "@ark-ui/react/field";
import { Portal } from "@ark-ui/react/portal";
import { ScrollArea } from "@ark-ui/react/scroll-area";
import { SegmentGroup } from "@ark-ui/react/segment-group";
import { createListCollection, Select } from "@ark-ui/react/select";
import { Slider } from "@ark-ui/react/slider";
import { Switch } from "@ark-ui/react/switch";
import { Tabs } from "@ark-ui/react/tabs";
import { createToaster, Toast, Toaster } from "@ark-ui/react/toast";
import { ToggleGroup } from "@ark-ui/react/toggle-group";
import { type FormEvent, type JSX, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  type Actor,
  type AnyActorLogic,
  createActor,
  setup,
  type SnapshotFrom,
  type StateNodeJSON,
  types,
} from "xstate";
import type {
  ContextFieldSchema,
  ControlPreset,
  ControlSpec,
  ControlSyncError,
  DiscoveredDevice,
  LiveStateSnapshot,
  MachineKind,
  MachineView,
  Suggestion,
  WorldClock,
} from "./server.ts";

// ============================================================================
// 1. Pure Client XState Machines, Starters & Projection Logic (Testable in Deno)
// ============================================================================

export type StreamState = "connecting" | "live" | "reconnecting";

export interface EventSourceLike {
  readonly readyState: number;
  addEventListener: (type: string, listener: (ev: Event) => void) => void;
  close: () => void;
}

export interface EventStreamOptions {
  readonly url: string;
  readonly onOpen: () => void;
  readonly onMessage: (data: string) => void;
  readonly onError: () => void;
  readonly createSource?: (url: string) => EventSourceLike;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly now?: () => number;
  readonly retryBaseMs?: number;
  readonly retryMaxMs?: number;
  readonly staleMs?: number;
  readonly wakeStaleMs?: number;
}

export interface EventStreamController {
  readonly reconnectNow: () => void;
  readonly wake: () => void;
  readonly dispose: () => void;
}

const EVENT_SOURCE_OPEN = 1;
const DEFAULT_STREAM_RETRY_BASE_MS = 1_000;
const DEFAULT_STREAM_RETRY_MAX_MS = 15_000;
const DEFAULT_STREAM_STALE_MS = 45_000;
const DEFAULT_STREAM_WAKE_STALE_MS = 35_000;

export const startEventStream = (options: EventStreamOptions): EventStreamController => {
  const createSource = options.createSource ?? ((url: string): EventSourceLike => new EventSource(url));
  const setTimer = options.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const now = options.now ?? ((): number => Date.now());
  const retryBaseMs = options.retryBaseMs ?? DEFAULT_STREAM_RETRY_BASE_MS;
  const retryMaxMs = options.retryMaxMs ?? DEFAULT_STREAM_RETRY_MAX_MS;
  const staleMs = options.staleMs ?? DEFAULT_STREAM_STALE_MS;
  const wakeStaleMs = options.wakeStaleMs ?? DEFAULT_STREAM_WAKE_STALE_MS;

  let disposed = false;
  let es: EventSourceLike | undefined;
  let retryTimer: unknown;
  let staleTimer: unknown;
  let attempt = 0;
  let live = false;
  let lastActivity = now();

  const clearTimers = (): void => {
    if (retryTimer !== undefined) {
      clearTimer(retryTimer);
      retryTimer = undefined;
    }
    if (staleTimer !== undefined) {
      clearTimer(staleTimer);
      staleTimer = undefined;
    }
  };

  const teardown = (): void => {
    if (es === undefined) return;
    const prev = es;
    es = undefined;
    live = false;
    prev.close();
  };

  const scheduleReconnect = (): void => {
    if (disposed || retryTimer !== undefined) return;
    const delay = Math.min(retryBaseMs * (2 ** attempt), retryMaxMs);
    attempt += 1;
    retryTimer = setTimer(() => {
      retryTimer = undefined;
      open();
    }, delay);
  };

  const armWatchdog = (): void => {
    if (staleTimer !== undefined) {
      clearTimer(staleTimer);
      staleTimer = undefined;
    }
    if (disposed) return;
    staleTimer = setTimer(() => {
      staleTimer = undefined;
      if (disposed) return;
      teardown();
      options.onError();
      open();
    }, staleMs);
  };

  const markAlive = (): void => {
    attempt = 0;
    live = true;
    lastActivity = now();
    armWatchdog();
  };

  const open = (): void => {
    if (disposed) return;
    clearTimers();
    teardown();
    lastActivity = now();
    const next = createSource(options.url);
    es = next;
    armWatchdog();
    next.addEventListener("open", () => {
      if (disposed || es !== next) return;
      markAlive();
      options.onOpen();
    });
    next.addEventListener("ping", () => {
      if (disposed || es !== next) return;
      markAlive();
      options.onOpen();
    });
    next.addEventListener("state", (ev) => {
      if (disposed || es !== next) return;
      markAlive();
      options.onMessage(String((ev as MessageEvent).data ?? ""));
    });
    // Always own reconnection so EventSource.CLOSED (non-200 proxy response or mobile sleep) recovers.
    next.addEventListener("error", () => {
      if (disposed || es !== next) return;
      clearTimers();
      teardown();
      options.onError();
      scheduleReconnect();
    });
  };

  open();

  return {
    reconnectNow: (): void => {
      if (disposed) return;
      attempt = 0;
      open();
    },
    wake: (): void => {
      if (disposed) return;
      if (!live || es === undefined || es.readyState !== EVENT_SOURCE_OPEN || now() - lastActivity >= wakeStaleMs) {
        attempt = 0;
        open();
      }
    },
    dispose: (): void => {
      disposed = true;
      clearTimers();
      teardown();
    },
  };
};

export interface InitialPayload {
  readonly snapshot: LiveStateSnapshot;
  readonly hash: string;
  readonly deno: string;
  readonly zigbeeUrl: string;
}

export interface ToastNotice {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly type: "error" | "info";
}

export interface DeviceCouplingGroup {
  readonly device: string;
  readonly title: string;
  readonly power: MachineView | undefined;
  readonly primary: ReadonlyArray<MachineView>;
  readonly secondary: ReadonlyArray<MachineView>;
}

export interface GroupedCouplings {
  readonly groups: ReadonlyArray<DeviceCouplingGroup>;
  readonly ungrouped: ReadonlyArray<MachineView>;
}

export const streamMachine = setup({
  schemas: {
    events: {
      "stream:open": types<Record<never, never>>(),
      "stream:message": types<Record<never, never>>(),
      "stream:error": types<Record<never, never>>(),
    },
  },
}).createMachine({
  id: "sseStream",
  initial: "connecting",
  states: {
    connecting: {
      on: {
        "stream:open": { target: "live" },
        "stream:message": { target: "live" },
        "stream:error": { target: "reconnecting" },
      },
    },
    live: {
      on: {
        "stream:error": { target: "reconnecting" },
      },
    },
    reconnecting: {
      on: {
        "stream:open": { target: "live" },
        "stream:message": { target: "live" },
      },
    },
  },
});

export const sliderMachine = setup({
  schemas: {
    context: types<{ readonly draft: number }>(),
    events: {
      input: types<{ readonly value: number }>(),
      commit: types<{ readonly value: number }>(),
      settled: types<Record<never, never>>(),
      cancel: types<Record<never, never>>(),
    },
  },
}).createMachine({
  id: "sliderInteraction",
  initial: "idle",
  context: { draft: 0 },
  states: {
    idle: {
      on: {
        input: { target: "dragging", context: ({ event }) => ({ draft: event.value }) },
        commit: { target: "submitting", context: ({ event }) => ({ draft: event.value }) },
      },
    },
    dragging: {
      on: {
        input: { target: "dragging", context: ({ event }) => ({ draft: event.value }) },
        commit: { target: "submitting", context: ({ event }) => ({ draft: event.value }) },
        cancel: { target: "idle" },
      },
    },
    submitting: {
      on: {
        input: { target: "dragging", context: ({ event }) => ({ draft: event.value }) },
        commit: { target: "submitting", context: ({ event }) => ({ draft: event.value }) },
        settled: { target: "idle" },
      },
    },
  },
});

export const inspectorDialogMachine = setup({
  schemas: {
    context: types<{ readonly removeError: string }>(),
    events: {
      open: types<Record<never, never>>(),
      close: types<Record<never, never>>(),
      "remove:request": types<Record<never, never>>(),
      "remove:cancel": types<Record<never, never>>(),
      "remove:confirm": types<Record<never, never>>(),
      "remove:ok": types<Record<never, never>>(),
      "remove:fail": types<{ readonly message: string }>(),
    },
  },
}).createMachine({
  id: "inspectorDialog",
  initial: "closed",
  context: { removeError: "" },
  states: {
    closed: {
      on: {
        open: { target: "viewing", context: () => ({ removeError: "" }) },
      },
    },
    viewing: {
      on: {
        close: { target: "closed", context: () => ({ removeError: "" }) },
        "remove:request": { target: "confirmingRemove", context: () => ({ removeError: "" }) },
      },
    },
    confirmingRemove: {
      on: {
        close: { target: "closed", context: () => ({ removeError: "" }) },
        "remove:cancel": { target: "viewing", context: () => ({ removeError: "" }) },
        "remove:confirm": { target: "removing", context: () => ({ removeError: "" }) },
      },
    },
    removing: {
      on: {
        "remove:ok": { target: "closed", context: () => ({ removeError: "" }) },
        "remove:fail": {
          target: "confirmingRemove",
          context: ({ event }) => ({ removeError: event.message }),
        },
        close: { target: "closed", context: () => ({ removeError: "" }) },
      },
    },
  },
});

export const createDialogMachine = setup({
  schemas: {
    context: types<{
      readonly kind: MachineKind;
      readonly id: string;
      readonly yaml: string;
      readonly error: string;
    }>(),
    events: {
      open: types<{ readonly kind?: MachineKind | undefined }>(),
      close: types<Record<never, never>>(),
      setKind: types<{ readonly kind: MachineKind }>(),
      editId: types<{ readonly value: string }>(),
      editYaml: types<{ readonly value: string }>(),
      submit: types<Record<never, never>>(),
      "submit:ok": types<Record<never, never>>(),
      "submit:fail": types<{ readonly message: string }>(),
    },
  },
}).createMachine({
  id: "createMachineDialog",
  initial: "closed",
  context: { kind: "coupling", id: "", yaml: "", error: "" },
  states: {
    closed: {
      on: {
        open: {
          target: "editing",
          context: ({ event }) => ({
            kind: event.kind ?? "coupling",
            id: "",
            yaml: "",
            error: "",
          }),
        },
      },
    },
    editing: {
      on: {
        close: { target: "closed", context: ({ context }) => ({ ...context, error: "" }) },
        setKind: {
          target: "editing",
          context: ({ context, event }) => ({ ...context, kind: event.kind, error: "" }),
        },
        editId: {
          target: "editing",
          context: ({ context, event }) => ({ ...context, id: event.value, error: "" }),
        },
        editYaml: {
          target: "editing",
          context: ({ context, event }) => ({ ...context, yaml: event.value, error: "" }),
        },
        submit: {
          target: "submitting",
          context: ({ context }) => ({ ...context, error: "" }),
        },
      },
    },
    submitting: {
      on: {
        "submit:ok": {
          target: "closed",
          context: ({ context }) => ({ ...context, error: "" }),
        },
        "submit:fail": {
          target: "editing",
          context: ({ context, event }) => ({ ...context, error: event.message }),
        },
        close: { target: "closed", context: ({ context }) => ({ ...context, error: "" }) },
      },
    },
  },
});

export const applySnapshot = (
  current: LiveStateSnapshot,
  incoming: LiveStateSnapshot | undefined,
): LiveStateSnapshot => {
  if (incoming === undefined || typeof incoming.seq !== "number") {
    return current;
  }
  const restarted =
    incoming.bootId !== undefined &&
    current.bootId !== undefined &&
    incoming.bootId !== current.bootId;
  if (!restarted && incoming.seq <= current.seq) {
    return current;
  }
  return incoming;
};

export const computeControlDisplay = (
  machine: MachineView,
  deviceState: Readonly<Record<string, unknown>> | undefined,
): unknown => {
  const c = machine.control;
  if (c === undefined) return undefined;
  if (machine.sync?.state === "pending" && machine.sync.pending !== undefined && machine.sync.pending !== null) {
    return machine.sync.pending;
  }
  return deviceState?.[c.property];
};

export const computeToggleNext = (shown: unknown): "ON" | "OFF" | undefined =>
  shown === "ON" ? "OFF" : shown === "OFF" ? "ON" : undefined;

export const selectEnumControlKind = (values: ReadonlyArray<string>): "segment" | "select" =>
  values.length > 0 && values.length <= 5 ? "segment" : "select";

export const humanizeDeviceName = (name: string): string =>
  name
    .split(/[_-]+/)
    .filter(Boolean)
    .map((part) => `${part[0]!.toUpperCase()}${part.slice(1)}`)
    .join(" ");

const IGNORED_FILTER_TOKENS: ReadonlySet<string> = new Set(["to"]);
const HEX_IEEE_RE = /^0x[0-9a-f]+$/;
const DIGITS_ONLY_RE = /^\d+$/;

export const tokenizeName = (value: string): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value.split(/[_\-\s]+/)) {
    const token = raw.toLowerCase();
    if (
      token.length < 2 ||
      IGNORED_FILTER_TOKENS.has(token) ||
      HEX_IEEE_RE.test(token) ||
      DIGITS_ONLY_RE.test(token) ||
      seen.has(token)
    ) {
      continue;
    }
    seen.add(token);
    out.push(token);
  }
  return out;
};

export const collectFilterTokens = (names: ReadonlyArray<string>): ReadonlyArray<string> => {
  const counts = new Map<string, number>();
  for (const name of names) {
    for (const token of tokenizeName(name)) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort(([a, ca], [b, cb]) => (cb !== ca ? cb - ca : a.localeCompare(b)))
    .map(([token]) => token);
};

export const matchesTokenFilter = (
  name: string,
  description: string,
  query: string,
  selectedTokens: ReadonlyArray<string>,
): boolean => {
  if (selectedTokens.length > 0) {
    const tokens = new Set(tokenizeName(name));
    for (const req of selectedTokens) {
      if (!tokens.has(req)) return false;
    }
  }
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length > 0) {
    const haystack = `${name} ${description}`.toLowerCase();
    for (const term of trimmed.split(/\s+/)) {
      if (!haystack.includes(term)) return false;
    }
  }
  return true;
};

export const formatControlShortLabel = (control: ControlSpec): string => {
  const deviceTitle = humanizeDeviceName(control.device);
  let text = control.label.trim();
  if (text.toLowerCase().startsWith(deviceTitle.toLowerCase())) {
    text = text.slice(deviceTitle.length).trim();
  }
  if (text.length === 0) {
    text = control.property.replaceAll("_", " ");
  }
  return `${text[0]!.toUpperCase()}${text.slice(1)}`;
};

export const isBoilerplateDescription = (machine: MachineView): boolean => {
  const c = machine.control;
  if (c === undefined || machine.description.trim().length === 0) return false;
  const desc = machine.description.trim();
  return desc === `Control ${c.device} ${c.property}` || desc === `Toggle ${c.device} ${c.property}`;
};

export const shouldShowSyncBadge = (machine: MachineView): boolean => {
  if (machine.sync !== undefined) {
    return machine.sync.state === "pending" || machine.sync.state === "reverted";
  }
  return machine.stateLabel !== "ready";
};

export const formatSliderValue = (control: ControlSpec, value: number): string => {
  const min = control.min ?? 0;
  const max = control.max ?? 254;
  if (control.property === "brightness" && min === 0 && max > 0) {
    const pct = Math.round(Math.min(Math.max(value, 0), max) / max * 100);
    return `${pct}%`;
  }
  return control.unit ? `${value} ${control.unit}` : String(value);
};

export const dedupePresets = (presets: ReadonlyArray<ControlPreset>): ReadonlyArray<ControlPreset> => {
  const byValue = new Map<number, ControlPreset>();
  for (const p of presets) {
    const existing = byValue.get(p.value);
    if (existing === undefined || p.name.length < existing.name.length) {
      byValue.set(p.value, p);
    }
  }
  return Array.from(byValue.values()).sort((a, b) => a.value - b.value);
};

const PRIMARY_PROPERTY_ORDER: Readonly<Record<string, number>> = {
  brightness: 0,
  color_temp: 1,
};

export const groupCouplingsByDevice = (couplings: ReadonlyArray<MachineView>): GroupedCouplings => {
  const buckets = new Map<string, {
    power: MachineView | undefined;
    primary: MachineView[];
    secondary: MachineView[];
  }>();
  const ungrouped: MachineView[] = [];

  for (const m of couplings) {
    const c = m.control;
    if (c === undefined) {
      ungrouped.push(m);
      continue;
    }
    let bucket = buckets.get(c.device);
    if (bucket === undefined) {
      bucket = { power: undefined, primary: [], secondary: [] };
      buckets.set(c.device, bucket);
    }
    if (c.property === "state" && c.type === "toggle" && bucket.power === undefined) {
      bucket.power = m;
    } else if (m.sync === undefined) {
      bucket.secondary.push(m);
    } else {
      bucket.primary.push(m);
    }
  }

  const groups: DeviceCouplingGroup[] = Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([device, bucket]) => ({
      device,
      title: humanizeDeviceName(device),
      power: bucket.power,
      primary: [...bucket.primary].sort((a, b) => {
        const oa = PRIMARY_PROPERTY_ORDER[a.control?.property ?? ""] ?? 99;
        const ob = PRIMARY_PROPERTY_ORDER[b.control?.property ?? ""] ?? 99;
        return oa !== ob ? oa - ob : a.id.localeCompare(b.id);
      }),
      secondary: [...bucket.secondary].sort((a, b) => a.id.localeCompare(b.id)),
    }));

  return { groups, ungrouped };
};

export const buildZigbeeDeviceUrl = (
  zigbeeUrl: string,
  ieeeAddress: string | undefined,
  tab: "info" | "exposes" = "exposes",
): string => {
  const base = zigbeeUrl.replace(/\/+$/, "");
  if (base.length === 0) return "";
  if (ieeeAddress === undefined || ieeeAddress.length === 0) return base;
  return `${base}/#/device/0/${encodeURIComponent(ieeeAddress)}/${tab}`;
};

export const formatHeaderStatus = (snapshot: LiveStateSnapshot, streamState: StreamState): string => {
  const base = `${snapshot.world.timeZone} ${snapshot.world.time} · sunset ${snapshot.world.sunset} · broker ${snapshot.brokerState}`;
  if (streamState === "live") return base;
  return streamState === "reconnecting" ? `${base} · live updates reconnecting` : `${base} · live updates connecting`;
};

export const formatCouplingBadge = (machine: MachineView): string => {
  if (machine.sync === undefined) return machine.stateLabel;
  return machine.stateLabel !== "ready" ? `${machine.stateLabel} · ${machine.sync.state}` : machine.sync.state;
};

export const collectNewNotices = (
  prev: LiveStateSnapshot,
  next: LiveStateSnapshot,
): ReadonlyArray<ToastNotice> => {
  const notices: ToastNotice[] = [];
  if (prev.brokerState !== "disconnected" && next.brokerState === "disconnected") {
    notices.push({
      id: `broker-disconnected-${next.seq}`,
      title: "MQTT broker disconnected",
      description: "Commands cannot reach Zigbee devices until the broker reconnects.",
      type: "error",
    });
  } else if (prev.brokerState === "disconnected" && next.brokerState === "connected") {
    notices.push({
      id: `broker-connected-${next.seq}`,
      title: "MQTT broker reconnected",
      description: "Live device state and commands are active again.",
      type: "info",
    });
  }
  const prevErrors = new Map<string, string>();
  for (const m of prev.couplings) {
    const err = m.sync?.error;
    if (err !== undefined) {
      prevErrors.set(m.id, `${err.code}:${err.raw}:${String(err.attempted)}`);
    }
  }
  for (const m of next.couplings) {
    const err = m.sync?.error;
    if (err === undefined) continue;
    const sig = `${err.code}:${err.raw}:${String(err.attempted)}`;
    if (prevErrors.get(m.id) !== sig) {
      notices.push({
        id: `coupling-err-${m.id}-${next.seq}`,
        title: `${m.control?.label ?? m.id}: ${err.summary}`,
        description: err.hint,
        type: "error",
      });
    }
  }
  return notices;
};

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const INTEGER_STR_RE = /^-?\d+$/;

export const extractMachineContextFields = (definition: StateNodeJSON & { readonly schemas?: unknown }): ReadonlyArray<ContextFieldSchema> => {
  const schemas = isPlainRecord(definition.schemas) ? definition.schemas : undefined;
  const ctxSchema = schemas !== undefined && isPlainRecord(schemas.context) ? schemas.context : undefined;
  const props = ctxSchema !== undefined && isPlainRecord(ctxSchema.properties) ? ctxSchema.properties : undefined;
  if (props === undefined) return [];

  const fields: ContextFieldSchema[] = [];
  for (const [key, rawProp] of Object.entries(props)) {
    if (!isPlainRecord(rawProp)) continue;
    const rawType = rawProp.type;
    if (rawType !== "integer" && rawType !== "number" && rawType !== "boolean" && rawType !== "string") {
      continue;
    }
    const enumValues = rawType === "string" && Array.isArray(rawProp.enum)
      ? rawProp.enum.filter((v): v is string => typeof v === "string")
      : undefined;
    fields.push({
      key,
      type: rawType,
      label: typeof rawProp.title === "string" && rawProp.title.trim().length > 0
        ? rawProp.title.trim()
        : humanizeDeviceName(key),
      ...(typeof rawProp.minimum === "number" && Number.isFinite(rawProp.minimum) ? { minimum: rawProp.minimum } : {}),
      ...(typeof rawProp.maximum === "number" && Number.isFinite(rawProp.maximum) ? { maximum: rawProp.maximum } : {}),
      ...(enumValues !== undefined && enumValues.length > 0 ? { enumValues } : {}),
    });
  }
  return fields;
};

export interface EventActionSchema {
  readonly type: string;
  readonly label: string;
}

const RESERVED_UI_EVENTS: ReadonlySet<string> = new Set(["ui:set", "ui:enable", "ui:disable"]);

export const extractMachineEventActions = (
  definition: StateNodeJSON & { readonly schemas?: unknown },
): ReadonlyArray<EventActionSchema> => {
  const schemas = isPlainRecord(definition.schemas) ? definition.schemas : undefined;
  const events = schemas !== undefined && isPlainRecord(schemas.events) ? schemas.events : undefined;
  if (events === undefined) return [];

  const actions: EventActionSchema[] = [];
  for (const [eventType, rawDef] of Object.entries(events)) {
    if (!eventType.startsWith("ui:") || RESERVED_UI_EVENTS.has(eventType)) continue;
    if (!machineAcceptsEvent(definition, eventType)) continue;
    const title = isPlainRecord(rawDef) && typeof rawDef.title === "string" && rawDef.title.trim().length > 0
      ? rawDef.title.trim()
      : humanizeDeviceName(eventType.slice(3));
    actions.push({ type: eventType, label: title });
  }
  return actions;
};

export const machineAcceptsEvent = (node: StateNodeJSON, eventType: string): boolean => {
  if (isPlainRecord(node.on) && eventType in node.on) return true;
  if (isPlainRecord(node.states)) {
    for (const child of Object.values(node.states)) {
      if (isPlainRecord(child) && machineAcceptsEvent(child as StateNodeJSON, eventType)) {
        return true;
      }
    }
  }
  return false;
};

export const parseContextFieldInput = (
  field: ContextFieldSchema,
  raw: string | boolean,
): { readonly ok: true; readonly value: number | boolean | string } | { readonly ok: false; readonly error: string } => {
  switch (field.type) {
    case "integer": {
      if (typeof raw !== "string" || !INTEGER_STR_RE.test(raw.trim())) {
        return { ok: false, error: `${field.label} must be an integer` };
      }
      const n = Number(raw.trim());
      if (!Number.isSafeInteger(n)) {
        return { ok: false, error: `${field.label} must be an integer` };
      }
      if (field.minimum !== undefined && n < field.minimum) {
        return { ok: false, error: `Min ${field.minimum}` };
      }
      if (field.maximum !== undefined && n > field.maximum) {
        return { ok: false, error: `Max ${field.maximum}` };
      }
      return { ok: true, value: n };
    }
    case "number": {
      if (typeof raw !== "string" || raw.trim().length === 0) {
        return { ok: false, error: `${field.label} must be a number` };
      }
      const n = Number(raw.trim());
      if (!Number.isFinite(n)) {
        return { ok: false, error: `${field.label} must be a number` };
      }
      if (field.minimum !== undefined && n < field.minimum) {
        return { ok: false, error: `Min ${field.minimum}` };
      }
      if (field.maximum !== undefined && n > field.maximum) {
        return { ok: false, error: `Max ${field.maximum}` };
      }
      return { ok: true, value: n };
    }
    case "boolean": {
      if (typeof raw === "boolean") return { ok: true, value: raw };
      if (raw === "true") return { ok: true, value: true };
      if (raw === "false") return { ok: true, value: false };
      return { ok: false, error: `${field.label} must be boolean` };
    }
    case "string": {
      if (typeof raw !== "string") {
        return { ok: false, error: `${field.label} must be text` };
      }
      if (field.enumValues !== undefined && !field.enumValues.includes(raw)) {
        return { ok: false, error: `Invalid option` };
      }
      return { ok: true, value: raw };
    }
  }
};

const UI_PLUMBING_EVENTS = new Set(["ui:enable", "ui:disable", "ui:toggle", "ui:set"]);

export const summarizeTransitions = (
  node: StateNodeJSON,
  options?: { readonly hideUiPlumbing?: boolean },
): ReadonlyArray<string> => {
  const hideUiPlumbing = options?.hideUiPlumbing === true;
  const lines: string[] = [];
  const add = (event: string, rawCfg: unknown): void => {
    if (hideUiPlumbing && UI_PLUMBING_EVENTS.has(event)) return;
    for (const item of Array.isArray(rawCfg) ? rawCfg : [rawCfg]) {
      if (typeof item === "string") {
        lines.push(`${event} -> ${item}`);
      } else if (isPlainRecord(item) && typeof item.target === "string") {
        lines.push(`${event} -> ${item.target}`);
      } else if (isPlainRecord(item) && Array.isArray(item.actions)) {
        const names = item.actions
          .map((a) => (isPlainRecord(a) && typeof a.type === "string" ? a.type : "action"))
          .join(", ");
        lines.push(`${event} -> (${names})`);
      }
    }
  };
  if (isPlainRecord(node.on)) {
    for (const [ev, cfg] of Object.entries(node.on)) add(ev, cfg);
  }
  if (isPlainRecord(node.after)) {
    for (const [delay, cfg] of Object.entries(node.after)) add(`after ${delay}`, cfg);
  }
  if (node.always !== undefined) add("always", node.always);
  return Array.from(new Set(lines));
};

export interface TrajectoryPhaseSummary {
  readonly name: string;
  readonly active: boolean;
  readonly window: string;
  readonly effects: ReadonlyArray<string>;
}

export interface TrajectoryTimelineSegment {
  readonly phase: string;
  readonly active: boolean;
  readonly startMinute: number;
  readonly endMinute: number;
}

export interface TrajectoryCycleSegment {
  readonly phase: string;
  readonly active: boolean;
  readonly durationMs: number;
  readonly label: string;
}

export type TrajectoryVisual =
  | {
    readonly kind: "timeline24h";
    readonly segments: ReadonlyArray<TrajectoryTimelineSegment>;
    readonly nowMinute: number;
    readonly sunsetMinute: number;
    readonly sunsetLabel: string;
  }
  | {
    readonly kind: "cycle";
    readonly segments: ReadonlyArray<TrajectoryCycleSegment>;
    readonly totalMs: number;
  };

export interface TrajectorySummary {
  readonly devices: ReadonlyArray<string>;
  readonly phases: ReadonlyArray<TrajectoryPhaseSummary>;
  readonly visual: TrajectoryVisual | undefined;
  readonly phaseContainer: StateNodeJSON;
  readonly phaseActiveValue: unknown;
}

export const formatTrajectoryStateBadge = (
  machine: Pick<MachineView, "enabled" | "stateLabel">,
): string => {
  if (machine.enabled === false) return "disabled";
  if (machine.stateLabel.startsWith("enabled.")) return machine.stateLabel.slice("enabled.".length);
  return machine.stateLabel;
};

const formatMinuteOfDay = (minutes: number): string => {
  const clamped = ((minutes % 1440) + 1440) % 1440;
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
};

const formatTimeBound = (token: string, world?: WorldClock): string => {
  if (token === "SUNSET") {
    return world?.sunset ? `sunset (${world.sunset})` : "sunset";
  }
  const n = Number(token);
  return Number.isFinite(n) ? formatMinuteOfDay(n) : token;
};

const normalizeTimeGuard = (expr: string): string =>
  expr
    .trim()
    .replace(/\b(?:world|event)\.minute\b/g, "M")
    .replace(/\b(?:world|event)\.sunsetMinute\b/g, "SUNSET")
    .replace(/\s+/g, " ");

const formatTimeGuard = (expr: string, world?: WorldClock): string => {
  const norm = normalizeTimeGuard(expr);
  const rangeMatch = norm.match(/^M\s*>=?\s*(SUNSET|\d+)\s*(?:&&|\|\|)\s*M\s*<=?\s*(SUNSET|\d+)$/);
  if (rangeMatch) {
    return `${formatTimeBound(rangeMatch[1]!, world)}–${formatTimeBound(rangeMatch[2]!, world)}`;
  }
  const fromMatch = norm.match(/^M\s*>=?\s*(SUNSET|\d+)$/);
  if (fromMatch) return `from ${formatTimeBound(fromMatch[1]!, world)}`;
  const beforeMatch = norm.match(/^M\s*<=?\s*(SUNSET|\d+)$/);
  if (beforeMatch) return `before ${formatTimeBound(beforeMatch[1]!, world)}`;
  return expr;
};

const parseMinuteToken = (token: string, sunsetMinute: number): number | undefined => {
  if (token === "SUNSET") return Math.max(0, Math.min(1440, sunsetMinute));
  const n = Number(token);
  return Number.isFinite(n) && n >= 0 && n <= 1440 ? n : undefined;
};

const extractTimeIntervals = (
  expr: string,
  sunsetMinute: number,
): ReadonlyArray<readonly [number, number]> => {
  const norm = normalizeTimeGuard(expr);
  const andMatch = norm.match(/^M\s*>=?\s*(SUNSET|\d+)\s*&&\s*M\s*<=?\s*(SUNSET|\d+)$/);
  if (andMatch) {
    const start = parseMinuteToken(andMatch[1]!, sunsetMinute);
    const end = parseMinuteToken(andMatch[2]!, sunsetMinute);
    if (start !== undefined && end !== undefined && end > start) return [[start, end]];
    return [];
  }
  const orMatch = norm.match(/^M\s*>=?\s*(SUNSET|\d+)\s*\|\|\s*M\s*<=?\s*(SUNSET|\d+)$/);
  if (orMatch) {
    const start = parseMinuteToken(orMatch[1]!, sunsetMinute);
    const end = parseMinuteToken(orMatch[2]!, sunsetMinute);
    if (start === undefined || end === undefined) return [];
    const parts: Array<readonly [number, number]> = [];
    if (1440 > start) parts.push([start, 1440]);
    if (end > 0) parts.push([0, end]);
    return parts;
  }
  const fromMatch = norm.match(/^M\s*>=?\s*(SUNSET|\d+)$/);
  if (fromMatch) {
    const start = parseMinuteToken(fromMatch[1]!, sunsetMinute);
    if (start !== undefined && 1440 > start) return [[start, 1440]];
    return [];
  }
  const beforeMatch = norm.match(/^M\s*<=?\s*(SUNSET|\d+)$/);
  if (beforeMatch) {
    const end = parseMinuteToken(beforeMatch[1]!, sunsetMinute);
    if (end !== undefined && end > 0) return [[0, end]];
    return [];
  }
  return [];
};

const formatDurationMs = (ms: number): string => {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const totalMin = Math.round(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin === 0 ? `${hours}h` : `${hours}h ${remMin}m`;
};

const resolveDelayMs = (
  delayKey: string,
  delays: Readonly<Record<string, unknown>> | undefined,
  context: Readonly<Record<string, unknown>> | undefined,
): number | undefined => {
  if (/^\d+$/.test(delayKey)) return Number(delayKey);
  const raw = delays?.[delayKey];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (isPlainRecord(raw)) {
    const dur = raw.duration;
    if (typeof dur === "number" && Number.isFinite(dur)) return dur;
    if (isPlainRecord(dur) && typeof dur["@expr"] === "string") {
      const expr = dur["@expr"].trim();
      const mulMatch = expr.match(/^context\.([A-Za-z0-9_]+)\s*\*\s*(\d+)$/);
      if (mulMatch) {
        const val = context?.[mulMatch[1]!];
        if (typeof val === "number" && Number.isFinite(val)) return val * Number(mulMatch[2]!);
      }
      const refMatch = expr.match(/^context\.([A-Za-z0-9_]+)$/);
      if (refMatch) {
        const val = context?.[refMatch[1]!];
        if (typeof val === "number" && Number.isFinite(val)) return val;
      }
    }
  }
  return undefined;
};

const formatExprValue = (
  expr: string,
  context: Readonly<Record<string, unknown>> | undefined,
): string => {
  const trimmed = expr.trim();
  const rampMatch = trimmed.match(/^ramp\(\s*([^,]+?)\s*,\s*([^,]+?)\s*,/);
  if (rampMatch) return `${rampMatch[1]!} -> ${rampMatch[2]!}`;
  const capMatch = trimmed.match(/<\s*context\.([A-Za-z0-9_]+)\)?\s*\?[^:]+:\s*context\.([A-Za-z0-9_]+)/);
  if (capMatch && capMatch[1] === capMatch[2]) {
    const val = context?.[capMatch[1]!];
    return `<= ${val !== undefined ? String(val) : capMatch[1]!}`;
  }
  const ctxMatch = trimmed.match(/^context\.([A-Za-z0-9_]+)$/);
  if (ctxMatch) {
    const val = context?.[ctxMatch[1]!];
    return val !== undefined ? String(val) : ctxMatch[1]!;
  }
  return "(expr)";
};

const formatScalarOrExpr = (
  value: unknown,
  context: Readonly<Record<string, unknown>> | undefined,
): string => {
  if (isPlainRecord(value) && typeof value["@expr"] === "string") {
    return formatExprValue(value["@expr"], context);
  }
  return String(value);
};

const summarizePublishEffects = (
  rawActions: unknown,
  context: Readonly<Record<string, unknown>> | undefined,
): ReadonlyArray<string> => {
  const actions = Array.isArray(rawActions) ? rawActions : rawActions ? [rawActions] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (text: string): void => {
    if (!seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
  };
  for (const action of actions) {
    if (!isPlainRecord(action) || action.type !== "publish" || !isPlainRecord(action.params)) continue;
    const params = action.params;
    const suffix = params.onlyWhenOn === true ? " (when on)" : "";
    if (typeof params.property === "string" && params.value !== undefined) {
      push(`${params.property} ${formatScalarOrExpr(params.value, context)}${suffix}`);
    } else if (isPlainRecord(params.payload)) {
      const parts: string[] = [];
      for (const [k, v] of Object.entries(params.payload)) {
        if (k === "transition") continue;
        parts.push(`${k} ${formatScalarOrExpr(v, context)}`);
      }
      if (parts.length > 0) push(`${parts.join(" · ")}${suffix}`);
    }
  }
  return out;
};

const extractGuardExpr = (item: Record<string, unknown>): string | undefined => {
  if (isPlainRecord(item.guard) && typeof item.guard["@expr"] === "string") {
    return item.guard["@expr"];
  }
  return undefined;
};

const collectPublishDevices = (node: StateNodeJSON, out: Set<string>): void => {
  const visitActions = (raw: unknown): void => {
    const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const a of list) {
      if (isPlainRecord(a) && a.type === "publish" && isPlainRecord(a.params) && typeof a.params.device === "string") {
        out.add(a.params.device);
      }
    }
  };
  const visitTransitions = (raw: unknown): void => {
    for (const item of Array.isArray(raw) ? raw : [raw]) {
      if (isPlainRecord(item)) visitActions(item.actions);
    }
  };
  visitActions(node.entry);
  visitActions(node.exit);
  if (node.always !== undefined) visitTransitions(node.always);
  if (isPlainRecord(node.on)) {
    for (const cfg of Object.values(node.on)) visitTransitions(cfg);
  }
  if (isPlainRecord(node.after)) {
    for (const cfg of Object.values(node.after)) visitTransitions(cfg);
  }
  if (isPlainRecord(node.states)) {
    for (const child of Object.values(node.states)) {
      if (isPlainRecord(child)) collectPublishDevices(child as StateNodeJSON, out);
    }
  }
};

const isTransientRouterState = (node: StateNodeJSON): boolean =>
  node.always !== undefined &&
  !isPlainRecord(node.on) &&
  !isPlainRecord(node.after) &&
  node.entry === undefined &&
  !isPlainRecord(node.states);

const toUnknownList = (raw: unknown): ReadonlyArray<unknown> =>
  Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [];

export const summarizeTrajectory = (
  definition: StateNodeJSON & { readonly delays?: unknown },
  stateValue: unknown,
  context: Readonly<Record<string, unknown>> | undefined,
  world?: WorldClock,
): TrajectorySummary => {
  const deviceSet = new Set<string>();
  collectPublishDevices(definition, deviceSet);
  const delays = isPlainRecord(definition.delays) ? definition.delays : undefined;

  let phaseContainer: StateNodeJSON = definition;
  let phaseActiveValue: unknown = stateValue;
  if (isPlainRecord(definition.states) && isPlainRecord(definition.states.enabled)) {
    const enabledNode = definition.states.enabled as StateNodeJSON;
    if (isPlainRecord(enabledNode.states)) {
      phaseContainer = enabledNode;
      phaseActiveValue = isPlainRecord(stateValue) ? stateValue.enabled : undefined;
    }
  }

  const states = isPlainRecord(phaseContainer.states) ? phaseContainer.states : {};
  const incomingGuards = new Map<string, string>();

  for (const rawNode of Object.values(states)) {
    if (!isPlainRecord(rawNode)) continue;
    const node = rawNode as StateNodeJSON;
    if (isTransientRouterState(node) && node.always !== undefined) {
      for (const item of toUnknownList(node.always)) {
        if (!isPlainRecord(item) || typeof item.target !== "string") continue;
        const guard = extractGuardExpr(item);
        if (guard && !incomingGuards.has(item.target)) {
          incomingGuards.set(item.target, guard);
        }
      }
    }
  }

  for (const rawNode of Object.values(states)) {
    if (!isPlainRecord(rawNode)) continue;
    const node = rawNode as StateNodeJSON;
    const tickCfg = isPlainRecord(node.on) ? node.on["world:tick"] : undefined;
    if (tickCfg === undefined) continue;
    for (const item of toUnknownList(tickCfg)) {
      if (!isPlainRecord(item) || typeof item.target !== "string") continue;
      const guard = extractGuardExpr(item);
      if (guard && !incomingGuards.has(item.target)) {
        incomingGuards.set(item.target, guard);
      }
    }
  }

  const phases: TrajectoryPhaseSummary[] = [];
  const timelineSegments: TrajectoryTimelineSegment[] = [];
  const cycleSegments: TrajectoryCycleSegment[] = [];
  for (const [name, rawNode] of Object.entries(states)) {
    if (!isPlainRecord(rawNode)) continue;
    const node = rawNode as StateNodeJSON;
    if (isTransientRouterState(node)) continue;

    const active = phaseActiveValue === name || (isPlainRecord(phaseActiveValue) && name in phaseActiveValue);

    let window = "";
    if (isPlainRecord(node.after)) {
      const afterLabels: string[] = [];
      let firstCycleMs: number | undefined;
      for (const [delayKey, rawCfg] of Object.entries(node.after)) {
        const ms = resolveDelayMs(delayKey, delays, context);
        if (firstCycleMs === undefined && ms !== undefined && ms > 0) firstCycleMs = ms;
        const dur = ms !== undefined ? formatDurationMs(ms) : delayKey;
        const first: unknown = Array.isArray(rawCfg) ? rawCfg[0] : rawCfg;
        const target = typeof first === "string"
          ? first
          : isPlainRecord(first) && typeof first.target === "string"
          ? first.target
          : undefined;
        afterLabels.push(target ? `${dur} -> ${target}` : dur);
      }
      window = afterLabels.join(", ");
      if (firstCycleMs !== undefined) {
        cycleSegments.push({ phase: name, active, durationMs: firstCycleMs, label: formatDurationMs(firstCycleMs) });
      }
    } else if (incomingGuards.has(name)) {
      const guardExpr = incomingGuards.get(name)!;
      window = formatTimeGuard(guardExpr, world);
      if (world !== undefined) {
        for (const [startMinute, endMinute] of extractTimeIntervals(guardExpr, world.sunsetMinute)) {
          timelineSegments.push({ phase: name, active, startMinute, endMinute });
        }
      }
    }

    const effects: string[] = [...summarizePublishEffects(node.entry, context)];
    if (effects.length === 0 && isPlainRecord(node.on) && node.on["world:tick"] !== undefined) {
      for (const item of toUnknownList(node.on["world:tick"])) {
        if (!isPlainRecord(item) || item.actions === undefined) continue;
        const actionEffects = summarizePublishEffects(item.actions, context);
        if (actionEffects.length === 0) continue;
        const guard = extractGuardExpr(item);
        const prefix = guard ? `at ${formatTimeGuard(guard, world).replace(/^from /, "")}: ` : "";
        effects.push(`${prefix}${actionEffects.join(" · ")}`);
      }
    }

    phases.push({ name, active, window, effects });
  }

  let visual: TrajectoryVisual | undefined;
  if (world !== undefined && timelineSegments.length > 0) {
    timelineSegments.sort((a, b) => a.startMinute - b.startMinute || a.endMinute - b.endMinute);
    visual = {
      kind: "timeline24h",
      segments: timelineSegments,
      nowMinute: Math.max(0, Math.min(1440, world.minute)),
      sunsetMinute: Math.max(0, Math.min(1440, world.sunsetMinute)),
      sunsetLabel: world.sunset,
    };
  } else if (cycleSegments.length >= 2) {
    const totalMs = cycleSegments.reduce((sum, s) => sum + s.durationMs, 0);
    if (totalMs > 0) {
      visual = { kind: "cycle", segments: cycleSegments, totalMs };
    }
  }

  return {
    devices: Array.from(deviceSet),
    phases,
    visual,
    phaseContainer,
    phaseActiveValue,
  };
};

// ============================================================================
// 2. React XState Hook, Styling Constants & Shared Ark UI Primitives
// ============================================================================

const useMachineActor = <TLogic extends AnyActorLogic>(
  create: () => Actor<TLogic>,
): readonly [SnapshotFrom<TLogic>, Actor<TLogic>["send"]] => {
  const actorRef = useRef<Actor<TLogic> | null>(null);
  if (actorRef.current === null) {
    actorRef.current = create().start();
  }
  useEffect(() => {
    const actor = actorRef.current;
    return () => {
      actor?.stop();
      actorRef.current = null;
    };
  }, []);
  const snapshot = useSyncExternalStore(
    (onStoreChange) => {
      const sub = actorRef.current!.subscribe(onStoreChange);
      return () => sub.unsubscribe();
    },
    () => actorRef.current!.getSnapshot(),
  );
  const send = useCallback(
    ((event: Parameters<Actor<TLogic>["send"]>[0]): void => {
      actorRef.current?.send(event);
    }) as Actor<TLogic>["send"],
    [],
  );
  return [snapshot, send] as const;
};

const TW_CARD =
  "rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4 grid grid-cols-1 gap-4 content-start min-w-0";
const TW_GRID = "grid grid-cols-1 sm:grid-cols-[repeat(auto-fit,minmax(20rem,1fr))] gap-4";
const TW_PILL =
  "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] leading-none whitespace-nowrap shrink-0 border border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-400";
const TW_PILL_ON =
  "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] leading-none whitespace-nowrap shrink-0 border border-amber-600 dark:border-amber-400 bg-amber-500/20 text-amber-800 dark:text-amber-300 font-semibold";
const TW_PILL_PENDING =
  "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] leading-none whitespace-nowrap shrink-0 border border-amber-600/70 dark:border-amber-400/70 bg-amber-500/15 text-amber-700 dark:text-amber-300 font-medium";
const TW_PILL_REVERTED =
  "inline-flex items-center px-2 py-0.5 rounded-full text-[11px] leading-none whitespace-nowrap shrink-0 border border-red-600/80 bg-red-500/10 text-red-600 dark:text-red-400 font-medium";
const TW_BTN =
  "inline-flex items-center justify-center gap-1.5 min-h-10 sm:min-h-0 px-3 py-2 sm:px-2.5 sm:py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 text-xs font-medium cursor-pointer hover:bg-neutral-200/60 dark:hover:bg-neutral-800/70 disabled:opacity-45 disabled:cursor-wait no-underline transition-colors";
const TW_BTN_GHOST =
  "inline-flex items-center justify-center gap-1 min-h-10 sm:min-h-0 px-2.5 py-2 sm:px-2 sm:py-1 rounded-md text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-neutral-200/60 dark:hover:bg-neutral-800/70 cursor-pointer disabled:opacity-45 no-underline transition-colors";
const TW_BTN_SOLID =
  "inline-flex items-center justify-center gap-1.5 min-h-10 sm:min-h-0 px-3 py-2 sm:px-2.5 sm:py-1.5 rounded-md border border-neutral-900 dark:border-neutral-200 bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-950 font-medium text-xs cursor-pointer hover:opacity-90 disabled:opacity-45 disabled:cursor-wait transition-opacity";
const TW_BTN_DANGER =
  "inline-flex items-center justify-center gap-1.5 min-h-10 sm:min-h-0 px-3 py-2 sm:px-2.5 sm:py-1.5 rounded-md border border-red-600 text-red-600 dark:text-red-400 hover:bg-red-500/10 text-xs font-medium cursor-pointer disabled:opacity-45 disabled:cursor-wait transition-colors";
const TW_INPUT =
  "w-full font-mono text-xs p-2.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 focus:outline-none focus:border-neutral-500 dark:focus:border-neutral-400";
const TW_DIALOG_BACKDROP =
  "fixed inset-0 z-40 bg-neutral-950/60 backdrop-blur-xs";
const TW_DIALOG_POSITIONER =
  "fixed inset-0 z-50 flex items-center justify-center p-4";
const TW_DIALOG_CONTENT =
  "w-full max-w-2xl rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-5 shadow-2xl grid gap-4 max-h-[90vh] overflow-y-auto";

interface ActOptions {
  readonly method?: "POST" | "PUT" | "DELETE" | undefined;
  readonly json?: unknown;
  readonly text?: string | undefined;
  readonly onError?: ((msg: string) => void) | undefined;
}

type ActFn = (url: string, opts?: ActOptions) => Promise<boolean>;

const couplingPillClass = (machine: MachineView): string => {
  const st = machine.sync?.state;
  if (st === "pending") return TW_PILL_PENDING;
  if (st === "reverted") return TW_PILL_REVERTED;
  return TW_PILL;
};

const toaster = createToaster({
  placement: "bottom-end",
  overlap: true,
  gap: 8,
  duration: 5000,
});

const CodeScrollBox = ({
  content,
  maxHeightClass = "max-h-80",
}: {
  readonly content: string;
  readonly maxHeightClass?: string | undefined;
}): JSX.Element => (
  <ScrollArea.Root
    className={`rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 overflow-hidden ${maxHeightClass}`}
  >
    <ScrollArea.Viewport className={`w-full h-full ${maxHeightClass} p-2.5`}>
      <ScrollArea.Content>
        <pre className="font-mono text-[11px] whitespace-pre-wrap break-words m-0">{content}</pre>
      </ScrollArea.Content>
    </ScrollArea.Viewport>
    <ScrollArea.Scrollbar orientation="vertical" className="w-2 p-0.5 flex">
      <ScrollArea.Thumb className="flex-1 rounded-full bg-neutral-400/50 dark:bg-neutral-600/60" />
    </ScrollArea.Scrollbar>
    <ScrollArea.Corner />
  </ScrollArea.Root>
);

const CopyButton = ({ value, label }: { readonly value: string; readonly label: string }): JSX.Element => (
  <Clipboard.Root value={value}>
    <Clipboard.Control>
      <Clipboard.Trigger type="button" className={TW_BTN}>
        <Clipboard.Indicator copied="Copied">
          {label}
        </Clipboard.Indicator>
      </Clipboard.Trigger>
    </Clipboard.Control>
  </Clipboard.Root>
);

const StateBoxes = ({
  parent,
  activeValue,
  hideUiPlumbing = false,
}: {
  readonly parent: StateNodeJSON;
  readonly activeValue: unknown;
  readonly hideUiPlumbing?: boolean | undefined;
}): JSX.Element | null => {
  if (!isPlainRecord(parent.states)) return null;
  return (
    <div className="flex flex-wrap gap-2 items-start">
      {Object.entries(parent.states).map(([name, rawNode]) => {
        const node = rawNode as StateNodeJSON;
        const active = activeValue === name || (isPlainRecord(activeValue) && name in activeValue);
        const childActive = isPlainRecord(activeValue) ? activeValue[name] : undefined;
        const entryList = Array.isArray(node.entry) ? node.entry : node.entry ? [node.entry] : [];
        const entryActions = entryList
          .map((a) => (isPlainRecord(a) && typeof a.type === "string" ? a.type : ""))
          .filter(Boolean);
        const transitions = summarizeTransitions(node, { hideUiPlumbing });
        const boxCls = active
          ? "rounded-lg border-2 border-amber-600 dark:border-amber-400 bg-amber-500/15 p-2.5 grid gap-1.5"
          : "rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white/50 dark:bg-neutral-950/40 p-2.5 grid gap-1.5 opacity-80";
        return (
          <div key={name} className={boxCls} data-state={name} data-active={active ? "true" : "false"}>
            <div className="font-mono text-xs font-semibold flex items-center gap-1.5">
              {parent.initial === name ? <span title="initial">●</span> : null}
              <span>{name}</span>
            </div>
            {entryActions.length > 0
              ? <div className="font-mono text-[11px] opacity-70">entry: {entryActions.join(", ")}</div>
              : null}
            {transitions.length > 0
              ? (
                <div className="flex flex-wrap gap-1">
                  {transitions.map((t) => (
                    <span
                      key={t}
                      className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-neutral-200/70 dark:bg-neutral-800"
                    >
                      {t}
                    </span>
                  ))}
                </div>
              )
              : null}
            <StateBoxes parent={node} activeValue={childActive} hideUiPlumbing={hideUiPlumbing} />
          </div>
        );
      })}
    </div>
  );
};

const RemoveMachineDialog = ({
  machine,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");

  const onConfirm = async (): Promise<void> => {
    const ok = await act(`/api/machines/${machine.kind}/${machine.id}`, {
      method: "DELETE",
      onError: setError,
    });
    if (ok) {
      setOpen(false);
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(details) => {
        setOpen(details.open);
        if (!details.open) setError("");
      }}
    >
      <Dialog.Trigger
        type="button"
        className="min-h-8 min-w-8 sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center px-1.5 py-0.5 rounded font-mono text-[11px] leading-none text-neutral-400 dark:text-neutral-600 hover:text-red-600 dark:hover:text-red-400 hover:bg-red-500/10 cursor-pointer transition-colors disabled:opacity-45"
        disabled={busy}
        title={`Remove ${machine.id}`}
        aria-label={`Remove ${machine.id}`}
      >
        ✕
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop className={TW_DIALOG_BACKDROP} />
        <Dialog.Positioner className={TW_DIALOG_POSITIONER}>
          <Dialog.Content className="w-full max-w-md rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-5 shadow-2xl grid gap-4">
            <div className="grid gap-1">
              <Dialog.Title className="text-base font-semibold">
                Remove {machine.kind} "{machine.id}"?
              </Dialog.Title>
              <Dialog.Description className="text-sm opacity-75">
                This deletes the YAML file from disk and stops the running state machine.
                {machine.kind === "coupling" ? " Device controls can be re-added from Suggested couplings." : ""}
              </Dialog.Description>
            </div>
            {error ? <p className="text-sm text-red-600 dark:text-red-400 m-0">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Dialog.CloseTrigger type="button" className={TW_BTN}>Cancel</Dialog.CloseTrigger>
              <button
                type="button"
                className={TW_BTN_DANGER}
                disabled={busy}
                onClick={() => void onConfirm()}
              >
                Confirm remove
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
};

const MachineInspectorBody = ({
  machine,
  includeStatechartTab,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly includeStatechartTab: boolean;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const [yamlDraft, setYamlDraft] = useState(machine.yaml);
  const [error, setError] = useState("");

  useEffect(() => {
    setYamlDraft(machine.yaml);
  }, [machine.yaml]);

  const jsonText = useMemo(() => JSON.stringify(machine.definition, null, 2), [machine.definition]);

  const onSave = (e: FormEvent): void => {
    e.preventDefault();
    void act(`/api/machines/${machine.kind}/${machine.id}`, {
      method: "PUT",
      text: yamlDraft,
      onError: setError,
    });
  };

  const tabCls =
    "min-h-9 sm:min-h-0 px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 data-[selected]:bg-neutral-200 dark:data-[selected]:bg-neutral-800 data-[selected]:text-neutral-900 dark:data-[selected]:text-neutral-100";

  return (
    <Tabs.Root defaultValue={includeStatechartTab ? "statechart" : "yaml"} className="grid gap-3">
      <Tabs.List className="flex flex-wrap gap-1 border-b border-neutral-200 dark:border-neutral-800 pb-2">
        {includeStatechartTab
          ? <Tabs.Trigger value="statechart" className={tabCls}>Statechart</Tabs.Trigger>
          : null}
        <Tabs.Trigger value="yaml" className={tabCls}>YAML</Tabs.Trigger>
        <Tabs.Trigger value="json" className={tabCls}>JSON</Tabs.Trigger>
      </Tabs.List>

      {includeStatechartTab
        ? (
          <Tabs.Content value="statechart">
            <StateBoxes parent={machine.definition} activeValue={machine.stateValue} />
          </Tabs.Content>
        )
        : null}

      <Tabs.Content value="yaml" className="grid gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <CopyButton value={yamlDraft} label="Copy YAML" />
          <a className={TW_BTN} href={`/api/machines/${machine.kind}/${machine.id}.yaml`} target="_blank" rel="noreferrer">
            Raw YAML
          </a>
        </div>
        <form className="grid gap-2.5" onSubmit={onSave}>
          <Field.Root invalid={error.length > 0} className="grid gap-1.5">
            <Field.Label className="sr-only">Machine YAML</Field.Label>
            <Field.Textarea
              name="yaml"
              rows={12}
              spellCheck={false}
              className={TW_INPUT}
              value={yamlDraft}
              onChange={(e) => setYamlDraft(e.target.value)}
            />
            {error ? <Field.ErrorText className="text-xs text-red-600 dark:text-red-400">{error}</Field.ErrorText> : null}
          </Field.Root>
          <div>
            <button type="submit" className={TW_BTN_SOLID} disabled={busy}>
              Validate &amp; Save YAML
            </button>
          </div>
        </form>
      </Tabs.Content>

      <Tabs.Content value="json" className="grid gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <CopyButton value={jsonText} label="Copy JSON" />
          <a className={TW_BTN} href="https://sketch.stately.ai/" target="_blank" rel="noreferrer">
            Open Stately Sketch
          </a>
        </div>
        <CodeScrollBox content={jsonText} maxHeightClass="max-h-80" />
      </Tabs.Content>
    </Tabs.Root>
  );
};

const InspectorDialogButton = ({
  machine,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const [dialogSnap, sendDialog] = useMachineActor(() => createActor(inspectorDialogMachine));
  const isOpen = dialogSnap.value !== "closed";
  const isConfirming = dialogSnap.value === "confirmingRemove" || dialogSnap.value === "removing";
  const isRemoving = dialogSnap.value === "removing";

  const onRemove = async (): Promise<void> => {
    sendDialog({ type: "remove:confirm" });
    let errMsg = "";
    const ok = await act(`/api/machines/${machine.kind}/${machine.id}`, {
      method: "DELETE",
      onError: (msg) => {
        errMsg = msg;
      },
    });
    if (ok) {
      sendDialog({ type: "remove:ok" });
    } else {
      sendDialog({ type: "remove:fail", message: errMsg || "Delete failed" });
    }
  };

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(details) => sendDialog(details.open ? { type: "open" } : { type: "close" })}
    >
      <Dialog.Trigger
        type="button"
        className="min-h-8 min-w-8 sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center px-1.5 py-0.5 rounded font-mono text-[11px] leading-none text-neutral-400 dark:text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-neutral-200/70 dark:hover:bg-neutral-800 cursor-pointer transition-colors"
        title={`Inspect ${machine.id} statechart, YAML & JSON`}
      >
        {"{}"}
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop className={TW_DIALOG_BACKDROP} />
        <Dialog.Positioner className={TW_DIALOG_POSITIONER}>
          <Dialog.Content className={TW_DIALOG_CONTENT}>
            <div className="flex justify-between items-start gap-2">
              <div className="grid gap-0.5">
                <Dialog.Title className="text-base font-semibold flex items-center gap-2">
                  <span>{machine.control?.label ?? machine.id}</span>
                  <span className={couplingPillClass(machine)}>{formatCouplingBadge(machine)}</span>
                </Dialog.Title>
                <Dialog.Description className="font-mono text-xs opacity-65">
                  {machine.kind}/{machine.id}
                </Dialog.Description>
              </div>
              <Dialog.CloseTrigger type="button" className={TW_BTN_GHOST}>✕</Dialog.CloseTrigger>
            </div>
            <MachineInspectorBody
              machine={machine}
              includeStatechartTab={true}
              busy={busy}
              act={act}
            />
            <div className="pt-3 border-t border-neutral-200 dark:border-neutral-800 flex flex-wrap items-center justify-between gap-2">
              {dialogSnap.context.removeError
                ? <span className="text-xs text-red-600 dark:text-red-400">{dialogSnap.context.removeError}</span>
                : <span />}
              {isConfirming
                ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs opacity-75">Remove "{machine.id}"?</span>
                    <button
                      type="button"
                      className={TW_BTN}
                      disabled={busy || isRemoving}
                      onClick={() => sendDialog({ type: "remove:cancel" })}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className={TW_BTN_DANGER}
                      disabled={busy || isRemoving}
                      onClick={() => void onRemove()}
                    >
                      {isRemoving ? "Removing..." : "Confirm remove"}
                    </button>
                  </div>
                )
                : (
                  <button
                    type="button"
                    className={TW_BTN_DANGER}
                    disabled={busy}
                    onClick={() => sendDialog({ type: "remove:request" })}
                  >
                    Remove {machine.kind}
                  </button>
                )}
            </div>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
};

const MachineRowActions = ({
  machine,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => (
  <div className="inline-flex items-center gap-0.5 shrink-0">
    <InspectorDialogButton machine={machine} busy={busy} act={act} />
    <RemoveMachineDialog machine={machine} busy={busy} act={act} />
  </div>
);

// ============================================================================
// 3. Control Widgets (Compact Rows Inside Device Cards)
// ============================================================================

const FailurePanel = ({
  machineId,
  error,
  zigbeeUrl,
  act,
}: {
  readonly machineId: string;
  readonly error: ControlSyncError;
  readonly zigbeeUrl: string;
  readonly act: ActFn;
}): JSX.Element => (
  <div className="rounded-lg border border-red-600/50 bg-red-500/10 p-2.5 grid gap-1.5 text-xs">
    <div className="flex justify-between items-start gap-2">
      <span className="font-semibold text-red-700 dark:text-red-300">{error.summary}</span>
      <button
        type="button"
        className="underline opacity-70 hover:opacity-100 cursor-pointer shrink-0"
        onClick={() =>
          void act(`/api/machines/coupling/${machineId}/event`, {
            method: "POST",
            json: { type: "sync:dismiss" },
          })
        }
      >
        Dismiss
      </button>
    </div>
    <p className="font-mono text-[11px] opacity-80 m-0">{error.facts.join(" · ")}</p>
    <p className="opacity-85 m-0">{error.hint}</p>
    <div className="flex flex-wrap items-start gap-3">
      {zigbeeUrl
        ? (
          <a className="underline shrink-0" href={zigbeeUrl} target="_blank" rel="noreferrer">
            Open Zigbee2MQTT
          </a>
        )
        : null}
      <Collapsible.Root className="flex-1 min-w-0 grid gap-1">
        <Collapsible.Trigger className="flex items-center gap-1 cursor-pointer opacity-70 hover:opacity-100 w-fit">
          <Collapsible.Indicator className="inline-block text-[10px] transition-transform data-[state=open]:rotate-90">
            ▸
          </Collapsible.Indicator>
          <span>Raw error</span>
        </Collapsible.Trigger>
        <Collapsible.Content>
          <pre className="mt-1 p-2 rounded bg-neutral-950/10 dark:bg-neutral-950/60 font-mono text-[11px] whitespace-pre-wrap break-words m-0">
            {error.raw}
          </pre>
        </Collapsible.Content>
      </Collapsible.Root>
    </div>
  </div>
);

const PowerSwitch = ({
  machine,
  deviceState,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const c = machine.control!;
  const rawShown = computeControlDisplay(machine, deviceState);
  const shown = typeof rawShown === "string" ? rawShown : "unknown";
  const isOn = shown === "ON";
  const isPending = machine.sync?.state === "pending";
  const eventUrl = `/api/machines/coupling/${machine.id}/event`;

  return (
    <div className="flex items-center gap-2 shrink-0 h-6">
      {shown !== "ON" && shown !== "OFF"
        ? <span className={TW_PILL}>{shown === "TOGGLE" ? "toggling..." : "unknown"}</span>
        : null}
      {shouldShowSyncBadge(machine)
        ? <span className={couplingPillClass(machine)}>{formatCouplingBadge(machine)}</span>
        : null}
      <Switch.Root
        checked={isOn}
        disabled={busy}
        onCheckedChange={(details) => {
          const next = details.checked ? "ON" : "OFF";
          void act(eventUrl, { method: "POST", json: { type: c.event, value: next } });
        }}
        aria-label={c.label}
        className={`inline-flex items-center min-h-10 sm:min-h-0 cursor-pointer data-[disabled]:opacity-50 data-[disabled]:cursor-wait${isPending ? " opacity-70" : ""}`}
      >
        <Switch.Control className="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-neutral-300 dark:border-neutral-700 bg-neutral-200 dark:bg-neutral-800 transition-colors data-[state=checked]:border-amber-600 dark:data-[state=checked]:border-amber-400 data-[state=checked]:bg-amber-500">
          <Switch.Thumb className="pointer-events-none block h-4 w-4 translate-x-1 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-6" />
        </Switch.Control>
        <Switch.HiddenInput />
      </Switch.Root>
      <MachineRowActions machine={machine} busy={busy} act={act} />
    </div>
  );
};

const SliderRow = ({
  machine,
  deviceState,
  deviceIsOn,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly deviceIsOn: boolean;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const c = machine.control!;
  const min = c.min ?? 0;
  const max = c.max ?? 254;
  const fallback = Math.round((min + max) / 2);
  const serverVal = computeControlDisplay(machine, deviceState);
  const displayedServer = typeof serverVal === "number" ? serverVal : fallback;
  const [sliderSnap, sendSlider] = useMachineActor(() => createActor(sliderMachine));
  const shown = sliderSnap.value === "idle" ? displayedServer : sliderSnap.context.draft;
  const isPending = machine.sync?.state === "pending";
  const isColorTemp = c.property === "color_temp";
  const eventUrl = `/api/machines/coupling/${machine.id}/event`;
  const presets = useMemo(() => dedupePresets(c.presets ?? []), [c.presets]);

  const commit = (value: number): void => {
    sendSlider({ type: "commit", value });
    void act(eventUrl, { method: "POST", json: { type: c.event, value } })
      .finally(() => sendSlider({ type: "settled" }));
  };

  const trackCls = isColorTemp
    ? "relative h-2 flex-1 rounded-full bg-gradient-to-r from-sky-300/70 via-neutral-200/80 to-amber-400/80 dark:from-sky-400/35 dark:via-neutral-700/70 dark:to-amber-500/60 overflow-hidden"
    : "relative h-2 flex-1 rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden";
  const rangeCls = isColorTemp
    ? "absolute h-full bg-transparent"
    : deviceIsOn
      ? "absolute h-full bg-amber-500 rounded-full"
      : "absolute h-full bg-neutral-400 dark:bg-neutral-600 rounded-full";
  const thumbCls = deviceIsOn
    ? "block h-5 w-5 sm:h-4 sm:w-4 rounded-full border-2 border-amber-600 dark:border-amber-400 bg-white dark:bg-neutral-950 shadow cursor-grab active:cursor-grabbing focus:outline-none focus:ring-2 focus:ring-amber-500/50 transition-transform data-[dragging]:scale-125"
    : "block h-5 w-5 sm:h-4 sm:w-4 rounded-full border-2 border-neutral-400 dark:border-neutral-500 bg-white dark:bg-neutral-950 shadow cursor-grab active:cursor-grabbing focus:outline-none focus:ring-2 focus:ring-neutral-400/50 transition-transform data-[dragging]:scale-125";

  return (
    <div className="grid gap-1.5">
      <div className="flex items-center justify-between gap-2 h-6">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-medium text-neutral-600 dark:text-neutral-300 truncate">
            {formatControlShortLabel(c)}
          </span>
          {shouldShowSyncBadge(machine)
            ? <span className={couplingPillClass(machine)}>{formatCouplingBadge(machine)}</span>
            : null}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className={`font-mono text-xs font-semibold tabular-nums${isPending ? " opacity-60" : ""}`}>
            {formatSliderValue(c, shown)}
          </span>
          <MachineRowActions machine={machine} busy={busy} act={act} />
        </div>
      </div>

      {!isBoilerplateDescription(machine) && machine.description
        ? <p className="text-xs opacity-60 m-0">{machine.description}</p>
        : null}

      <Slider.Root
        min={min}
        max={max}
        value={[shown]}
        onValueChange={(details) => {
          const v = details.value[0];
          if (v !== undefined) sendSlider({ type: "input", value: v });
        }}
        onValueChangeEnd={(details) => {
          const v = details.value[0];
          if (v !== undefined) commit(v);
        }}
        aria-label={[c.label]}
      >
        <Slider.Control className="relative flex items-center h-10 sm:h-5 select-none touch-none">
          <Slider.Track className={trackCls}>
            <Slider.Range className={rangeCls} />
          </Slider.Track>
          <Slider.Thumb index={0} className={thumbCls}>
            <Slider.HiddenInput />
          </Slider.Thumb>
        </Slider.Control>
      </Slider.Root>

      {presets.length > 0
        ? (
          <div className="flex flex-wrap items-center gap-1">
            {presets.map((p) => {
              const active = shown === p.value;
              const chipCls = active
                ? "min-h-9 sm:min-h-0 px-2.5 py-1 sm:px-2 sm:py-0.5 rounded-md text-[11px] font-medium bg-neutral-200 dark:bg-neutral-800 text-neutral-900 dark:text-neutral-100 cursor-pointer"
                : "min-h-9 sm:min-h-0 px-2.5 py-1 sm:px-2 sm:py-0.5 rounded-md text-[11px] text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 hover:bg-neutral-200/50 dark:hover:bg-neutral-800/50 cursor-pointer transition-colors";
              return (
                <button
                  key={`${p.name}-${p.value}`}
                  type="button"
                  className={chipCls}
                  onClick={() => commit(p.value)}
                >
                  {p.name}
                </button>
              );
            })}
          </div>
        )
        : null}
    </div>
  );
};

const EnumRow = ({
  machine,
  deviceState,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const c = machine.control!;
  const values = c.values ?? [];
  const stateful = machine.sync !== undefined;
  const serverRaw = computeControlDisplay(machine, deviceState);
  const serverVal = typeof serverRaw === "string" && values.includes(serverRaw) ? serverRaw : (values[0] ?? "");
  const [cmdVal, setCmdVal] = useState(values[0] ?? "");
  const eventUrl = `/api/machines/coupling/${machine.id}/event`;
  const kind = selectEnumControlKind(values);
  const collection = useMemo(() => createListCollection({ items: [...values] }), [values]);
  const currentVal = stateful ? serverVal : cmdVal;

  const triggerValue = (next: string): void => {
    if (stateful) {
      void act(eventUrl, { method: "POST", json: { type: c.event, value: next } });
    } else {
      setCmdVal(next);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 min-h-7">
      <div className="flex items-center gap-2 h-6">
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          {formatControlShortLabel(c)}
        </span>
        {shouldShowSyncBadge(machine)
          ? <span className={couplingPillClass(machine)}>{formatCouplingBadge(machine)}</span>
          : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {kind === "segment"
          ? (
            <SegmentGroup.Root
              value={currentVal}
              disabled={busy}
              onValueChange={(details) => {
                if (details.value !== null) triggerValue(details.value);
              }}
              className="inline-flex flex-wrap rounded-md border border-neutral-300 dark:border-neutral-700 bg-neutral-200/40 dark:bg-neutral-950/60 p-0.5 gap-0.5"
            >
              {values.map((v) => (
                <SegmentGroup.Item
                  key={v}
                  value={v}
                  className="min-h-8 sm:min-h-0 inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer transition-colors text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 data-[state=checked]:bg-white dark:data-[state=checked]:bg-neutral-800 data-[state=checked]:text-neutral-900 dark:data-[state=checked]:text-neutral-100"
                >
                  <SegmentGroup.ItemText>{v}</SegmentGroup.ItemText>
                  <SegmentGroup.ItemControl />
                  <SegmentGroup.ItemHiddenInput />
                </SegmentGroup.Item>
              ))}
            </SegmentGroup.Root>
          )
          : (
            <Select.Root
              collection={collection}
              value={currentVal ? [currentVal] : []}
              disabled={busy}
              onValueChange={(details) => {
                const picked = details.value[0];
                if (picked !== undefined) triggerValue(picked);
              }}
              className="min-w-32"
            >
              <Select.Control>
                <Select.Trigger className="w-full min-h-10 sm:min-h-0 flex items-center justify-between gap-2 px-2 py-1 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 text-xs cursor-pointer">
                  <Select.ValueText placeholder="Select" />
                  <Select.Indicator className="text-[10px] opacity-60">▾</Select.Indicator>
                </Select.Trigger>
              </Select.Control>
              <Portal>
                <Select.Positioner className="z-50">
                  <Select.Content className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 shadow-lg p-1 grid gap-0.5 max-h-60 overflow-y-auto min-w-[var(--reference-width)]">
                    {collection.items.map((item) => (
                      <Select.Item
                        key={item}
                        item={item}
                        className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs cursor-pointer data-[highlighted]:bg-neutral-200/70 dark:data-[highlighted]:bg-neutral-800 data-[state=checked]:font-semibold"
                      >
                        <Select.ItemText>{item}</Select.ItemText>
                        <Select.ItemIndicator className="text-neutral-700 dark:text-neutral-200">✓</Select.ItemIndicator>
                      </Select.Item>
                    ))}
                  </Select.Content>
                </Select.Positioner>
              </Portal>
              <Select.HiddenSelect />
            </Select.Root>
          )}
        {!stateful
          ? (
            <button
              type="button"
              className={TW_BTN}
              disabled={busy}
              onClick={() => void act(eventUrl, { method: "POST", json: { type: c.event, value: cmdVal } })}
            >
              Run
            </button>
          )
          : null}
        <MachineRowActions machine={machine} busy={busy} act={act} />
      </div>
    </div>
  );
};

const NonPowerControlRow = ({
  machine,
  deviceState,
  deviceIsOn,
  zigbeeUrl,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly deviceIsOn: boolean;
  readonly zigbeeUrl: string;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const c = machine.control!;
  return (
    <div className="grid gap-2">
      {c.type === "slider"
        ? <SliderRow machine={machine} deviceState={deviceState} deviceIsOn={deviceIsOn} busy={busy} act={act} />
        : c.type === "toggle"
        ? (
          <div className="flex items-center justify-between gap-2 h-6">
            <span className="text-xs font-medium text-neutral-600 dark:text-neutral-300 truncate">
              {formatControlShortLabel(c)}
            </span>
            <PowerSwitch machine={machine} deviceState={deviceState} busy={busy} act={act} />
          </div>
        )
        : <EnumRow machine={machine} deviceState={deviceState} busy={busy} act={act} />}
      {machine.sync?.error
        ? <FailurePanel machineId={machine.id} error={machine.sync.error} zigbeeUrl={zigbeeUrl} act={act} />
        : null}
    </div>
  );
};

const DeviceControlCard = ({
  group,
  deviceState,
  zigbeeUrl,
  busy,
  act,
}: {
  readonly group: DeviceCouplingGroup;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly zigbeeUrl: string;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const powerShown = group.power !== undefined
    ? computeControlDisplay(group.power, deviceState)
    : deviceState?.state;
  const deviceIsOn = powerShown === "ON";
  const knownOff = powerShown === "OFF";

  return (
    <article
      className={`rounded-xl border p-4 grid grid-cols-1 gap-4 content-start min-w-0 transition-colors ${
        deviceIsOn
          ? "border-amber-600/40 dark:border-amber-500/35 bg-neutral-50 dark:bg-neutral-900"
          : "border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900"
      }`}
    >
      <div className="flex items-center justify-between gap-3 h-6 min-w-0">
        {zigbeeUrl
          ? (
            <a
              className="font-semibold text-sm tracking-tight truncate hover:underline"
              href={zigbeeUrl}
              target="_blank"
              rel="noreferrer"
              title="Open in Zigbee2MQTT"
            >
              {group.title}
            </a>
          )
          : <span className="font-semibold text-sm tracking-tight truncate">{group.title}</span>}
        {group.power !== undefined
          ? <PowerSwitch machine={group.power} deviceState={deviceState} busy={busy} act={act} />
          : null}
      </div>

      {group.power?.sync?.error
        ? <FailurePanel machineId={group.power.id} error={group.power.sync.error} zigbeeUrl={zigbeeUrl} act={act} />
        : null}

      {group.primary.length > 0
        ? (
          <div className={`grid gap-4 transition-opacity${knownOff ? " opacity-50 hover:opacity-85" : ""}`}>
            {group.primary.map((m) => (
              <NonPowerControlRow
                key={m.id}
                machine={m}
                deviceState={deviceState}
                deviceIsOn={deviceIsOn}
                zigbeeUrl={zigbeeUrl}
                busy={busy}
                act={act}
              />
            ))}
          </div>
        )
        : null}

      {group.secondary.length > 0
        ? (
          <div className="pt-3 border-t border-neutral-200 dark:border-neutral-800 grid gap-2.5">
            {group.secondary.map((m) => (
              <NonPowerControlRow
                key={m.id}
                machine={m}
                deviceState={deviceState}
                deviceIsOn={deviceIsOn}
                zigbeeUrl={zigbeeUrl}
                busy={busy}
                act={act}
              />
            ))}
          </div>
        )
        : null}
    </article>
  );
};

// ============================================================================
// 4. Section Cards & Create Modal (With Delightful Starter Templates)
// ============================================================================

const SuggestionCard = ({
  suggestion,
  busy,
  act,
}: {
  readonly suggestion: Suggestion;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => (
  <article className="rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-3.5 grid grid-cols-1 gap-2.5 content-start min-w-0">
    <div className="flex justify-between items-center gap-2">
      <span className="font-medium text-sm">{suggestion.label}</span>
      <span className={TW_PILL}>{suggestion.controlType}</span>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <button
        type="button"
        className={TW_BTN_SOLID}
        disabled={busy}
        onClick={() => void act(`/api/machines/coupling/${suggestion.id}`, { method: "PUT", text: suggestion.yaml })}
      >
        Add coupling
      </button>
      <Collapsible.Root className="w-full grid gap-2">
        <Collapsible.Trigger className="flex items-center gap-1 text-xs opacity-60 hover:opacity-100 cursor-pointer w-fit">
          <Collapsible.Indicator className="inline-block text-[10px] transition-transform data-[state=open]:rotate-90">
            ▸
          </Collapsible.Indicator>
          <span>YAML</span>
        </Collapsible.Trigger>
        <Collapsible.Content>
          <CodeScrollBox content={suggestion.yaml} maxHeightClass="max-h-48" />
        </Collapsible.Content>
      </Collapsible.Root>
    </div>
  </article>
);

const CreateMachineDialog = ({
  openSnapshot,
  sendDialog,
  busy,
  act,
}: {
  readonly openSnapshot: SnapshotFrom<typeof createDialogMachine>;
  readonly sendDialog: Actor<typeof createDialogMachine>["send"];
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const isOpen = openSnapshot.value !== "closed";
  const isSubmitting = openSnapshot.value === "submitting";
  const { kind, id, yaml, error } = openSnapshot.context;

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    sendDialog({ type: "submit" });
    let errMsg = "";
    const ok = await act(`/api/machines/${kind}/${id}`, {
      method: "PUT",
      text: yaml,
      onError: (msg) => {
        errMsg = msg;
      },
    });
    if (ok) {
      sendDialog({ type: "submit:ok" });
    } else {
      sendDialog({ type: "submit:fail", message: errMsg || "Validation failed" });
    }
  };

  return (
    <Dialog.Root
      open={isOpen}
      onOpenChange={(details) => {
        if (details.open) {
          sendDialog({ type: "open", kind: "coupling" });
        } else {
          sendDialog({ type: "close" });
        }
      }}
    >
      <Portal>
        <Dialog.Backdrop className={TW_DIALOG_BACKDROP} />
        <Dialog.Positioner className={TW_DIALOG_POSITIONER}>
          <Dialog.Content className={TW_DIALOG_CONTENT}>
            <div className="flex justify-between items-start gap-2">
              <div className="grid gap-1">
                <Dialog.Title className="text-base font-semibold">
                  Create machine
                </Dialog.Title>
                <Dialog.Description className="text-xs opacity-70">
                  Author an XState v6 machine in YAML.
                </Dialog.Description>
              </div>
              <Dialog.CloseTrigger type="button" className={TW_BTN_GHOST}>✕</Dialog.CloseTrigger>
            </div>

            <form className="grid gap-3" onSubmit={(e) => void onSubmit(e)}>
              <div className="flex flex-wrap items-center gap-2">
                <SegmentGroup.Root
                  value={kind}
                  onValueChange={(details) => {
                    if (details.value === "coupling" || details.value === "trajectory") {
                      sendDialog({ type: "setKind", kind: details.value });
                    }
                  }}
                  className="inline-flex rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-200/50 dark:bg-neutral-950/60 p-0.5 gap-0.5"
                >
                  {(["coupling", "trajectory"] as const).map((k) => (
                    <SegmentGroup.Item
                      key={k}
                      value={k}
                      className="min-h-8 sm:min-h-0 inline-flex items-center px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 data-[state=checked]:bg-white dark:data-[state=checked]:bg-neutral-800 data-[state=checked]:text-neutral-900 dark:data-[state=checked]:text-neutral-100"
                    >
                      <SegmentGroup.ItemText>{k}</SegmentGroup.ItemText>
                      <SegmentGroup.ItemControl />
                      <SegmentGroup.ItemHiddenInput />
                    </SegmentGroup.Item>
                  ))}
                </SegmentGroup.Root>
              </div>

              <Field.Root invalid={error.length > 0} required className="grid gap-1">
                <Field.Label className="text-xs font-medium opacity-75">Machine ID</Field.Label>
                <Field.Input
                  type="text"
                  className="w-full px-2.5 py-2 sm:py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm font-mono"
                  value={id}
                  onChange={(e) => sendDialog({ type: "editId", value: e.target.value })}
                  required
                />
              </Field.Root>

              <Field.Root invalid={error.length > 0} required className="grid gap-1">
                <Field.Label className="text-xs font-medium opacity-75">XState v6 YAML</Field.Label>
                <Field.Textarea
                  value={yaml}
                  onChange={(e) => sendDialog({ type: "editYaml", value: e.target.value })}
                  rows={12}
                  spellCheck={false}
                  className={TW_INPUT}
                  required
                />
                {error ? <Field.ErrorText className="text-xs text-red-600 dark:text-red-400">{error}</Field.ErrorText> : null}
              </Field.Root>

              <div className="flex justify-end gap-2">
                <Dialog.CloseTrigger type="button" className={TW_BTN}>Cancel</Dialog.CloseTrigger>
                <button type="submit" className={TW_BTN_SOLID} disabled={busy || isSubmitting}>
                  {isSubmitting ? "Creating..." : "Validate & Create"}
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Positioner>
      </Portal>
    </Dialog.Root>
  );
};

const DeviceCard = ({
  device,
  otaLabel,
  scalarLine,
  zigbeeDeviceUrl,
}: {
  readonly device: DiscoveredDevice;
  readonly otaLabel: string;
  readonly scalarLine: string;
  readonly zigbeeDeviceUrl: string;
}): JSX.Element => (
  <article className={TW_CARD}>
    <div className="flex justify-between items-center gap-2">
      {zigbeeDeviceUrl
        ? (
          <a
            className="font-semibold text-sm hover:underline"
            href={zigbeeDeviceUrl}
            target="_blank"
            rel="noreferrer"
            title="Open device in Zigbee2MQTT"
          >
            {humanizeDeviceName(device.friendlyName)} ↗
          </a>
        )
        : <span className="font-semibold text-sm">{humanizeDeviceName(device.friendlyName)}</span>}
      <div className="flex flex-wrap items-center gap-1.5">
        {device.vendor || device.model
          ? <span className={TW_PILL}>{[device.vendor, device.model].filter(Boolean).join(" · ")}</span>
          : null}
        {device.softwareBuildId ? <span className={TW_PILL}>fw {device.softwareBuildId}</span> : null}
      </div>
    </div>
    {device.description && device.description !== device.friendlyName
      ? <p className="text-xs opacity-65 m-0">{device.description}</p>
      : null}
    <div className="flex flex-wrap items-center gap-1.5">
      {device.controls.map((c) => <span key={c.property} className={TW_PILL}>{c.property}</span>)}
      {device.inputs.map((inp) => <span key={inp.property} className={TW_PILL}>in: {inp.property}</span>)}
      {otaLabel ? <span className={TW_PILL_ON}>{otaLabel}</span> : null}
    </div>
    {device.inputs.some((inp) => inp.values !== undefined && inp.values.length > 0)
      ? (
        <div className="grid gap-1">
          {device.inputs.filter((inp) => inp.values !== undefined && inp.values.length > 0).map((inp) => (
            <div key={inp.property} className="flex flex-wrap items-center gap-1 font-mono text-[11px] opacity-75">
              <span className="opacity-65">{inp.property}:</span>
              {inp.values!.map((v) => (
                <span key={v} className="px-1.5 py-0.5 rounded bg-neutral-200/70 dark:bg-neutral-800">{v}</span>
              ))}
            </div>
          ))}
        </div>
      )
      : null}
    <p className="font-mono text-xs opacity-65 m-0">{scalarLine}</p>
  </article>
);

const ContextScalarInput = ({
  machine,
  field,
  currentValue,
  editable,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly field: ContextFieldSchema;
  readonly currentValue: unknown;
  readonly editable: boolean;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const eventUrl = `/api/machines/${machine.kind}/${machine.id}/event`;
  const [draft, setDraft] = useState(() => (currentValue === undefined || currentValue === null ? "" : String(currentValue)));
  const [error, setError] = useState("");

  useEffect(() => {
    setDraft(currentValue === undefined || currentValue === null ? "" : String(currentValue));
    setError("");
  }, [currentValue]);

  const sendParsed = async (raw: string | boolean): Promise<void> => {
    const parsed = parseContextFieldInput(field, raw);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    setError("");
    if (parsed.value === currentValue) return;
    await act(eventUrl, {
      method: "POST",
      json: { type: "ui:set", key: field.key, value: parsed.value },
      onError: setError,
    });
  };

  if (!editable) {
    return (
      <div className="flex items-center justify-between gap-2 text-xs">
        <span className="opacity-70">{field.label}</span>
        <span className="font-mono">{currentValue === undefined ? "—" : String(currentValue)}</span>
      </div>
    );
  }

  if (field.type === "boolean") {
    return (
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs opacity-75">{field.label}</span>
        <Switch.Root
          checked={currentValue === true}
          disabled={busy}
          onCheckedChange={(details) => void sendParsed(details.checked)}
          aria-label={field.label}
          className="inline-flex items-center min-h-9 sm:min-h-0 cursor-pointer data-[disabled]:opacity-50"
        >
          <Switch.Control className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-neutral-300 dark:border-neutral-700 bg-neutral-200 dark:bg-neutral-800 transition-colors data-[state=checked]:border-amber-600 dark:data-[state=checked]:border-amber-400 data-[state=checked]:bg-amber-500">
            <Switch.Thumb className="pointer-events-none block h-3.5 w-3.5 translate-x-0.5 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-4" />
          </Switch.Control>
          <Switch.HiddenInput />
        </Switch.Root>
      </div>
    );
  }

  if (field.type === "string" && field.enumValues !== undefined && field.enumValues.length > 0) {
    const val = typeof currentValue === "string" ? currentValue : field.enumValues[0]!;
    if (selectEnumControlKind(field.enumValues) === "segment") {
      return (
        <div className="grid gap-1">
          <span className="text-xs opacity-75">{field.label}</span>
          <SegmentGroup.Root
            value={val}
            disabled={busy}
            onValueChange={(details) => {
              if (details.value !== null) void sendParsed(details.value);
            }}
            className="inline-flex flex-wrap rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-200/50 dark:bg-neutral-950/60 p-0.5 gap-0.5 w-fit"
          >
            {field.enumValues.map((opt) => (
              <SegmentGroup.Item
                key={opt}
                value={opt}
                className="min-h-8 sm:min-h-0 inline-flex items-center px-2.5 py-1 rounded-md text-xs font-mono cursor-pointer text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 data-[state=checked]:bg-white dark:data-[state=checked]:bg-neutral-800 data-[state=checked]:text-neutral-900 dark:data-[state=checked]:text-neutral-100"
              >
                <SegmentGroup.ItemText>{opt}</SegmentGroup.ItemText>
                <SegmentGroup.ItemControl />
                <SegmentGroup.ItemHiddenInput />
              </SegmentGroup.Item>
            ))}
          </SegmentGroup.Root>
          {error ? <span className="text-[11px] text-red-600 dark:text-red-400">{error}</span> : null}
        </div>
      );
    }
    const collection = createListCollection({ items: [...field.enumValues] });
    return (
      <div className="grid gap-1">
        <Select.Root
          collection={collection}
          value={[val]}
          disabled={busy}
          onValueChange={(details) => {
            const next = details.value[0];
            if (next !== undefined) void sendParsed(next);
          }}
        >
          <Select.Label className="text-xs opacity-75">{field.label}</Select.Label>
          <Select.Control>
            <Select.Trigger className={`${TW_BTN} justify-between w-full font-mono`}>
              <Select.ValueText />
              <Select.Indicator>▾</Select.Indicator>
            </Select.Trigger>
          </Select.Control>
          <Portal>
            <Select.Positioner>
              <Select.Content className="z-50 rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-1 shadow-xl grid gap-0.5">
                {field.enumValues.map((opt) => (
                  <Select.Item
                    key={opt}
                    item={opt}
                    className="px-2.5 py-1.5 rounded text-xs font-mono cursor-pointer hover:bg-neutral-200/70 dark:hover:bg-neutral-800 data-[state=checked]:font-semibold"
                  >
                    <Select.ItemText>{opt}</Select.ItemText>
                  </Select.Item>
                ))}
              </Select.Content>
            </Select.Positioner>
          </Portal>
          <Select.HiddenSelect />
        </Select.Root>
        {error ? <span className="text-[11px] text-red-600 dark:text-red-400">{error}</span> : null}
      </div>
    );
  }

  const isNumeric = field.type === "integer" || field.type === "number";
  return (
    <form
      className="grid gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        void sendParsed(draft);
      }}
    >
      <Field.Root invalid={error.length > 0} className="grid gap-1">
        <div className="flex items-center justify-between gap-2">
          <Field.Label className="text-xs opacity-75">{field.label}</Field.Label>
          <Field.Input
            type={isNumeric ? "number" : "text"}
            step={field.type === "integer" ? 1 : "any"}
            min={field.minimum}
            max={field.maximum}
            disabled={busy}
            value={draft}
            onChange={(e) => {
              setDraft(e.target.value);
              if (error.length > 0) setError("");
            }}
            onBlur={() => void sendParsed(draft)}
            className="w-24 px-2 py-1 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 font-mono text-xs text-right focus:outline-none focus:border-neutral-500 dark:focus:border-neutral-400"
          />
        </div>
        {error ? <Field.ErrorText className="text-[11px] text-red-600 dark:text-red-400 text-right">{error}</Field.ErrorText> : null}
      </Field.Root>
    </form>
  );
};

const PHASE_BAR_TONES = [
  "bg-sky-500/20 dark:bg-sky-400/20 text-sky-900 dark:text-sky-200",
  "bg-indigo-500/20 dark:bg-indigo-400/20 text-indigo-900 dark:text-indigo-200",
  "bg-teal-500/20 dark:bg-teal-400/20 text-teal-900 dark:text-teal-200",
  "bg-neutral-300/60 dark:bg-neutral-700/60 text-neutral-800 dark:text-neutral-200",
] as const;

const TrajectoryVisualBar = ({
  visual,
  phaseOrder,
  disabled,
}: {
  readonly visual: TrajectoryVisual;
  readonly phaseOrder: ReadonlyArray<string>;
  readonly disabled: boolean;
}): JSX.Element => {
  const toneFor = (phase: string, active: boolean): string => {
    if (active) {
      return "bg-amber-500/35 dark:bg-amber-400/35 text-amber-950 dark:text-amber-100 font-semibold";
    }
    const idx = Math.max(0, phaseOrder.indexOf(phase));
    return PHASE_BAR_TONES[idx % PHASE_BAR_TONES.length]!;
  };

  if (visual.kind === "timeline24h") {
    const nowPct = (visual.nowMinute / 1440) * 100;
    const sunsetPct = (visual.sunsetMinute / 1440) * 100;
    return (
      <div className={`grid grid-cols-1 gap-1 min-w-0${disabled ? " opacity-60" : ""}`}>
        <div className="relative h-6 rounded-md overflow-hidden border border-neutral-300/80 dark:border-neutral-700/80 bg-neutral-200/50 dark:bg-neutral-950/60">
          {visual.segments.map((seg) => {
            const leftPct = (seg.startMinute / 1440) * 100;
            const widthPct = ((seg.endMinute - seg.startMinute) / 1440) * 100;
            const span = seg.endMinute - seg.startMinute;
            const rangeLabel = `${formatMinuteOfDay(seg.startMinute)}–${seg.endMinute === 1440 ? "24:00" : formatMinuteOfDay(seg.endMinute)}`;
            return (
              <div
                key={`${seg.phase}-${seg.startMinute}`}
                title={`${seg.phase} (${rangeLabel})`}
                style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                className={`absolute inset-y-0 border-r border-white/60 dark:border-neutral-900/70 last:border-r-0 flex items-center justify-center px-1 overflow-hidden ${toneFor(seg.phase, seg.active)}`}
              >
                {span >= 150
                  ? <span className="font-mono text-[10px] truncate">{seg.phase}</span>
                  : null}
              </div>
            );
          })}
          <div
            title={`Sunset ${visual.sunsetLabel}`}
            style={{ left: `${sunsetPct}%` }}
            className="pointer-events-none absolute inset-y-0 w-px border-l border-dashed border-amber-700/80 dark:border-amber-300/80"
          />
          <div
            title={`Now ${formatMinuteOfDay(visual.nowMinute)}`}
            style={{ left: `${nowPct}%` }}
            className="pointer-events-none absolute inset-y-0 w-0.5 -ml-px bg-neutral-900 dark:bg-white"
          />
        </div>
        <div className="flex justify-between items-center font-mono text-[10px] opacity-55 select-none">
          <span>00:00</span>
          <span>06:00</span>
          <span>12:00</span>
          <span>18:00</span>
          <span>24:00</span>
        </div>
      </div>
    );
  }

  return (
    <div className={`grid grid-cols-1 gap-1 min-w-0${disabled ? " opacity-60" : ""}`}>
      <div className="h-6 rounded-md overflow-hidden flex border border-neutral-300/80 dark:border-neutral-700/80 bg-neutral-200/50 dark:bg-neutral-950/60">
        {visual.segments.map((seg) => (
          <div
            key={seg.phase}
            title={`${seg.phase} (${seg.label})`}
            style={{ flexGrow: seg.durationMs, flexBasis: 0 }}
            className={`min-w-0 border-r border-white/60 dark:border-neutral-900/70 last:border-r-0 flex items-center justify-center px-1.5 overflow-hidden ${toneFor(seg.phase, seg.active)}`}
          >
            <span className="font-mono text-[10px] truncate">{seg.phase} {seg.label}</span>
          </div>
        ))}
      </div>
      <div className="flex justify-between items-center font-mono text-[10px] opacity-55">
        <span>Cycle</span>
        <span>{formatDurationMs(visual.totalMs)}</span>
      </div>
    </div>
  );
};

const TrajectoryDetails = ({
  machine,
  world,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly world: WorldClock;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const summary = useMemo(
    () =>
      summarizeTrajectory(
        machine.definition as StateNodeJSON & { readonly delays?: unknown },
        machine.stateValue,
        machine.context,
        world,
      ),
    [machine.definition, machine.stateValue, machine.context, world],
  );
  const disabled = machine.enabled === false;

  return (
    <>
      {summary.devices.length > 0
        ? (
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {summary.devices.map((dev) => (
              <span
                key={dev}
                className="font-mono text-[11px] px-2 py-0.5 rounded-md bg-neutral-200/70 dark:bg-neutral-800/90 text-neutral-700 dark:text-neutral-300"
              >
                {dev}
              </span>
            ))}
          </div>
        )
        : null}

      {summary.visual !== undefined
        ? (
          <TrajectoryVisualBar
            visual={summary.visual}
            phaseOrder={summary.phases.map((p) => p.name)}
            disabled={disabled}
          />
        )
        : null}

      {summary.phases.length > 0
        ? (
          <div className={`grid grid-cols-1 gap-1.5 min-w-0${disabled ? " opacity-60" : ""}`}>
            {summary.phases.map((phase) => (
              <div
                key={phase.name}
                data-phase={phase.name}
                data-active={phase.active ? "true" : "false"}
                className={phase.active
                  ? "rounded-lg border border-amber-600/70 dark:border-amber-400/70 bg-amber-500/12 px-2.5 py-2 grid grid-cols-1 gap-0.5 min-w-0"
                  : "rounded-lg border border-neutral-200 dark:border-neutral-800 bg-white/50 dark:bg-neutral-950/35 px-2.5 py-2 grid grid-cols-1 gap-0.5 min-w-0"}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 min-w-0">
                  <span className="font-mono text-xs font-semibold flex items-center gap-1.5">
                    {phase.active
                      ? <span className="text-amber-600 dark:text-amber-400" aria-hidden="true">●</span>
                      : null}
                    <span>{phase.name}</span>
                  </span>
                  {phase.window
                    ? <span className="font-mono text-[11px] opacity-70">{phase.window}</span>
                    : null}
                </div>
                {phase.effects.length > 0
                  ? (
                    <div className="font-mono text-[11px] text-neutral-600 dark:text-neutral-300">
                      {phase.effects.join(" · ")}
                    </div>
                  )
                  : <div className="text-[11px] opacity-45">Idle</div>}
              </div>
            ))}
          </div>
        )
        : null}

      <MachineContextFields machine={machine} busy={busy} act={act} />

      <Collapsible.Root className="pt-2 border-t border-neutral-200 dark:border-neutral-800 grid grid-cols-1 gap-2 min-w-0">
        <Collapsible.Trigger className="flex items-center gap-1.5 text-xs opacity-60 hover:opacity-100 cursor-pointer w-fit">
          <Collapsible.Indicator className="inline-block text-[10px] transition-transform data-[state=open]:rotate-90">
            ▸
          </Collapsible.Indicator>
          <span>Statechart</span>
        </Collapsible.Trigger>
        <Collapsible.Content>
          <StateBoxes parent={summary.phaseContainer} activeValue={summary.phaseActiveValue} hideUiPlumbing />
        </Collapsible.Content>
      </Collapsible.Root>
    </>
  );
};

const MachineContextFields = ({
  machine,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element | null => {
  const fields = useMemo(
    () => extractMachineContextFields(machine.definition as StateNodeJSON & { readonly schemas?: unknown }),
    [machine.definition],
  );
  const actions = useMemo(
    () => extractMachineEventActions(machine.definition as StateNodeJSON & { readonly schemas?: unknown }),
    [machine.definition],
  );
  const editable = useMemo(() => machineAcceptsEvent(machine.definition, "ui:set"), [machine.definition]);
  if (fields.length === 0 && actions.length === 0) return null;
  const eventUrl = `/api/machines/${machine.kind}/${machine.id}/event`;
  return (
    <div className="grid grid-cols-1 gap-2.5 pt-2 border-t border-neutral-200 dark:border-neutral-800 min-w-0">
      {actions.length > 0
        ? (
          <div className="flex flex-wrap gap-1.5">
            {actions.map((action) => (
              <button
                key={action.type}
                type="button"
                className={TW_BTN}
                disabled={busy}
                onClick={() => void act(eventUrl, { method: "POST", json: { type: action.type } })}
              >
                {action.label}
              </button>
            ))}
          </div>
        )
        : null}
      {fields.map((field) => (
        <ContextScalarInput
          key={field.key}
          machine={machine}
          field={field}
          currentValue={machine.context?.[field.key]}
          editable={editable}
          busy={busy}
          act={act}
        />
      ))}
    </div>
  );
};

const TokenFilterBar = ({
  tokens,
  query,
  selectedTokens,
  shownCount,
  totalCount,
  onQueryChange,
  onSelectedTokensChange,
  onClear,
}: {
  readonly tokens: ReadonlyArray<string>;
  readonly query: string;
  readonly selectedTokens: ReadonlyArray<string>;
  readonly shownCount: number;
  readonly totalCount: number;
  readonly onQueryChange: (value: string) => void;
  readonly onSelectedTokensChange: (values: ReadonlyArray<string>) => void;
  readonly onClear: () => void;
}): JSX.Element | null => {
  const active = query.trim().length > 0 || selectedTokens.length > 0;
  if (totalCount === 0 && !active) return null;

  const visibleTokens = Array.from(new Set([...tokens, ...selectedTokens]));

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Field.Root className="flex-1 min-w-48">
          <Field.Label className="sr-only">Filter by name or token</Field.Label>
          <Field.Input
            type="search"
            placeholder="Filter by room, role, or qualifier..."
            className="w-full px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 text-xs font-mono focus:outline-none focus:border-neutral-500 dark:focus:border-neutral-400"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
          />
        </Field.Root>
        {active
          ? (
            <div className="flex items-center gap-2">
              <span className="font-mono text-xs opacity-60">{shownCount}/{totalCount}</span>
              <button type="button" className={TW_BTN_GHOST} onClick={onClear}>
                Clear
              </button>
            </div>
          )
          : null}
      </div>
      {visibleTokens.length > 0
        ? (
          <ToggleGroup.Root
            multiple
            value={[...selectedTokens]}
            onValueChange={(details) => onSelectedTokensChange(details.value)}
            className="flex flex-wrap items-center gap-1.5"
          >
            {visibleTokens.map((token) => (
              <ToggleGroup.Item
                key={token}
                value={token}
                className="inline-flex items-center min-h-8 sm:min-h-0 px-2.5 py-1 sm:py-0.5 rounded-full text-[11px] font-mono leading-none cursor-pointer border border-neutral-300 dark:border-neutral-700 text-neutral-600 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 hover:border-neutral-400 dark:hover:border-neutral-500 data-[state=on]:border-neutral-900 dark:data-[state=on]:border-neutral-200 data-[state=on]:bg-neutral-900 dark:data-[state=on]:bg-neutral-100 data-[state=on]:text-white dark:data-[state=on]:text-neutral-950 transition-colors"
              >
                {token}
              </ToggleGroup.Item>
            ))}
          </ToggleGroup.Root>
        )
        : null}
    </div>
  );
};

// ============================================================================
// 5. Root Application & Browser Mount
// ============================================================================

const TAB_TRIGGER_CLS =
  "inline-flex items-center gap-2 min-h-11 sm:min-h-0 px-3 py-2 text-sm font-medium border-b-2 border-transparent cursor-pointer text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 data-[selected]:text-neutral-900 dark:data-[selected]:text-neutral-100 data-[selected]:border-neutral-900 dark:data-[selected]:border-neutral-100 transition-colors";

export const SmarthomeApp = ({ initial }: { readonly initial: InitialPayload }): JSX.Element => {
  const [snapshot, setSnapshot] = useState<LiveStateSnapshot>(initial.snapshot);
  const [streamSnap, sendStream] = useMachineActor(() => createActor(streamMachine));
  const [createSnap, sendCreate] = useMachineActor(() => createActor(createDialogMachine));
  const [inFlight, setInFlight] = useState(0);
  const [filterQuery, setFilterQuery] = useState("");
  const [selectedTokens, setSelectedTokens] = useState<ReadonlyArray<string>>([]);
  const prevSnapshotRef = useRef<LiveStateSnapshot>(initial.snapshot);
  const streamCtrlRef = useRef<EventStreamController | undefined>(undefined);
  const streamState = streamSnap.value as StreamState;
  const busy = inFlight > 0;
  const clearFilter = useCallback((): void => {
    setFilterQuery("");
    setSelectedTokens([]);
  }, []);

  useEffect(() => {
    const ctrl = startEventStream({
      url: "/api/events",
      onOpen: () => sendStream({ type: "stream:open" }),
      onError: () => sendStream({ type: "stream:error" }),
      onMessage: (raw) => {
        try {
          const next = JSON.parse(raw) as LiveStateSnapshot;
          sendStream({ type: "stream:message" });
          setSnapshot((cur) => applySnapshot(cur, next));
        } catch {
          // Ignore malformed SSE frames.
        }
      },
    });
    streamCtrlRef.current = ctrl;

    const onVisibilityChange = (): void => {
      if (document.visibilityState === "visible") ctrl.wake();
    };
    const onOnline = (): void => ctrl.reconnectNow();
    const onPageShow = (ev: PageTransitionEvent): void => {
      if (ev.persisted) ctrl.reconnectNow();
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("pageshow", onPageShow);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pageshow", onPageShow);
      streamCtrlRef.current = undefined;
      ctrl.dispose();
    };
  }, [sendStream]);

  useEffect(() => {
    const prev = prevSnapshotRef.current;
    if (prev.seq === snapshot.seq) return;
    prevSnapshotRef.current = snapshot;
    for (const notice of collectNewNotices(prev, snapshot)) {
      toaster.create({
        id: notice.id,
        title: notice.title,
        description: notice.description,
        type: notice.type,
      });
    }
  }, [snapshot]);

  const act: ActFn = async (url, { method = "POST", json, text, onError } = {}) => {
    setInFlight((n) => n + 1);
    onError?.("");
    try {
      const init: RequestInit = { method };
      if (json !== undefined) {
        init.headers = { "content-type": "application/json" };
        init.body = JSON.stringify(json);
      } else if (text !== undefined) {
        init.headers = { "content-type": "text/yaml" };
        init.body = text;
      }
      const res = await fetch(url, init);
      if (!res.ok) {
        const data = await res.json().catch(() => ({ error: res.statusText })) as { readonly error?: string };
        const msg = data.error || "Request failed";
        onError?.(msg);
        if (onError === undefined) {
          toaster.create({ title: "Request failed", description: msg, type: "error" });
        }
        return false;
      }
      const data = await res.json().catch(() => undefined) as { readonly snapshot?: LiveStateSnapshot } | undefined;
      if (data?.snapshot) {
        setSnapshot((cur) => applySnapshot(cur, data.snapshot));
      }
      return true;
    } finally {
      setInFlight((n) => Math.max(0, n - 1));
    }
  };

  const refreshLogs = async (): Promise<void> => {
    const res = await fetch("/api/logs");
    if (!res.ok) return;
    const logs = await res.json() as LiveStateSnapshot["logs"];
    setSnapshot((cur) => ({ ...cur, logs }));
  };

  const grouped = useMemo(() => groupCouplingsByDevice(snapshot.couplings), [snapshot.couplings]);
  const couplingTokens = useMemo(
    () =>
      collectFilterTokens([
        ...grouped.groups.map((g) => g.device),
        ...grouped.ungrouped.map((m) => m.id),
        ...snapshot.suggestions.map((s) => s.device),
      ]),
    [grouped, snapshot.suggestions],
  );
  const trajectoryTokens = useMemo(
    () => collectFilterTokens(snapshot.trajectories.map((m) => m.id)),
    [snapshot.trajectories],
  );
  const deviceTokens = useMemo(
    () => collectFilterTokens(snapshot.devices.map((d) => d.friendlyName)),
    [snapshot.devices],
  );
  const filteredGroups = useMemo(
    () =>
      grouped.groups.filter((g) => {
        const desc = [
          g.title,
          g.power?.description,
          ...g.primary.map((m) => m.description),
          ...g.secondary.map((m) => m.description),
        ]
          .filter(Boolean)
          .join(" ");
        return matchesTokenFilter(g.device, desc, filterQuery, selectedTokens);
      }),
    [grouped.groups, filterQuery, selectedTokens],
  );
  const filteredUngrouped = useMemo(
    () =>
      grouped.ungrouped.filter((m) => matchesTokenFilter(m.id, m.description, filterQuery, selectedTokens)),
    [grouped.ungrouped, filterQuery, selectedTokens],
  );
  const filteredSuggestions = useMemo(
    () =>
      snapshot.suggestions.filter((s) =>
        matchesTokenFilter(s.device, `${s.id} ${s.label} ${s.description}`, filterQuery, selectedTokens),
      ),
    [snapshot.suggestions, filterQuery, selectedTokens],
  );
  const filteredTrajectories = useMemo(
    () =>
      snapshot.trajectories.filter((m) => matchesTokenFilter(m.id, m.description, filterQuery, selectedTokens)),
    [snapshot.trajectories, filterQuery, selectedTokens],
  );
  const enabledTrajectories = useMemo(
    () => snapshot.trajectories.filter((m) => m.enabled === true),
    [snapshot.trajectories],
  );
  const disableAllTrajectories = async (): Promise<void> => {
    await Promise.all(
      enabledTrajectories.map((m) =>
        act(`/api/machines/trajectory/${m.id}/event`, {
          method: "POST",
          json: { type: "ui:disable" },
        }),
      ),
    );
  };
  const filteredDevices = useMemo(
    () =>
      snapshot.devices.filter((d) =>
        matchesTokenFilter(
          d.friendlyName,
          `${d.description} ${d.vendor} ${d.model} ${d.ieeeAddress ?? ""}`,
          filterQuery,
          selectedTokens,
        ),
      ),
    [snapshot.devices, filterQuery, selectedTokens],
  );
  const deviceIeeeByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of snapshot.devices) {
      if (d.ieeeAddress) map.set(d.friendlyName, d.ieeeAddress);
    }
    return map;
  }, [snapshot.devices]);
  const headerDegraded = streamState === "reconnecting" || snapshot.brokerState === "disconnected";
  const logsText = useMemo(
    () => snapshot.logs.map((l) => `${l.ts} [${l.tag}] ${l.msg}`).join("\n") || "No events logged yet.",
    [snapshot.logs],
  );

  return (
    <>
      <main className="max-w-5xl mx-auto p-4 sm:p-6 grid grid-cols-1 gap-5 sm:gap-6">
        <header className="flex flex-wrap justify-between items-center gap-3 pb-3 border-b border-neutral-200 dark:border-neutral-800">
          <div className="grid gap-0.5">
            <h1 className="text-xl font-semibold tracking-tight m-0">smarthome</h1>
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <div className={headerDegraded ? "font-mono text-xs text-amber-600 dark:text-amber-400" : "font-mono text-xs opacity-55"}>
                {formatHeaderStatus(snapshot, streamState)}
              </div>
              {streamState === "reconnecting"
                ? (
                  <button
                    type="button"
                    className="font-mono text-xs underline underline-offset-2 text-amber-700 dark:text-amber-300 hover:opacity-80 cursor-pointer"
                    onClick={() => streamCtrlRef.current?.reconnectNow()}
                  >
                    Reconnect
                  </button>
                )
                : null}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {initial.zigbeeUrl
              ? (
                <a className={TW_BTN_GHOST} href={initial.zigbeeUrl} target="_blank" rel="noreferrer">
                  Zigbee2MQTT ↗
                </a>
              )
              : null}
            <button
              type="button"
              className={TW_BTN}
              onClick={() => sendCreate({ type: "open", kind: "coupling" })}
            >
              + New machine
            </button>
          </div>
        </header>

        <Tabs.Root defaultValue="couplings" className="grid grid-cols-1 gap-5 sm:gap-6 min-w-0">
          <Tabs.List className="sticky top-0 z-20 -mx-4 px-4 sm:static sm:mx-0 sm:px-0 bg-white/95 dark:bg-neutral-950/95 backdrop-blur-xs flex flex-wrap gap-1 border-b border-neutral-200 dark:border-neutral-800">
            <Tabs.Trigger value="couplings" className={TAB_TRIGGER_CLS}>
              <span>Couplings</span>
              <span className="font-mono text-xs opacity-55">{grouped.groups.length + grouped.ungrouped.length}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="trajectories" className={TAB_TRIGGER_CLS}>
              <span>Trajectories</span>
              <span className="font-mono text-xs opacity-55">{snapshot.trajectories.length}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="devices" className={TAB_TRIGGER_CLS}>
              <span>Devices</span>
              <span className="font-mono text-xs opacity-55">{snapshot.devices.length}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="logs" className={TAB_TRIGGER_CLS}>
              <span>Logs</span>
              <span className="font-mono text-xs opacity-55">{snapshot.logs.length}</span>
            </Tabs.Trigger>
          </Tabs.List>

          <Tabs.Content value="couplings" className="grid grid-cols-1 gap-6 min-w-0">
            <TokenFilterBar
              tokens={couplingTokens}
              query={filterQuery}
              selectedTokens={selectedTokens}
              shownCount={filteredGroups.length + filteredUngrouped.length}
              totalCount={grouped.groups.length + grouped.ungrouped.length}
              onQueryChange={setFilterQuery}
              onSelectedTokensChange={setSelectedTokens}
              onClear={clearFilter}
            />
            {grouped.groups.length === 0 && grouped.ungrouped.length === 0
              ? (
                <div className={TW_CARD}>
                  <p className="text-sm font-medium m-0">No active couplings yet</p>
                  <p className="text-xs opacity-65 m-0">
                    Pick a discovered device control below, or create a custom coupling.
                  </p>
                  <div>
                    <button
                      type="button"
                      className={TW_BTN}
                      onClick={() => sendCreate({ type: "open", kind: "coupling" })}
                    >
                      + New coupling
                    </button>
                  </div>
                </div>
              )
              : filteredGroups.length === 0 && filteredUngrouped.length === 0
              ? (
                <div className={TW_CARD}>
                  <p className="text-sm font-medium m-0">No matching couplings</p>
                  <div>
                    <button type="button" className={TW_BTN} onClick={clearFilter}>
                      Clear filter
                    </button>
                  </div>
                </div>
              )
              : (
                <div className={TW_GRID}>
                  {filteredGroups.map((group) => (
                    <DeviceControlCard
                      key={group.device}
                      group={group}
                      deviceState={snapshot.deviceStates[group.device]}
                      zigbeeUrl={buildZigbeeDeviceUrl(initial.zigbeeUrl, deviceIeeeByName.get(group.device), "exposes")}
                      busy={busy}
                      act={act}
                    />
                  ))}
                  {filteredUngrouped.map((m) => (
                    <article key={m.id} className={TW_CARD}>
                      <div className="flex items-center justify-between gap-2 h-6 min-w-0">
                        <span className="font-semibold text-sm truncate" title={m.id}>{m.id}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {shouldShowSyncBadge(m)
                            ? <span className={couplingPillClass(m)}>{formatCouplingBadge(m)}</span>
                            : null}
                          <MachineRowActions machine={m} busy={busy} act={act} />
                        </div>
                      </div>
                      {m.description ? <p className="text-xs opacity-65 m-0">{m.description}</p> : null}
                      <MachineContextFields machine={m} busy={busy} act={act} />
                      {m.sync?.error
                        ? <FailurePanel machineId={m.id} error={m.sync.error} zigbeeUrl={initial.zigbeeUrl} act={act} />
                        : null}
                    </article>
                  ))}
                </div>
              )}

            {filteredSuggestions.length > 0
              ? (
                <Collapsible.Root
                  defaultOpen={snapshot.couplings.length === 0}
                  className="pt-2 border-t border-neutral-200 dark:border-neutral-800 grid gap-3"
                >
                  <Collapsible.Trigger className="flex items-center gap-2 min-h-10 sm:min-h-0 text-xs font-medium text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100 cursor-pointer w-fit">
                    <Collapsible.Indicator className="inline-block text-[10px] transition-transform data-[state=open]:rotate-90">
                      ▸
                    </Collapsible.Indicator>
                    <span>Suggested couplings</span>
                    <span className="font-mono opacity-70">({filteredSuggestions.length})</span>
                  </Collapsible.Trigger>
                  <Collapsible.Content>
                    <div className={TW_GRID}>
                      {filteredSuggestions.map((s) => (
                        <SuggestionCard key={s.id} suggestion={s} busy={busy} act={act} />
                      ))}
                    </div>
                  </Collapsible.Content>
                </Collapsible.Root>
              )
              : null}
          </Tabs.Content>

          <Tabs.Content value="trajectories" className="grid grid-cols-1 gap-3 min-w-0">
            <TokenFilterBar
              tokens={trajectoryTokens}
              query={filterQuery}
              selectedTokens={selectedTokens}
              shownCount={filteredTrajectories.length}
              totalCount={snapshot.trajectories.length}
              onQueryChange={setFilterQuery}
              onSelectedTokensChange={setSelectedTokens}
              onClear={clearFilter}
            />
            {enabledTrajectories.length > 0
              ? (
                <div className="flex justify-end">
                  <button
                    type="button"
                    className={TW_BTN}
                    disabled={busy}
                    onClick={() => void disableAllTrajectories()}
                  >
                    Disable all ({enabledTrajectories.length})
                  </button>
                </div>
              )
              : null}
            {snapshot.trajectories.length === 0
              ? (
                <div className={TW_CARD}>
                  <p className="text-sm font-medium m-0">No active trajectories yet</p>
                  <p className="text-xs opacity-65 m-0">
                    Trajectories are authored explicitly as XState v6 YAML.
                  </p>
                  <div>
                    <button
                      type="button"
                      className={TW_BTN}
                      onClick={() => sendCreate({ type: "open", kind: "trajectory" })}
                    >
                      + New trajectory
                    </button>
                  </div>
                </div>
              )
              : filteredTrajectories.length === 0
              ? (
                <div className={TW_CARD}>
                  <p className="text-sm font-medium m-0">No matching trajectories</p>
                  <div>
                    <button type="button" className={TW_BTN} onClick={clearFilter}>
                      Clear filter
                    </button>
                  </div>
                </div>
              )
              : (
                <div className={TW_GRID}>
                  {filteredTrajectories.map((m) => (
                    <article key={m.id} className={TW_CARD}>
                      <div className="flex justify-between items-center gap-2 h-6 min-w-0">
                        <span className="font-semibold text-sm truncate" title={m.id}>{m.id}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className={m.enabled === true ? TW_PILL_ON : TW_PILL}>
                            {formatTrajectoryStateBadge(m)}
                          </span>
                          {m.enabled !== undefined
                            ? (
                              <Switch.Root
                                checked={m.enabled}
                                disabled={busy}
                                onCheckedChange={(details) =>
                                  void act(`/api/machines/trajectory/${m.id}/event`, {
                                    method: "POST",
                                    json: { type: details.checked ? "ui:enable" : "ui:disable" },
                                  })
                                }
                                aria-label={`Toggle ${m.id}`}
                                className="inline-flex items-center min-h-10 sm:min-h-0 cursor-pointer data-[disabled]:opacity-50"
                              >
                                <Switch.Control className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-neutral-300 dark:border-neutral-700 bg-neutral-200 dark:bg-neutral-800 transition-colors data-[state=checked]:border-amber-600 dark:data-[state=checked]:border-amber-400 data-[state=checked]:bg-amber-500">
                                  <Switch.Thumb className="pointer-events-none block h-3.5 w-3.5 translate-x-0.5 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-4" />
                                </Switch.Control>
                                <Switch.HiddenInput />
                              </Switch.Root>
                            )
                            : null}
                          <MachineRowActions machine={m} busy={busy} act={act} />
                        </div>
                      </div>
                      {m.description ? <p className="text-xs opacity-65 m-0">{m.description}</p> : null}
                      <TrajectoryDetails machine={m} world={snapshot.world} busy={busy} act={act} />
                    </article>
                  ))}
                </div>
              )}
          </Tabs.Content>

          <Tabs.Content value="devices" className="grid grid-cols-1 gap-3 min-w-0">
            <TokenFilterBar
              tokens={deviceTokens}
              query={filterQuery}
              selectedTokens={selectedTokens}
              shownCount={filteredDevices.length}
              totalCount={snapshot.devices.length}
              onQueryChange={setFilterQuery}
              onSelectedTokensChange={setSelectedTokens}
              onClear={clearFilter}
            />
            {snapshot.devices.length === 0
              ? (
                <p className="text-sm opacity-65 m-0">
                  Waiting for devices from <code className="font-mono">zigbee2mqtt/bridge/devices</code>.
                </p>
              )
              : filteredDevices.length === 0
              ? (
                <div className={TW_CARD}>
                  <p className="text-sm font-medium m-0">No matching devices</p>
                  <div>
                    <button type="button" className={TW_BTN} onClick={clearFilter}>
                      Clear filter
                    </button>
                  </div>
                </div>
              )
              : (
                <div className={TW_GRID}>
                  {filteredDevices.map((d) => {
                    const summary = snapshot.deviceSummaries[d.friendlyName] ??
                      { otaLabel: "", scalarLine: "No live state reported yet." };
                    return (
                      <DeviceCard
                        key={d.friendlyName}
                        device={d}
                        otaLabel={summary.otaLabel}
                        scalarLine={summary.scalarLine}
                        zigbeeDeviceUrl={buildZigbeeDeviceUrl(initial.zigbeeUrl, d.ieeeAddress, "info")}
                      />
                    );
                  })}
                </div>
              )}
          </Tabs.Content>

          <Tabs.Content value="logs" className="grid grid-cols-1 gap-3 min-w-0">
            <div className="flex justify-between items-center gap-2">
              <span className="text-xs opacity-60">Recent runtime events</span>
              <div className="flex items-center gap-1.5">
                <button type="button" className={TW_BTN} onClick={() => void refreshLogs()}>
                  Refresh
                </button>
                <a className={TW_BTN_GHOST} href="/api/logs" target="_blank" rel="noreferrer">
                  JSON ↗
                </a>
              </div>
            </div>
            <CodeScrollBox content={logsText} maxHeightClass="max-h-96" />
          </Tabs.Content>
        </Tabs.Root>

        <footer className="pt-3 border-t border-neutral-200 dark:border-neutral-800 text-xs opacity-50 flex flex-wrap justify-between gap-3">
          <span className="font-mono">{initial.hash.slice(0, 16)} · deno {initial.deno}</span>
          <span className="flex gap-3">
            <a className="underline" href="/api/machines">/api/machines</a>
            <a className="underline" href="/api/logs">/api/logs</a>
            <a className="underline" href="/version">/version</a>
          </span>
        </footer>
      </main>

      <CreateMachineDialog
        openSnapshot={createSnap}
        sendDialog={sendCreate}
        busy={busy}
        act={act}
      />

      <Portal>
        <Toaster toaster={toaster}>
          {(toast) => (
            <Toast.Root
              key={toast.id}
              className="w-80 rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-3.5 shadow-xl grid gap-1 data-[type=error]:border-red-600/70 [translate:var(--x)_var(--y)] [scale:var(--scale)] [z-index:var(--z-index)] [height:var(--height)] [opacity:var(--opacity)] transition-all duration-300 will-change-transform"
            >
              <div className="flex items-start justify-between gap-2">
                <Toast.Title className="text-xs font-semibold">
                  {toast.title}
                </Toast.Title>
                <Toast.CloseTrigger className="text-xs opacity-60 hover:opacity-100 cursor-pointer">
                  ✕
                </Toast.CloseTrigger>
              </div>
              {toast.description
                ? <Toast.Description className="text-xs opacity-75">{toast.description}</Toast.Description>
                : null}
            </Toast.Root>
          )}
        </Toaster>
      </Portal>
    </>
  );
};

if (typeof document !== "undefined") {
  const rootEl = document.getElementById("root");
  const initialEl = document.getElementById("initial-state");
  if (rootEl !== null && initialEl !== null) {
    const initial = JSON.parse(initialEl.textContent || "{}") as InitialPayload;
    createRoot(rootEl).render(<SmarthomeApp initial={initial} />);
  }
}
