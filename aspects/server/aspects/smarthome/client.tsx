import { Clipboard } from "@ark-ui/react/clipboard";
import { Collapsible } from "@ark-ui/react/collapsible";
import { Dialog } from "@ark-ui/react/dialog";
import { Portal } from "@ark-ui/react/portal";
import { SegmentGroup } from "@ark-ui/react/segment-group";
import { createListCollection, Select } from "@ark-ui/react/select";
import { Slider } from "@ark-ui/react/slider";
import { Switch } from "@ark-ui/react/switch";
import { Tabs } from "@ark-ui/react/tabs";
import { createToaster, Toast, Toaster } from "@ark-ui/react/toast";
import { type FormEvent, type JSX, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { StateNodeJSON } from "xstate";
import type {
  ControlSyncError,
  DiscoveredDevice,
  LiveStateSnapshot,
  MachineView,
  Suggestion,
} from "./server.ts";

// ============================================================================
// 1. Pure Client State & Projection Logic (Directly Testable in Deno)
// ============================================================================

export type StreamState = "connecting" | "live" | "reconnecting";

export interface InitialPayload {
  readonly snapshot: LiveStateSnapshot;
  readonly hash: string;
  readonly deno: string;
  readonly zigbeeUrl: string;
}

export type SliderState =
  | { readonly phase: "idle" }
  | { readonly phase: "dragging"; readonly draft: number }
  | { readonly phase: "submitting"; readonly draft: number };

export type SliderAction =
  | { readonly type: "input"; readonly value: number }
  | { readonly type: "commit"; readonly value: number }
  | { readonly type: "settled" }
  | { readonly type: "cancel" };

export interface ToastNotice {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly type: "error" | "info";
}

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

export const transitionSlider = (state: SliderState, action: SliderAction): SliderState => {
  switch (action.type) {
    case "input":
      return { phase: "dragging", draft: action.value };
    case "commit":
      return { phase: "submitting", draft: action.value };
    case "settled":
      return state.phase === "submitting" ? { phase: "idle" } : state;
    case "cancel":
      return state.phase === "dragging" ? { phase: "idle" } : state;
  }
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
// 2. Styling Constants & Shared UI Primitives (Ark UI + Tailwind)
// ============================================================================

const TW_CARD =
  "rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4 grid gap-3 content-start";
const TW_GRID = "grid grid-cols-[repeat(auto-fit,minmax(19rem,1fr))] gap-4";
const TW_PILL =
  "inline-flex items-center px-2.5 py-0.5 rounded-full text-xs border border-neutral-300 dark:border-neutral-700";
const TW_PILL_ON =
  "inline-flex items-center px-2.5 py-0.5 rounded-full text-xs border border-amber-600 dark:border-amber-400 bg-amber-500/20 font-semibold";
const TW_PILL_PENDING =
  "inline-flex items-center px-2.5 py-0.5 rounded-full text-xs border border-amber-600 dark:border-amber-400 bg-amber-500/20 font-semibold animate-pulse";
const TW_PILL_REVERTED =
  "inline-flex items-center px-2.5 py-0.5 rounded-full text-xs border border-red-600 text-red-600 dark:text-red-400 font-semibold";
const TW_BTN =
  "inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 text-sm cursor-pointer hover:bg-neutral-200/60 dark:hover:bg-neutral-800/70 disabled:opacity-45 disabled:cursor-wait no-underline transition-colors";
const TW_BTN_PRIMARY =
  "inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md border border-amber-600 dark:border-amber-400 bg-amber-500/15 hover:bg-amber-500/25 font-semibold text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait transition-colors";
const TW_BTN_DANGER =
  "inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md border border-red-600 text-red-600 dark:text-red-400 hover:bg-red-500/10 text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait transition-colors";
const TW_INPUT =
  "w-full font-mono text-xs p-2.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 focus:outline-none focus:border-amber-600 dark:focus:border-amber-400";
const TW_DIALOG_BACKDROP =
  "fixed inset-0 z-40 bg-neutral-950/60 backdrop-blur-xs";
const TW_DIALOG_POSITIONER =
  "fixed inset-0 z-50 flex items-center justify-center p-4";
const TW_DIALOG_CONTENT =
  "w-full max-w-xl rounded-xl border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 p-5 shadow-2xl grid gap-4 max-h-[90vh] overflow-y-auto";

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

const CopyButton = ({ value, label }: { readonly value: string; readonly label: string }): JSX.Element => (
  <Clipboard.Root value={value}>
    <Clipboard.Control>
      <Clipboard.Trigger className={TW_BTN}>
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
    if (ok) setOpen(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={(details) => setOpen(details.open)}>
      <Dialog.Trigger className={TW_BTN_DANGER} disabled={busy}>
        Remove
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop className={TW_DIALOG_BACKDROP} />
        <Dialog.Positioner className={TW_DIALOG_POSITIONER}>
          <Dialog.Content className={TW_DIALOG_CONTENT}>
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
              <Dialog.CloseTrigger className={TW_BTN}>Cancel</Dialog.CloseTrigger>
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

const MachineInspector = ({
  machine,
  inlineBoxes,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly inlineBoxes: boolean;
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

  return (
    <>
      {inlineBoxes ? <StateBoxes parent={machine.definition} activeValue={machine.stateValue} /> : null}
      <Collapsible.Root className="grid gap-2">
        <Collapsible.Trigger className="flex items-center gap-1.5 text-sm opacity-75 hover:opacity-100 cursor-pointer w-fit">
          <Collapsible.Indicator className="inline-block text-xs transition-transform data-[state=open]:rotate-90">
            ▸
          </Collapsible.Indicator>
          <span>Statechart, YAML &amp; JSON</span>
        </Collapsible.Trigger>
        <Collapsible.Content className="grid gap-3 pt-1">
          <Tabs.Root defaultValue={inlineBoxes ? "yaml" : "statechart"} className="grid gap-3">
            <Tabs.List className="flex flex-wrap gap-1 border-b border-neutral-300 dark:border-neutral-800 pb-1.5">
              {!inlineBoxes
                ? (
                  <Tabs.Trigger
                    value="statechart"
                    className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer opacity-70 hover:opacity-100 data-[selected]:opacity-100 data-[selected]:bg-amber-500/15 data-[selected]:text-amber-700 dark:data-[selected]:text-amber-300"
                  >
                    Statechart
                  </Tabs.Trigger>
                )
                : null}
              <Tabs.Trigger
                value="yaml"
                className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer opacity-70 hover:opacity-100 data-[selected]:opacity-100 data-[selected]:bg-amber-500/15 data-[selected]:text-amber-700 dark:data-[selected]:text-amber-300"
              >
                YAML
              </Tabs.Trigger>
              <Tabs.Trigger
                value="json"
                className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer opacity-70 hover:opacity-100 data-[selected]:opacity-100 data-[selected]:bg-amber-500/15 data-[selected]:text-amber-700 dark:data-[selected]:text-amber-300"
              >
                JSON
              </Tabs.Trigger>
            </Tabs.List>

            {!inlineBoxes
              ? (
                <Tabs.Content value="statechart">
                  <StateBoxes parent={machine.definition} activeValue={machine.stateValue} />
                </Tabs.Content>
              )
              : null}

            <Tabs.Content value="yaml" className="grid gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <CopyButton value={yamlDraft} label="Copy YAML" />
                <a className={TW_BTN} href={`/api/machines/${machine.kind}/${machine.id}.yaml`} target="_blank" rel="noreferrer">
                  Raw YAML
                </a>
              </div>
              <form className="grid gap-2" onSubmit={onSave}>
                <textarea
                  name="yaml"
                  rows={12}
                  spellCheck={false}
                  className={TW_INPUT}
                  value={yamlDraft}
                  onChange={(e) => setYamlDraft(e.target.value)}
                />
                {error ? <p className="text-sm text-red-600 dark:text-red-400 m-0">{error}</p> : null}
                <div className="flex flex-wrap items-center gap-2">
                  <button type="submit" className={TW_BTN_PRIMARY} disabled={busy}>
                    Validate &amp; Save YAML
                  </button>
                  <RemoveMachineDialog machine={machine} busy={busy} act={act} />
                </div>
              </form>
            </Tabs.Content>

            <Tabs.Content value="json" className="grid gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <CopyButton value={jsonText} label="Copy JSON" />
                <a className={TW_BTN} href="https://sketch.stately.ai/" target="_blank" rel="noreferrer">
                  Open Stately Sketch
                </a>
              </div>
              <pre className="rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 p-2.5 font-mono text-[11px] overflow-x-auto max-h-72 overflow-y-auto m-0">
                {jsonText}
              </pre>
            </Tabs.Content>
          </Tabs.Root>
        </Collapsible.Content>
      </Collapsible.Root>
    </>
  );
};

// ============================================================================
// 3. Control Widgets (Ark UI Switch, Slider, SegmentGroup, Select)
// ============================================================================

const ToggleControl = ({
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
    <div className="flex flex-wrap items-center justify-between gap-3">
      <Switch.Root
        checked={isOn}
        disabled={busy}
        onCheckedChange={(details) => {
          const next = details.checked ? "ON" : "OFF";
          void act(eventUrl, { method: "POST", json: { type: c.event, value: next } });
        }}
        className="inline-flex items-center gap-3 cursor-pointer data-[disabled]:opacity-50 data-[disabled]:cursor-wait"
      >
        <Switch.Control className="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border border-neutral-300 dark:border-neutral-700 bg-neutral-200 dark:bg-neutral-800 transition-colors data-[state=checked]:border-amber-600 dark:data-[state=checked]:border-amber-400 data-[state=checked]:bg-amber-500">
          <Switch.Thumb className="pointer-events-none block h-4 w-4 translate-x-1 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-6" />
        </Switch.Control>
        <Switch.Label className="text-sm font-medium select-none">
          {isOn ? "On" : shown === "OFF" ? "Off" : "Unknown"}
        </Switch.Label>
        <Switch.HiddenInput />
      </Switch.Root>
      <span className={`${isOn ? TW_PILL_ON : TW_PILL}${isPending ? " opacity-60" : ""}`}>
        {shown === "TOGGLE" ? "toggling..." : shown}
      </span>
    </div>
  );
};

const SliderControl = ({
  machine,
  deviceState,
  act,
}: {
  readonly machine: MachineView;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly act: ActFn;
}): JSX.Element => {
  const c = machine.control!;
  const min = c.min ?? 0;
  const max = c.max ?? 254;
  const fallback = Math.round((min + max) / 2);
  const serverVal = computeControlDisplay(machine, deviceState);
  const displayedServer = typeof serverVal === "number" ? serverVal : fallback;
  const [slider, setSlider] = useState<SliderState>({ phase: "idle" });
  const shown = slider.phase === "idle" ? displayedServer : slider.draft;
  const unitSuffix = c.unit ? ` ${c.unit}` : "";
  const isPending = machine.sync?.state === "pending";
  const eventUrl = `/api/machines/coupling/${machine.id}/event`;
  const presets = c.presets ?? [];

  const commit = (value: number): void => {
    setSlider((s) => transitionSlider(s, { type: "commit", value }));
    void act(eventUrl, { method: "POST", json: { type: c.event, value } })
      .finally(() => setSlider((s) => transitionSlider(s, { type: "settled" })));
  };

  return (
    <div className="grid gap-3">
      <Slider.Root
        min={min}
        max={max}
        value={[shown]}
        onValueChange={(details) => {
          const v = details.value[0];
          if (v !== undefined) {
            setSlider((s) => transitionSlider(s, { type: "input", value: v }));
          }
        }}
        onValueChangeEnd={(details) => {
          const v = details.value[0];
          if (v !== undefined) {
            commit(v);
          }
        }}
        className="grid gap-2"
      >
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="font-mono opacity-60">{min}{unitSuffix}</span>
          <span className={`font-mono text-sm font-semibold${isPending ? " opacity-60" : ""}`}>
            {shown}{unitSuffix}
          </span>
          <span className="font-mono opacity-60">{max}{unitSuffix}</span>
        </div>
        <Slider.Control className="relative flex items-center h-6 select-none touch-none">
          <Slider.Track className="relative h-2 flex-1 rounded-full bg-neutral-200 dark:bg-neutral-800 overflow-hidden">
            <Slider.Range className="absolute h-full bg-amber-600 dark:bg-amber-500 rounded-full" />
          </Slider.Track>
          <Slider.Thumb
            index={0}
            className="block h-5 w-5 rounded-full border-2 border-amber-600 dark:border-amber-400 bg-white dark:bg-neutral-950 shadow cursor-grab active:cursor-grabbing focus:outline-none focus:ring-2 focus:ring-amber-500/50 transition-transform data-[dragging]:scale-110"
          >
            <Slider.HiddenInput />
          </Slider.Thumb>
        </Slider.Control>
        {presets.length > 0
          ? (
            <Slider.MarkerGroup className="relative h-4 text-[10px] font-mono opacity-65">
              {presets.map((p) => (
                <Slider.Marker
                  key={`${p.name}-${p.value}`}
                  value={p.value}
                  className="text-[10px] font-mono opacity-65 data-[state=at-value]:opacity-100 data-[state=at-value]:font-semibold"
                >
                  {p.name}
                </Slider.Marker>
              ))}
            </Slider.MarkerGroup>
          )
          : null}
      </Slider.Root>
      {presets.length > 0
        ? (
          <div className="flex flex-wrap gap-1.5">
            {presets.map((p) => (
              <button
                key={`${p.name}-${p.value}`}
                type="button"
                className={shown === p.value ? TW_BTN_PRIMARY : TW_BTN}
                onClick={() => commit(p.value)}
              >
                {p.name}
              </button>
            ))}
          </div>
        )
        : null}
    </div>
  );
};

const EnumControl = ({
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

  if (kind === "segment") {
    return (
      <div className="flex flex-wrap items-center gap-2.5">
        <SegmentGroup.Root
          value={currentVal}
          disabled={busy}
          onValueChange={(details) => {
            if (details.value !== null) triggerValue(details.value);
          }}
          className="inline-flex flex-wrap rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-200/50 dark:bg-neutral-950/60 p-0.5 gap-0.5"
        >
          {values.map((v) => (
            <SegmentGroup.Item
              key={v}
              value={v}
              className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer transition-colors opacity-75 hover:opacity-100 data-[state=checked]:opacity-100 data-[state=checked]:bg-amber-500/20 data-[state=checked]:text-amber-800 dark:data-[state=checked]:text-amber-300 data-[state=checked]:font-semibold"
            >
              <SegmentGroup.ItemText>{v}</SegmentGroup.ItemText>
              <SegmentGroup.ItemControl />
              <SegmentGroup.ItemHiddenInput />
            </SegmentGroup.Item>
          ))}
        </SegmentGroup.Root>
        {!stateful
          ? (
            <button
              type="button"
              className={TW_BTN_PRIMARY}
              disabled={busy}
              onClick={() => void act(eventUrl, { method: "POST", json: { type: c.event, value: cmdVal } })}
            >
              Trigger
            </button>
          )
          : null}
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center gap-2.5">
      <Select.Root
        collection={collection}
        value={currentVal ? [currentVal] : []}
        disabled={busy}
        onValueChange={(details) => {
          const picked = details.value[0];
          if (picked !== undefined) triggerValue(picked);
        }}
        className="min-w-40"
      >
        <Select.Control>
          <Select.Trigger className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 text-sm cursor-pointer">
            <Select.ValueText placeholder="Select value" />
            <Select.Indicator className="text-xs opacity-60">▾</Select.Indicator>
          </Select.Trigger>
        </Select.Control>
        <Portal>
          <Select.Positioner className="z-50">
            <Select.Content className="rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white dark:bg-neutral-900 shadow-lg p-1 grid gap-0.5 max-h-60 overflow-y-auto min-w-[var(--reference-width)]">
              {collection.items.map((item) => (
                <Select.Item
                  key={item}
                  item={item}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-sm cursor-pointer data-[highlighted]:bg-neutral-200/70 dark:data-[highlighted]:bg-neutral-800 data-[state=checked]:font-semibold"
                >
                  <Select.ItemText>{item}</Select.ItemText>
                  <Select.ItemIndicator className="text-amber-600 dark:text-amber-400">✓</Select.ItemIndicator>
                </Select.Item>
              ))}
            </Select.Content>
          </Select.Positioner>
        </Portal>
        <Select.HiddenSelect />
      </Select.Root>
      {!stateful
        ? (
          <button
            type="button"
            className={TW_BTN_PRIMARY}
            disabled={busy}
            onClick={() => void act(eventUrl, { method: "POST", json: { type: c.event, value: cmdVal } })}
          >
            Trigger
          </button>
        )
        : null}
    </div>
  );
};

const ControlWidget = ({
  machine,
  deviceState,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element | null => {
  const c = machine.control;
  if (c === undefined) return null;
  if (c.type === "toggle") return <ToggleControl machine={machine} deviceState={deviceState} busy={busy} act={act} />;
  if (c.type === "slider") return <SliderControl machine={machine} deviceState={deviceState} act={act} />;
  return <EnumControl machine={machine} deviceState={deviceState} busy={busy} act={act} />;
};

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

// ============================================================================
// 4. Section Cards & Modals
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
  <article className={TW_CARD}>
    <div className="flex justify-between items-center gap-2">
      <span className="font-semibold">{suggestion.label}</span>
      <span className={TW_PILL}>{suggestion.controlType}</span>
    </div>
    <p className="text-sm opacity-65 m-0">{suggestion.description}</p>
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className={TW_BTN_PRIMARY}
        disabled={busy}
        onClick={() => void act(`/api/machines/coupling/${suggestion.id}`, { method: "PUT", text: suggestion.yaml })}
      >
        Add coupling
      </button>
    </div>
    <Collapsible.Root className="grid gap-2">
      <Collapsible.Trigger className="flex items-center gap-1.5 text-sm opacity-75 hover:opacity-100 cursor-pointer w-fit">
        <Collapsible.Indicator className="inline-block text-xs transition-transform data-[state=open]:rotate-90">
          ▸
        </Collapsible.Indicator>
        <span>Preview YAML</span>
      </Collapsible.Trigger>
      <Collapsible.Content>
        <pre className="rounded-md border border-neutral-300 dark:border-neutral-700 bg-white/60 dark:bg-neutral-950/60 p-2.5 font-mono text-[11px] overflow-x-auto max-h-56 overflow-y-auto m-0">
          {suggestion.yaml}
        </pre>
      </Collapsible.Content>
    </Collapsible.Root>
  </article>
);

const CreateMachineDialog = ({
  busy,
  act,
}: {
  readonly busy: boolean;
  readonly act: ActFn;
}): JSX.Element => {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<"coupling" | "trajectory">("coupling");
  const [id, setId] = useState("");
  const [yaml, setYaml] = useState("");
  const [error, setError] = useState("");

  const onSubmit = async (e: FormEvent): Promise<void> => {
    e.preventDefault();
    const ok = await act(`/api/machines/${kind}/${id}`, {
      method: "PUT",
      text: yaml,
      onError: setError,
    });
    if (ok) {
      setId("");
      setYaml("");
      setError("");
      setOpen(false);
    }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(details) => setOpen(details.open)}>
      <Dialog.Trigger className={TW_BTN_PRIMARY}>
        + New machine
      </Dialog.Trigger>
      <Portal>
        <Dialog.Backdrop className={TW_DIALOG_BACKDROP} />
        <Dialog.Positioner className={TW_DIALOG_POSITIONER}>
          <Dialog.Content className={TW_DIALOG_CONTENT}>
            <div className="flex justify-between items-start gap-2">
              <div className="grid gap-1">
                <Dialog.Title className="text-base font-semibold">
                  Create custom YAML machine
                </Dialog.Title>
                <Dialog.Description className="text-xs opacity-70">
                  Define an XState v6 MachineJSON coupling or trajectory in YAML.
                </Dialog.Description>
              </div>
              <Dialog.CloseTrigger className={TW_BTN}>Close</Dialog.CloseTrigger>
            </div>
            <form className="grid gap-3" onSubmit={(e) => void onSubmit(e)}>
              <div className="flex flex-wrap items-center gap-2">
                <SegmentGroup.Root
                  value={kind}
                  onValueChange={(details) => {
                    if (details.value === "coupling" || details.value === "trajectory") {
                      setKind(details.value);
                    }
                  }}
                  className="inline-flex rounded-lg border border-neutral-300 dark:border-neutral-700 bg-neutral-200/50 dark:bg-neutral-950/60 p-0.5 gap-0.5"
                >
                  {(["coupling", "trajectory"] as const).map((k) => (
                    <SegmentGroup.Item
                      key={k}
                      value={k}
                      className="px-2.5 py-1 rounded-md text-xs font-medium cursor-pointer opacity-75 hover:opacity-100 data-[state=checked]:opacity-100 data-[state=checked]:bg-amber-500/20 data-[state=checked]:font-semibold"
                    >
                      <SegmentGroup.ItemText>{k}</SegmentGroup.ItemText>
                      <SegmentGroup.ItemControl />
                      <SegmentGroup.ItemHiddenInput />
                    </SegmentGroup.Item>
                  ))}
                </SegmentGroup.Root>
                <input
                  type="text"
                  className="flex-1 min-w-48 px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm"
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  placeholder="id (e.g. studio_evening)"
                  required
                />
              </div>
              <textarea
                value={yaml}
                onChange={(e) => setYaml(e.target.value)}
                rows={12}
                spellCheck={false}
                className={TW_INPUT}
                placeholder="XState v6 MachineJSON in YAML..."
                required
              />
              {error ? <p className="text-sm text-red-600 dark:text-red-400 m-0">{error}</p> : null}
              <div className="flex justify-end gap-2">
                <Dialog.CloseTrigger className={TW_BTN}>Cancel</Dialog.CloseTrigger>
                <button type="submit" className={TW_BTN_PRIMARY} disabled={busy}>
                  Validate &amp; Create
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
}: {
  readonly device: DiscoveredDevice;
  readonly otaLabel: string;
  readonly scalarLine: string;
}): JSX.Element => (
  <article className={TW_CARD}>
    <div className="flex justify-between items-center gap-2">
      <span className="font-semibold">{device.friendlyName}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {device.vendor || device.model
          ? <span className={TW_PILL}>{[device.vendor, device.model].filter(Boolean).join(" · ")}</span>
          : null}
        {device.softwareBuildId ? <span className={TW_PILL}>fw {device.softwareBuildId}</span> : null}
      </div>
    </div>
    {device.description && device.description !== device.friendlyName
      ? <p className="text-sm opacity-65 m-0">{device.description}</p>
      : null}
    <div className="flex flex-wrap items-center gap-1.5">
      {device.controls.map((c) => <span key={c.property} className={TW_PILL}>{c.property} ({c.type})</span>)}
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
  "inline-flex items-center gap-2 px-3 py-2 text-sm font-medium border-b-2 border-transparent cursor-pointer opacity-70 hover:opacity-100 data-[selected]:opacity-100 data-[selected]:border-amber-600 dark:data-[selected]:border-amber-400 transition-colors";

export const SmarthomeApp = ({ initial }: { readonly initial: InitialPayload }): JSX.Element => {
  const [snapshot, setSnapshot] = useState<LiveStateSnapshot>(initial.snapshot);
  const [streamState, setStreamState] = useState<StreamState>("connecting");
  const [inFlight, setInFlight] = useState(0);
  const prevSnapshotRef = useRef<LiveStateSnapshot>(initial.snapshot);
  const busy = inFlight > 0;

  useEffect(() => {
    const es = new EventSource("/api/events");
    es.onopen = () => setStreamState("live");
    es.onerror = () => setStreamState("reconnecting");
    es.addEventListener("state", (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data as string) as LiveStateSnapshot;
        setStreamState("live");
        setSnapshot((cur) => applySnapshot(cur, next));
      } catch {
        // Ignore malformed SSE frames.
      }
    });
    return () => es.close();
  }, []);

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

  const headerDegraded = streamState === "reconnecting" || snapshot.brokerState === "disconnected";

  return (
    <>
      <main className="max-w-5xl mx-auto p-6 grid gap-6">
        <header className="flex flex-wrap justify-between items-center gap-3 pb-3 border-b border-neutral-300 dark:border-neutral-800">
          <div className="grid gap-0.5">
            <h1 className="text-2xl font-semibold tracking-tight m-0">smarthome</h1>
            <div className={headerDegraded ? "font-mono text-xs text-amber-600 dark:text-amber-400" : "font-mono text-xs opacity-65"}>
              {formatHeaderStatus(snapshot, streamState)}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            {initial.zigbeeUrl
              ? (
                <a className={TW_BTN} href={initial.zigbeeUrl} target="_blank" rel="noreferrer">
                  Zigbee2MQTT
                </a>
              )
              : null}
            <CreateMachineDialog busy={busy} act={act} />
          </div>
        </header>

        <Tabs.Root defaultValue="controls" className="grid gap-6">
          <Tabs.List className="flex flex-wrap gap-1 border-b border-neutral-300 dark:border-neutral-800">
            <Tabs.Trigger value="controls" className={TAB_TRIGGER_CLS}>
              <span>Controls</span>
              <span className={TW_PILL}>{snapshot.couplings.length}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="trajectories" className={TAB_TRIGGER_CLS}>
              <span>Trajectories</span>
              <span className={TW_PILL}>{snapshot.trajectories.length}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="devices" className={TAB_TRIGGER_CLS}>
              <span>Devices</span>
              <span className={TW_PILL}>{snapshot.devices.length}</span>
            </Tabs.Trigger>
            <Tabs.Trigger value="logs" className={TAB_TRIGGER_CLS}>
              <span>Logs</span>
              <span className={TW_PILL}>{snapshot.logs.length}</span>
            </Tabs.Trigger>
          </Tabs.List>

          <Tabs.Content value="controls" className="grid gap-8">
            <section className="grid gap-3">
              <h2 className="text-sm font-semibold uppercase tracking-wider opacity-70 m-0">Couplings</h2>
              {snapshot.couplings.length === 0
                ? (
                  <p className="text-sm opacity-65 m-0">
                    No active couplings yet. Pick a suggested device control below or create a custom YAML machine.
                  </p>
                )
                : (
                  <div className={TW_GRID}>
                    {snapshot.couplings.map((m) => {
                      const devState = m.control ? snapshot.deviceStates[m.control.device] : undefined;
                      return (
                        <article key={m.id} className={TW_CARD}>
                          <div className="flex justify-between items-center gap-2">
                            <span className="font-semibold">{m.control?.label ?? m.id}</span>
                            <span className={couplingPillClass(m)}>{formatCouplingBadge(m)}</span>
                          </div>
                          {m.description ? <p className="text-sm opacity-65 m-0">{m.description}</p> : null}
                          <ControlWidget machine={m} deviceState={devState} busy={busy} act={act} />
                          {m.sync?.error
                            ? <FailurePanel machineId={m.id} error={m.sync.error} zigbeeUrl={initial.zigbeeUrl} act={act} />
                            : null}
                          <MachineInspector machine={m} inlineBoxes={false} busy={busy} act={act} />
                        </article>
                      );
                    })}
                  </div>
                )}
            </section>

            <section className="grid gap-3">
              <h2 className="text-sm font-semibold uppercase tracking-wider opacity-70 m-0">Suggested couplings</h2>
              {snapshot.suggestions.length === 0
                ? <p className="text-sm opacity-65 m-0">All suggested device controls are already active.</p>
                : (
                  <div className={TW_GRID}>
                    {snapshot.suggestions.map((s) => (
                      <SuggestionCard key={s.id} suggestion={s} busy={busy} act={act} />
                    ))}
                  </div>
                )}
            </section>
          </Tabs.Content>

          <Tabs.Content value="trajectories" className="grid gap-3">
            {snapshot.trajectories.length === 0
              ? (
                <p className="text-sm opacity-65 m-0">
                  No active trajectories yet. Create a YAML trajectory via "+ New machine" or <code className="font-mono">PUT /api/machines/trajectory/:id</code>.
                </p>
              )
              : (
                <div className={TW_GRID}>
                  {snapshot.trajectories.map((m) => (
                    <article key={m.id} className={TW_CARD}>
                      <div className="flex justify-between items-center gap-2">
                        <span className="font-semibold">{m.id}</span>
                        <div className="flex flex-wrap items-center gap-2.5">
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
                                className="inline-flex items-center gap-2 cursor-pointer data-[disabled]:opacity-50"
                              >
                                <Switch.Control className="relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-neutral-300 dark:border-neutral-700 bg-neutral-200 dark:bg-neutral-800 transition-colors data-[state=checked]:border-amber-600 dark:data-[state=checked]:border-amber-400 data-[state=checked]:bg-amber-500">
                                  <Switch.Thumb className="pointer-events-none block h-3.5 w-3.5 translate-x-0.5 rounded-full bg-white shadow-sm transition-transform data-[state=checked]:translate-x-4" />
                                </Switch.Control>
                                <Switch.Label className="text-xs opacity-80 select-none">
                                  {m.enabled ? "Enabled" : "Disabled"}
                                </Switch.Label>
                                <Switch.HiddenInput />
                              </Switch.Root>
                            )
                            : null}
                        </div>
                      </div>
                      {m.description ? <p className="text-sm opacity-65 m-0">{m.description}</p> : null}
                      <MachineInspector machine={m} inlineBoxes={true} busy={busy} act={act} />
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
                      />
                    );
                  })}
                </div>
              )}
          </Tabs.Content>

          <Tabs.Content value="logs" className="grid gap-3">
            <div className="flex justify-between items-center gap-2">
              <h2 className="text-sm font-semibold uppercase tracking-wider opacity-70 m-0">Event logs</h2>
              <div className="flex items-center gap-2">
                <button type="button" className={TW_BTN} onClick={() => void refreshLogs()}>
                  Refresh logs
                </button>
                <a className={TW_BTN} href="/api/logs" target="_blank" rel="noreferrer">
                  /api/logs
                </a>
              </div>
            </div>
            <pre className="rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-3 font-mono text-xs overflow-x-auto max-h-96 overflow-y-auto whitespace-pre-wrap m-0">
              {snapshot.logs.map((l) => `${l.ts} [${l.tag}] ${l.msg}`).join("\n") || "No events logged yet."}
            </pre>
          </Tabs.Content>
        </Tabs.Root>

        <footer className="pt-3 border-t border-neutral-300 dark:border-neutral-800 text-xs opacity-65 flex flex-wrap justify-between gap-3">
          <span className="font-mono">{initial.hash.slice(0, 16)} · deno {initial.deno}</span>
          <span className="flex gap-3">
            <a className="underline" href="/api/machines">/api/machines</a>
            <a className="underline" href="/api/logs">/api/logs</a>
            <a className="underline" href="/version">/version</a>
          </span>
        </footer>
      </main>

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
