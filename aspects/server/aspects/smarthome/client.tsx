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
  ControlPreset,
  ControlSpec,
  ControlSyncError,
  DiscoveredDevice,
  LiveStateSnapshot,
  MachineKind,
  MachineView,
  Suggestion,
} from "./server.ts";

// ============================================================================
// 1. Pure Client XState Machines, Starters & Projection Logic (Testable in Deno)
// ============================================================================

export type StreamState = "connecting" | "live" | "reconnecting";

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

export interface StarterTemplate {
  readonly key: string;
  readonly label: string;
  readonly tagline: string;
  readonly kind: MachineKind;
  readonly id: string;
  readonly yaml: string;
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
      readonly templateKey: string;
      readonly id: string;
      readonly yaml: string;
      readonly error: string;
    }>(),
    events: {
      open: types<{ readonly starter: StarterTemplate }>(),
      close: types<Record<never, never>>(),
      pickStarter: types<{ readonly starter: StarterTemplate }>(),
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
  context: { kind: "trajectory", templateKey: "", id: "", yaml: "", error: "" },
  states: {
    closed: {
      on: {
        open: {
          target: "editing",
          context: ({ event }) => ({
            kind: event.starter.kind,
            templateKey: event.starter.key,
            id: event.starter.id,
            yaml: event.starter.yaml,
            error: "",
          }),
        },
      },
    },
    editing: {
      on: {
        close: { target: "closed", context: ({ context }) => ({ ...context, error: "" }) },
        pickStarter: {
          target: "editing",
          context: ({ event }) => ({
            kind: event.starter.kind,
            templateKey: event.starter.key,
            id: event.starter.id,
            yaml: event.starter.yaml,
            error: "",
          }),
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

const sanitizeMachineId = (raw: string): string => {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z0-9]+/, "").replace(/_+/g, "_");
  return (cleaned || "cozy_lamp").slice(0, 42);
};

export const buildStarterTemplates = (deviceName?: string): ReadonlyArray<StarterTemplate> => {
  const device = deviceName && deviceName.trim().length > 0 ? deviceName.trim() : "cozy_lamp";
  const prefix = sanitizeMachineId(device);
  const sunsetId = `${prefix}_sunset_glow`;
  const nightDimId = `${prefix}_night_dim`;
  const toggleId = `${prefix}_quick_toggle`;
  const cozySceneId = `${prefix}_cozy_scene`;

  return [
    {
      key: "sunset_glow",
      label: "Sunset warm ramp",
      tagline: "Warm color temp smoothly from sunset to candlelit 22:00",
      kind: "trajectory",
      id: sunsetId,
      yaml: `id: ${sunsetId}
description: Warm ${device} from daylight at sunset to candlelit warmth by 22:00
"@exprLang": cel
meta:
  kind: trajectory
  device: ${device}
initial: enabled
states:
  disabled:
    on:
      ui:enable:
        target: enabled
      ui:toggle:
        target: enabled
  enabled:
    initial: deciding
    on:
      ui:disable:
        target: disabled
      ui:toggle:
        target: disabled
    states:
      deciding:
        always:
          - guard:
              "@expr": world.minute >= world.sunsetMinute && world.minute < 1320
            target: ramping
          - guard:
              "@expr": world.minute >= 1320 || world.minute < 420
            target: night
          - target: day
      day:
        on:
          world:tick:
            - guard:
                "@expr": event.minute >= event.sunsetMinute && event.minute < 1320
              target: ramping
            - guard:
                "@expr": event.minute >= 1320
              target: night
      ramping:
        entry:
          - type: publish
            params:
              device: ${device}
              onlyWhenOn: true
              property: color_temp
              value:
                "@expr": ramp(250, 454, world.sunsetMinute, 1320)
              transition: 60
        on:
          world:tick:
            - guard:
                "@expr": event.minute >= 1320
              target: night
            - actions:
                - type: publish
                  params:
                    device: ${device}
                    onlyWhenOn: true
                    property: color_temp
                    value:
                      "@expr": ramp(250, 454, world.sunsetMinute, 1320)
                    transition: 60
          mqtt:${device}:
            matches:
              state: ON
            actions:
              - type: publish
                params:
                  device: ${device}
                  onlyWhenOn: true
                  property: color_temp
                  value:
                    "@expr": ramp(250, 454, world.sunsetMinute, 1320)
                  transition: 60
      night:
        entry:
          - type: publish
            params:
              device: ${device}
              onlyWhenOn: true
              payload:
                color_temp: 454
                transition: 60
        on:
          mqtt:${device}:
            matches:
              state: ON
            actions:
              - type: publish
                params:
                  device: ${device}
                  onlyWhenOn: true
                  payload:
                    color_temp: 454
                    transition: 60
          world:tick:
            guard:
              "@expr": event.minute >= 420 && event.minute < event.sunsetMinute
            target: day
`,
    },
    {
      key: "night_dim",
      label: "Late-night dimmer",
      tagline: "Ease brightness to 20% after 22:00 until sunrise",
      kind: "trajectory",
      id: nightDimId,
      yaml: `id: ${nightDimId}
description: Soften ${device} to a gentle 20% night glow from 22:00 to 07:00
"@exprLang": cel
meta:
  kind: trajectory
  device: ${device}
initial: enabled
states:
  disabled:
    on:
      ui:enable:
        target: enabled
      ui:toggle:
        target: enabled
  enabled:
    initial: deciding
    on:
      ui:disable:
        target: disabled
      ui:toggle:
        target: disabled
    states:
      deciding:
        always:
          - guard:
              "@expr": world.minute >= 1320 || world.minute < 420
            target: night
          - target: day
      day:
        on:
          world:tick:
            guard:
              "@expr": event.minute >= 1320 || event.minute < 420
            target: night
      night:
        entry:
          - type: publish
            params:
              device: ${device}
              onlyWhenOn: true
              payload:
                brightness: 50
                transition: 15
        on:
          mqtt:${device}:
            matches:
              state: ON
            actions:
              - type: publish
                params:
                  device: ${device}
                  onlyWhenOn: true
                  payload:
                    brightness: 50
                    transition: 15
          world:tick:
            guard:
              "@expr": event.minute >= 420 && event.minute < 1320
            target: day
`,
    },
    {
      key: "quick_toggle",
      label: "Quick toggle",
      tagline: "Direct on/off switch for a light or plug",
      kind: "coupling",
      id: toggleId,
      yaml: `id: ${toggleId}
description: Quick power toggle for ${device}
"@exprLang": cel
meta:
  kind: coupling
  device: ${device}
  control:
    type: toggle
    device: ${device}
    property: state
    event: ui:press
    label: ${humanizeDeviceName(device)} quick toggle
    stateful: true
initial: ready
states:
  ready:
    on:
      ui:press:
        actions:
          - type: publish
            params:
              device: ${device}
              property: state
              value:
                "@expr": '"value" in event ? event.value : "TOGGLE"'
`,
    },
    {
      key: "cozy_scene",
      label: "Cozy scene",
      tagline: "One-tap warm candlelit mood button",
      kind: "coupling",
      id: cozySceneId,
      yaml: `id: ${cozySceneId}
description: Set ${device} to a cozy warm evening glow in one tap
meta:
  kind: coupling
  device: ${device}
  control:
    type: select
    device: ${device}
    property: scene
    event: ui:apply
    label: ${humanizeDeviceName(device)} cozy mood
    values:
      - cozy
    stateful: false
initial: ready
states:
  ready:
    on:
      ui:apply:
        actions:
          - type: publish
            params:
              device: ${device}
              payload:
                state: "ON"
                brightness: 115
                color_temp: 420
                transition: 2
`,
    },
  ];
};

export const applySnapshot = (
  current: LiveStateSnapshot,
  incoming: LiveStateSnapshot | undefined,
): LiveStateSnapshot => {
  if (incoming === undefined || typeof incoming.seq !== "number" || incoming.seq <= current.seq) {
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
  return streamState === "live" ? base : `${base} · stream ${streamState}`;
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

export const summarizeTransitions = (node: StateNodeJSON): ReadonlyArray<string> => {
  const lines: string[] = [];
  const add = (event: string, rawCfg: unknown): void => {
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
  "rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4 grid gap-4 content-start";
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
}: {
  readonly parent: StateNodeJSON;
  readonly activeValue: unknown;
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
        const transitions = summarizeTransitions(node);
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
            <StateBoxes parent={node} activeValue={childActive} />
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
      className={`rounded-xl border p-4 grid gap-4 content-start transition-colors ${
        deviceIsOn
          ? "border-amber-600/40 dark:border-amber-500/35 bg-neutral-50 dark:bg-neutral-900"
          : "border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900"
      }`}
    >
      <div className="flex items-center justify-between gap-3 h-6">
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
  <article className="rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-3.5 grid gap-2.5 content-start">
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
  starters,
  openSnapshot,
  sendDialog,
  busy,
  act,
}: {
  readonly starters: ReadonlyArray<StarterTemplate>;
  readonly openSnapshot: SnapshotFrom<typeof createDialogMachine>;
  readonly sendDialog: Actor<typeof createDialogMachine>["send"];
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const isOpen = openSnapshot.value !== "closed";
  const isSubmitting = openSnapshot.value === "submitting";
  const { kind, templateKey, id, yaml, error } = openSnapshot.context;
  const kindStarters = starters.filter((s) => s.kind === kind);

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
          sendDialog({ type: "open", starter: starters[0]! });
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
                  Start from a ready-to-run template or customize the XState v6 YAML directly.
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
                      const first = starters.find((s) => s.kind === details.value);
                      if (first !== undefined) sendDialog({ type: "pickStarter", starter: first });
                    }
                  }}
                  className="inline-flex rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-200/50 dark:bg-neutral-950/60 p-0.5 gap-0.5"
                >
                  {(["trajectory", "coupling"] as const).map((k) => (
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

                <div className="flex flex-wrap gap-1.5">
                  {kindStarters.map((s) => (
                    <button
                      key={s.key}
                      type="button"
                      className={templateKey === s.key ? TW_BTN_SOLID : TW_BTN}
                      title={s.tagline}
                      onClick={() => sendDialog({ type: "pickStarter", starter: s })}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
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
      {device.inputs.map((inp) => <span key={inp} className={TW_PILL}>in: {inp}</span>)}
      {otaLabel ? <span className={TW_PILL_ON}>{otaLabel}</span> : null}
    </div>
    <p className="font-mono text-xs opacity-65 m-0">{scalarLine}</p>
  </article>
);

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
  const prevSnapshotRef = useRef<LiveStateSnapshot>(initial.snapshot);
  const streamState = streamSnap.value as StreamState;
  const busy = inFlight > 0;

  useEffect(() => {
    const es = new EventSource("/api/events");
    es.onopen = () => sendStream({ type: "stream:open" });
    es.onerror = () => sendStream({ type: "stream:error" });
    es.addEventListener("state", (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data as string) as LiveStateSnapshot;
        sendStream({ type: "stream:message" });
        setSnapshot((cur) => applySnapshot(cur, next));
      } catch {
        // Ignore malformed SSE frames.
      }
    });
    return () => es.close();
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
  const deviceIeeeByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const d of snapshot.devices) {
      if (d.ieeeAddress) map.set(d.friendlyName, d.ieeeAddress);
    }
    return map;
  }, [snapshot.devices]);
  const primaryLightName = useMemo(
    () => snapshot.devices.find((d) => d.controls.length > 0)?.friendlyName ?? snapshot.devices[0]?.friendlyName,
    [snapshot.devices],
  );
  const starters = useMemo(() => buildStarterTemplates(primaryLightName), [primaryLightName]);
  const trajectoryStarters = useMemo(() => starters.filter((s) => s.kind === "trajectory"), [starters]);
  const headerDegraded = streamState === "reconnecting" || snapshot.brokerState === "disconnected";
  const logsText = useMemo(
    () => snapshot.logs.map((l) => `${l.ts} [${l.tag}] ${l.msg}`).join("\n") || "No events logged yet.",
    [snapshot.logs],
  );

  return (
    <>
      <main className="max-w-5xl mx-auto p-4 sm:p-6 grid gap-5 sm:gap-6">
        <header className="flex flex-wrap justify-between items-center gap-3 pb-3 border-b border-neutral-200 dark:border-neutral-800">
          <div className="grid gap-0.5">
            <h1 className="text-xl font-semibold tracking-tight m-0">smarthome</h1>
            <div className={headerDegraded ? "font-mono text-xs text-amber-600 dark:text-amber-400" : "font-mono text-xs opacity-55"}>
              {formatHeaderStatus(snapshot, streamState)}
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
              onClick={() => sendCreate({ type: "open", starter: starters[0]! })}
            >
              + New machine
            </button>
          </div>
        </header>

        <Tabs.Root defaultValue="controls" className="grid gap-5 sm:gap-6">
          <Tabs.List className="sticky top-0 z-20 -mx-4 px-4 sm:static sm:mx-0 sm:px-0 bg-white/95 dark:bg-neutral-950/95 backdrop-blur-xs flex flex-wrap gap-1 border-b border-neutral-200 dark:border-neutral-800">
            <Tabs.Trigger value="controls" className={TAB_TRIGGER_CLS}>
              <span>Controls</span>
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

          <Tabs.Content value="controls" className="grid gap-6">
            {grouped.groups.length === 0 && grouped.ungrouped.length === 0
              ? (
                <div className={TW_CARD}>
                  <p className="text-sm font-medium m-0">No active device controls yet</p>
                  <p className="text-xs opacity-65 m-0">
                    Pick a discovered device control below, or start from a ready-to-run coupling template.
                  </p>
                  <div>
                    <button
                      type="button"
                      className={TW_BTN_SOLID}
                      onClick={() => sendCreate({ type: "open", starter: starters.find((s) => s.kind === "coupling") ?? starters[0]! })}
                    >
                      Try a starter coupling
                    </button>
                  </div>
                </div>
              )
              : (
                <div className={TW_GRID}>
                  {grouped.groups.map((group) => (
                    <DeviceControlCard
                      key={group.device}
                      group={group}
                      deviceState={snapshot.deviceStates[group.device]}
                      zigbeeUrl={buildZigbeeDeviceUrl(initial.zigbeeUrl, deviceIeeeByName.get(group.device), "exposes")}
                      busy={busy}
                      act={act}
                    />
                  ))}
                  {grouped.ungrouped.map((m) => (
                    <article key={m.id} className={TW_CARD}>
                      <div className="flex items-center justify-between gap-2 h-6">
                        <span className="font-semibold text-sm truncate">{m.id}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {shouldShowSyncBadge(m)
                            ? <span className={couplingPillClass(m)}>{formatCouplingBadge(m)}</span>
                            : null}
                          <MachineRowActions machine={m} busy={busy} act={act} />
                        </div>
                      </div>
                      {m.description ? <p className="text-xs opacity-65 m-0">{m.description}</p> : null}
                      {m.sync?.error
                        ? <FailurePanel machineId={m.id} error={m.sync.error} zigbeeUrl={initial.zigbeeUrl} act={act} />
                        : null}
                    </article>
                  ))}
                </div>
              )}

            {snapshot.suggestions.length > 0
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
                    <span className="font-mono opacity-70">({snapshot.suggestions.length})</span>
                  </Collapsible.Trigger>
                  <Collapsible.Content>
                    <div className={TW_GRID}>
                      {snapshot.suggestions.map((s) => (
                        <SuggestionCard key={s.id} suggestion={s} busy={busy} act={act} />
                      ))}
                    </div>
                  </Collapsible.Content>
                </Collapsible.Root>
              )
              : null}
          </Tabs.Content>

          <Tabs.Content value="trajectories" className="grid gap-3">
            {snapshot.trajectories.length === 0
              ? (
                <div className={TW_CARD}>
                  <div className="grid gap-1">
                    <span className="font-semibold text-sm">Ready-to-run rhythms for {humanizeDeviceName(primaryLightName ?? "cozy_lamp")}</span>
                    <p className="text-xs opacity-65 m-0">
                      Trajectories follow sunset and wall-clock time automatically whenever your light is on. Pick a starter to inspect and activate it.
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {trajectoryStarters.map((s) => (
                      <button
                        key={s.key}
                        type="button"
                        className={TW_BTN}
                        title={s.tagline}
                        onClick={() => sendCreate({ type: "open", starter: s })}
                      >
                        + {s.label}
                      </button>
                    ))}
                  </div>
                </div>
              )
              : (
                <div className={TW_GRID}>
                  {snapshot.trajectories.map((m) => (
                    <article key={m.id} className={TW_CARD}>
                      <div className="flex justify-between items-center gap-2 h-6">
                        <span className="font-semibold text-sm truncate">{m.id}</span>
                        <div className="flex items-center gap-2 shrink-0">
                          <span className={m.enabled === true ? TW_PILL_ON : TW_PILL}>{m.stateLabel}</span>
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
                      <StateBoxes parent={m.definition} activeValue={m.stateValue} />
                    </article>
                  ))}
                </div>
              )}
          </Tabs.Content>

          <Tabs.Content value="devices" className="grid gap-3">
            {snapshot.devices.length === 0
              ? (
                <p className="text-sm opacity-65 m-0">
                  Waiting for devices from <code className="font-mono">zigbee2mqtt/bridge/devices</code>.
                </p>
              )
              : (
                <div className={TW_GRID}>
                  {snapshot.devices.map((d) => {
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

          <Tabs.Content value="logs" className="grid gap-3">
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
        starters={starters}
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
