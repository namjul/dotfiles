/** @jsxImportSource hono/jsx/dom */

import { render, useEffect, useRef, useState } from "hono/jsx/dom";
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

export interface ClientState {
  readonly snapshot: LiveStateSnapshot;
  readonly streamState: StreamState;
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

export type SelectState =
  | { readonly phase: "idle" }
  | { readonly phase: "dirty"; readonly draft: string }
  | { readonly phase: "submitting"; readonly draft: string };

export type SelectAction =
  | { readonly type: "edit"; readonly value: string; readonly current: string }
  | { readonly type: "commit"; readonly value: string }
  | { readonly type: "reset" }
  | { readonly type: "settled" };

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

export const transitionSelect = (state: SelectState, action: SelectAction): SelectState => {
  switch (action.type) {
    case "edit":
      return action.value === action.current ? { phase: "idle" } : { phase: "dirty", draft: action.value };
    case "commit":
      return { phase: "submitting", draft: action.value };
    case "reset":
      return { phase: "idle" };
    case "settled":
      return state.phase === "submitting" ? { phase: "idle" } : state;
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
        const names = item.actions.map((a) => (isPlainRecord(a) && typeof a.type === "string" ? a.type : "action")).join(", ");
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
// 2. Styling Constants & Transport Helpers
// ============================================================================

const TW_CARD = "rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4 grid gap-3 content-start";
const TW_GRID = "grid grid-cols-[repeat(auto-fit,minmax(19rem,1fr))] gap-4";
const TW_PILL = "inline-block px-2.5 py-0.5 rounded-full text-xs border border-neutral-300 dark:border-neutral-700";
const TW_PILL_ON = "inline-block px-2.5 py-0.5 rounded-full text-xs border border-amber-600 dark:border-amber-400 bg-amber-500/20 font-semibold";
const TW_PILL_PENDING = "inline-block px-2.5 py-0.5 rounded-full text-xs border border-amber-600 dark:border-amber-400 bg-amber-500/20 font-semibold animate-pulse";
const TW_PILL_REVERTED = "inline-block px-2.5 py-0.5 rounded-full text-xs border border-red-600 text-red-600 dark:text-red-400 font-semibold";
const TW_BTN = "px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait no-underline";
const TW_BTN_PRIMARY = "px-2.5 py-1.5 rounded-md border border-amber-600 dark:border-amber-400 bg-amber-500/15 font-semibold text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait";
const TW_BTN_DANGER = "px-2.5 py-1.5 rounded-md border border-red-600 text-red-600 dark:text-red-400 text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait";
const TW_INPUT = "w-full font-mono text-xs p-2 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent";

interface RequestOptions {
  readonly method?: "POST" | "PUT" | "DELETE" | undefined;
  readonly json?: unknown;
  readonly text?: string | undefined;
  readonly onError?: ((message: string) => void) | undefined;
}

type ActFn = (url: string, options?: RequestOptions) => Promise<boolean>;

const copyText = async (text: string): Promise<void> => {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Clipboard access can be denied outside secure gestures.
  }
};

// ============================================================================
// 3. UI Views (hono/jsx/dom)
// ============================================================================

const StateBoxes = ({
  parent,
  activeValue,
}: {
  readonly parent: StateNodeJSON;
  readonly activeValue: unknown;
}) => {
  if (!isPlainRecord(parent.states)) {
    return null;
  }
  return (
    <div class="flex flex-wrap gap-2 items-start">
      {Object.entries(parent.states).map(([name, rawNode]) => {
        const node = rawNode as StateNodeJSON;
        const active = activeValue === name || (isPlainRecord(activeValue) && name in activeValue);
        const childActive = isPlainRecord(activeValue) ? activeValue[name] : undefined;
        const entryActions = (Array.isArray(node.entry) ? node.entry : node.entry ? [node.entry] : [])
          .map((a) => (isPlainRecord(a) && typeof a.type === "string" ? a.type : ""))
          .filter(Boolean);
        const transitions = summarizeTransitions(node);
        const boxCls = active
          ? "rounded-lg border-2 border-amber-600 dark:border-amber-400 bg-amber-500/15 p-2.5 grid gap-1.5"
          : "rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white/50 dark:bg-neutral-950/40 p-2.5 grid gap-1.5 opacity-80";
        return (
          <div key={name} class={boxCls} data-state={name} data-active={active ? "true" : "false"}>
            <div class="font-mono text-xs font-semibold flex items-center gap-1.5">
              {parent.initial === name ? <span title="initial">●</span> : null}
              <span>{name}</span>
            </div>
            {entryActions.length > 0
              ? <div class="font-mono text-[11px] opacity-70">entry: {entryActions.join(", ")}</div>
              : null}
            {transitions.length > 0
              ? (
                <div class="flex flex-wrap gap-1">
                  {transitions.map((t) => (
                    <span key={t} class="font-mono text-[11px] px-1.5 py-0.5 rounded bg-neutral-200/70 dark:bg-neutral-800">{t}</span>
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
}) => {
  const [yamlDraft, setYamlDraft] = useState(machine.yaml);
  const [error, setError] = useState("");

  useEffect(() => {
    setYamlDraft(machine.yaml);
  }, [machine.yaml]);

  const onSave = (e: Event): void => {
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
      <details class="grid gap-2">
        <summary class="cursor-pointer text-sm opacity-75">Statechart, YAML &amp; Stately Sketch</summary>
        {!inlineBoxes
          ? <div class="mt-2"><StateBoxes parent={machine.definition} activeValue={machine.stateValue} /></div>
          : null}
        <div class="flex flex-wrap items-center gap-2 mt-2">
          <button type="button" class={TW_BTN} onClick={() => void copyText(yamlDraft)}>Copy YAML</button>
          <button type="button" class={TW_BTN} onClick={() => void copyText(JSON.stringify(machine.definition, null, 2))}>Copy JSON</button>
          <a class={TW_BTN} href="https://sketch.stately.ai/" target="_blank" rel="noreferrer">Open Stately Sketch</a>
          <a class={TW_BTN} href={`/api/machines/${machine.kind}/${machine.id}.yaml`} target="_blank">Raw YAML</a>
        </div>
        <form class="grid gap-2 mt-2" onSubmit={onSave}>
          <textarea
            name="yaml"
            rows={12}
            spellcheck={false}
            class={TW_INPUT}
            value={yamlDraft}
            onInput={(e) => setYamlDraft((e.target as HTMLTextAreaElement).value)}
          />
          {error ? <p class="text-sm text-red-600 dark:text-red-400 m-0">{error}</p> : null}
          <div class="flex flex-wrap items-center gap-2">
            <button type="submit" class={TW_BTN_PRIMARY} disabled={busy}>Validate &amp; Save YAML</button>
            <button
              type="button"
              class={TW_BTN_DANGER}
              disabled={busy}
              onClick={() => void act(`/api/machines/${machine.kind}/${machine.id}`, { method: "DELETE" })}
            >
              Remove
            </button>
          </div>
        </form>
      </details>
    </>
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
}) => {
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

  const inputRef = useRef<HTMLInputElement>(null);
  const commit = (value: number): void => {
    setSlider((s) => transitionSlider(s, { type: "commit", value }));
    void act(eventUrl, { method: "POST", json: { type: c.event, value } })
      .finally(() => setSlider((s) => transitionSlider(s, { type: "settled" })));
  };
  const commitRef = useRef(commit);
  commitRef.current = commit;

  // hono/jsx/dom aliases onChange to the native "input" event; bind native "change"
  // directly so range sliders commit once on release rather than on every drag pixel.
  useEffect(() => {
    const el = inputRef.current;
    if (el === null) return;
    const onNativeChange = (): void => {
      commitRef.current(Number(el.value));
    };
    el.addEventListener("change", onNativeChange);
    return () => el.removeEventListener("change", onNativeChange);
  }, []);

  return (
    <div class="grid gap-2">
      <div class="flex flex-wrap items-center gap-2.5">
        <input
          ref={inputRef}
          type="range"
          class="flex-1 min-w-32 accent-amber-600"
          min={min}
          max={max}
          value={shown}
          onInput={(e) => setSlider((s) => transitionSlider(s, { type: "input", value: Number((e.target as HTMLInputElement).value) }))}
          onPointerCancel={() => setSlider((s) => transitionSlider(s, { type: "cancel" }))}
          onBlur={() => setSlider((s) => transitionSlider(s, { type: "cancel" }))}
        />
        <span class={`font-mono text-sm${isPending ? " opacity-60" : ""}`}>{shown}{unitSuffix}</span>
      </div>
      {c.presets && c.presets.length > 0
        ? (
          <div class="flex flex-wrap gap-1.5">
            {c.presets.map((p) => (
              <button key={`${p.name}-${p.value}`} type="button" class={TW_BTN} onClick={() => commit(p.value)}>
                {p.name}
              </button>
            ))}
          </div>
        )
        : null}
    </div>
  );
};

const SelectControl = ({
  machine,
  deviceState,
  busy,
  act,
}: {
  readonly machine: MachineView;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly busy: boolean;
  readonly act: ActFn;
}) => {
  const c = machine.control!;
  const values = c.values ?? [];
  const serverRaw = computeControlDisplay(machine, deviceState);
  const serverVal = typeof serverRaw === "string" && values.includes(serverRaw) ? serverRaw : (values[0] ?? "");
  const [cmdVal, setCmdVal] = useState(values[0] ?? "");
  const [sel, setSel] = useState<SelectState>({ phase: "idle" });
  const eventUrl = `/api/machines/coupling/${machine.id}/event`;

  if (machine.sync === undefined) {
    return (
      <div class="flex flex-wrap items-center gap-2.5">
        <select
          class="px-2 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm"
          value={cmdVal}
          onChange={(e) => setCmdVal((e.target as HTMLSelectElement).value)}
        >
          {values.map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
        <button
          type="button"
          class={TW_BTN}
          disabled={busy}
          onClick={() => void act(eventUrl, { method: "POST", json: { type: c.event, value: cmdVal } })}
        >
          Apply
        </button>
      </div>
    );
  }

  const shown = sel.phase === "idle" ? serverVal : sel.draft;
  const apply = (): void => {
    setSel((s) => transitionSelect(s, { type: "commit", value: shown }));
    void act(eventUrl, { method: "POST", json: { type: c.event, value: shown } })
      .finally(() => setSel((s) => transitionSelect(s, { type: "settled" })));
  };

  return (
    <div class="flex flex-wrap items-center gap-2.5">
      <select
        class="px-2 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm"
        value={shown}
        onChange={(e) => setSel((s) => transitionSelect(s, { type: "edit", value: (e.target as HTMLSelectElement).value, current: serverVal }))}
      >
        {values.map((v) => <option key={v} value={v}>{v}</option>)}
      </select>
      <button type="button" class={TW_BTN} disabled={busy} onClick={apply}>Apply</button>
      {sel.phase === "dirty"
        ? (
          <button
            type="button"
            class="text-xs underline opacity-70 hover:opacity-100 cursor-pointer"
            onClick={() => setSel((s) => transitionSelect(s, { type: "reset" }))}
          >
            Reset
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
}) => {
  const c = machine.control;
  if (c === undefined) return null;

  if (c.type === "toggle") {
    const rawShown = computeControlDisplay(machine, deviceState);
    const shown = typeof rawShown === "string" ? rawShown : "unknown";
    const isPending = machine.sync?.state === "pending";
    const next = computeToggleNext(shown);
    const pillCls = `${shown === "ON" ? TW_PILL_ON : TW_PILL}${isPending ? " opacity-60" : ""}`;
    const pillText = shown === "TOGGLE" ? "toggling..." : shown;
    const btnText = shown === "ON" ? "Turn off" : shown === "OFF" ? "Turn on" : "Toggle";
    return (
      <div class="flex flex-wrap items-center gap-2.5">
        <span class={pillCls}>{pillText}</span>
        <button
          type="button"
          class={TW_BTN_PRIMARY}
          disabled={busy}
          onClick={() =>
            void act(`/api/machines/coupling/${machine.id}/event`, {
              method: "POST",
              json: next !== undefined ? { type: c.event, value: next } : { type: c.event },
            })
          }
        >
          {btnText}
        </button>
      </div>
    );
  }

  if (c.type === "slider") {
    return <SliderControl machine={machine} deviceState={deviceState} act={act} />;
  }

  return <SelectControl machine={machine} deviceState={deviceState} busy={busy} act={act} />;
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
}) => (
  <div class="rounded-lg border border-red-600/50 bg-red-500/10 p-2.5 grid gap-1.5 text-xs">
    <div class="flex justify-between items-start gap-2">
      <span class="font-semibold text-red-700 dark:text-red-300">{error.summary}</span>
      <button
        type="button"
        class="underline opacity-70 hover:opacity-100 cursor-pointer shrink-0"
        onClick={() => void act(`/api/machines/coupling/${machineId}/event`, { method: "POST", json: { type: "sync:dismiss" } })}
      >
        Dismiss
      </button>
    </div>
    <p class="font-mono text-[11px] opacity-80 m-0">{error.facts.join(" · ")}</p>
    <p class="opacity-85 m-0">{error.hint}</p>
    <div class="flex flex-wrap items-center gap-3">
      {zigbeeUrl ? <a class="underline" href={zigbeeUrl} target="_blank" rel="noreferrer">Open Zigbee2MQTT</a> : null}
      <details class="flex-1 min-w-0">
        <summary class="cursor-pointer opacity-70">Raw error</summary>
        <pre class="mt-1 p-2 rounded bg-neutral-950/10 dark:bg-neutral-950/60 font-mono text-[11px] whitespace-pre-wrap break-words m-0">{error.raw}</pre>
      </details>
    </div>
  </div>
);

const CreateMachineForm = ({
  busy,
  act,
}: {
  readonly busy: boolean;
  readonly act: ActFn;
}) => {
  const [kind, setKind] = useState<"coupling" | "trajectory">("coupling");
  const [id, setId] = useState("");
  const [yaml, setYaml] = useState("");
  const [error, setError] = useState("");

  const onSubmit = async (e: Event): Promise<void> => {
    e.preventDefault();
    const ok = await act(`/api/machines/${kind}/${id}`, { method: "PUT", text: yaml, onError: setError });
    if (ok) {
      setId("");
      setYaml("");
    }
  };

  return (
    <details class="grid gap-2">
      <summary class="cursor-pointer text-sm opacity-75">Create custom YAML coupling or trajectory</summary>
      <form class="grid gap-2 mt-2" onSubmit={(e) => void onSubmit(e)}>
        <div class="flex flex-wrap items-center gap-2">
          <select
            class="px-2 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm"
            value={kind}
            onChange={(e) => setKind((e.target as HTMLSelectElement).value as "coupling" | "trajectory")}
          >
            <option value="coupling">coupling</option>
            <option value="trajectory">trajectory</option>
          </select>
          <input
            type="text"
            class="flex-1 min-w-48 px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm"
            value={id}
            onInput={(e) => setId((e.target as HTMLInputElement).value)}
            placeholder="id (e.g. studio_evening)"
            required
          />
        </div>
        <textarea
          value={yaml}
          onInput={(e) => setYaml((e.target as HTMLTextAreaElement).value)}
          rows={10}
          class={TW_INPUT}
          placeholder="XState v6 MachineJSON in YAML..."
          required
        />
        {error ? <p class="text-sm text-red-600 dark:text-red-400 m-0">{error}</p> : null}
        <div>
          <button type="submit" class={TW_BTN_PRIMARY} disabled={busy}>Validate &amp; Create</button>
        </div>
      </form>
    </details>
  );
};

const SuggestionCard = ({
  suggestion,
  busy,
  act,
}: {
  readonly suggestion: Suggestion;
  readonly busy: boolean;
  readonly act: ActFn;
}) => (
  <article class={TW_CARD}>
    <div class="flex justify-between items-center gap-2">
      <span class="font-semibold">{suggestion.label}</span>
      <span class={TW_PILL}>{suggestion.controlType}</span>
    </div>
    <p class="text-sm opacity-65">{suggestion.description}</p>
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        class={TW_BTN_PRIMARY}
        disabled={busy}
        onClick={() => void act(`/api/machines/coupling/${suggestion.id}`, { method: "PUT", text: suggestion.yaml })}
      >
        Add coupling
      </button>
    </div>
    <details class="grid gap-2">
      <summary class="cursor-pointer text-sm opacity-75">Preview YAML</summary>
      <textarea rows={8} readOnly class={`${TW_INPUT} mt-2`} value={suggestion.yaml} />
    </details>
  </article>
);

const DeviceCard = ({
  device,
  otaLabel,
  scalarLine,
}: {
  readonly device: DiscoveredDevice;
  readonly otaLabel: string;
  readonly scalarLine: string;
}) => (
  <article class={TW_CARD}>
    <div class="flex justify-between items-center gap-2">
      <span class="font-semibold">{device.friendlyName}</span>
      <div class="flex flex-wrap items-center gap-1.5">
        {device.vendor || device.model
          ? <span class={TW_PILL}>{[device.vendor, device.model].filter(Boolean).join(" · ")}</span>
          : null}
        {device.softwareBuildId ? <span class={TW_PILL}>fw {device.softwareBuildId}</span> : null}
      </div>
    </div>
    {device.description && device.description !== device.friendlyName
      ? <p class="text-sm opacity-65">{device.description}</p>
      : null}
    <div class="flex flex-wrap items-center gap-1.5">
      {device.controls.map((c) => <span key={c.property} class={TW_PILL}>{c.property} ({c.type})</span>)}
      {device.inputs.map((inp) => <span key={inp} class={TW_PILL}>in: {inp}</span>)}
      {otaLabel ? <span class={TW_PILL_ON}>{otaLabel}</span> : null}
    </div>
    <p class="font-mono text-xs opacity-65 m-0">{scalarLine}</p>
  </article>
);

export const SmarthomeApp = ({ initial }: { readonly initial: InitialPayload }) => {
  const [snapshot, setSnapshot] = useState<LiveStateSnapshot>(initial.snapshot);
  const [streamState, setStreamState] = useState<StreamState>("connecting");
  const [inFlight, setInFlight] = useState(0);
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
        onError?.(data.error || "Request failed");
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

  return (
    <main class="max-w-5xl mx-auto p-6 grid gap-8">
      <header class="flex flex-wrap justify-between items-baseline gap-3 pb-3 border-b border-neutral-300 dark:border-neutral-800">
        <h1 class="text-2xl font-semibold tracking-tight">smarthome</h1>
        <div class="flex flex-wrap items-baseline gap-3">
          <div class={streamState === "reconnecting" ? "font-mono text-sm text-amber-600 dark:text-amber-400" : "font-mono text-sm opacity-65"}>
            {formatHeaderStatus(snapshot, streamState)}
          </div>
          {initial.zigbeeUrl
            ? <a class="text-sm underline opacity-75 hover:opacity-100" href={initial.zigbeeUrl} target="_blank" rel="noreferrer">Zigbee2MQTT</a>
            : null}
        </div>
      </header>

      <section class="grid gap-3">
        <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Couplings</h2>
        {snapshot.couplings.length === 0
          ? <p class="text-sm opacity-65">No active couplings yet. Pick a suggested device control below or create a YAML coupling.</p>
          : (
            <div class={TW_GRID}>
              {snapshot.couplings.map((m) => {
                const syncState = m.sync?.state;
                const pillCls = syncState === "pending"
                  ? TW_PILL_PENDING
                  : syncState === "reverted"
                    ? TW_PILL_REVERTED
                    : TW_PILL;
                const devState = m.control ? snapshot.deviceStates[m.control.device] : undefined;
                return (
                  <article key={m.id} class={TW_CARD}>
                    <div class="flex justify-between items-center gap-2">
                      <span class="font-semibold">{m.control?.label ?? m.id}</span>
                      <span class={pillCls}>{formatCouplingBadge(m)}</span>
                    </div>
                    {m.description ? <p class="text-sm opacity-65">{m.description}</p> : null}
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

      <section class="grid gap-3">
        <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Trajectories</h2>
        {snapshot.trajectories.length === 0
          ? (
            <p class="text-sm opacity-65">
              No active trajectories yet. Create a YAML trajectory below or via <code class="font-mono">PUT /api/machines/trajectory/:id</code>.
            </p>
          )
          : (
            <div class={TW_GRID}>
              {snapshot.trajectories.map((m) => (
                <article key={m.id} class={TW_CARD}>
                  <div class="flex justify-between items-center gap-2">
                    <span class="font-semibold">{m.id}</span>
                    <div class="flex flex-wrap items-center gap-2">
                      <span class={m.enabled === true ? TW_PILL_ON : TW_PILL}>{m.stateLabel}</span>
                      {m.enabled !== undefined
                        ? (
                          <button
                            type="button"
                            class={TW_BTN_PRIMARY}
                            disabled={busy}
                            onClick={() =>
                              void act(`/api/machines/trajectory/${m.id}/event`, {
                                method: "POST",
                                json: { type: m.enabled ? "ui:disable" : "ui:enable" },
                              })
                            }
                          >
                            {m.enabled ? "Turn trajectory off" : "Turn trajectory on"}
                          </button>
                        )
                        : null}
                    </div>
                  </div>
                  {m.description ? <p class="text-sm opacity-65">{m.description}</p> : null}
                  <MachineInspector machine={m} inlineBoxes={true} busy={busy} act={act} />
                </article>
              ))}
            </div>
          )}
      </section>

      <section class="grid gap-3">
        <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Suggested couplings</h2>
        {snapshot.suggestions.length === 0
          ? <p class="text-sm opacity-65">All suggested device controls are already active.</p>
          : (
            <div class={TW_GRID}>
              {snapshot.suggestions.map((s) => (
                <SuggestionCard key={s.id} suggestion={s} busy={busy} act={act} />
              ))}
            </div>
          )}
      </section>

      <section class="grid gap-3">
        <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Connected devices</h2>
        {snapshot.devices.length === 0
          ? <p class="text-sm opacity-65">Waiting for devices from <code class="font-mono">zigbee2mqtt/bridge/devices</code>.</p>
          : (
            <div class={TW_GRID}>
              {snapshot.devices.map((d) => {
                const summary = snapshot.deviceSummaries[d.friendlyName] ?? { otaLabel: "", scalarLine: "No live state reported yet." };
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
      </section>

      <section>
        <CreateMachineForm busy={busy} act={act} />
      </section>

      <section class="grid gap-3">
        <div class="flex justify-between items-center gap-2">
          <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Logs</h2>
          <div class="flex items-center gap-2">
            <button type="button" class={TW_BTN} onClick={() => void refreshLogs()}>Refresh logs</button>
            <a class={TW_BTN} href="/api/logs" target="_blank">/api/logs</a>
          </div>
        </div>
        <pre class="rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-3 font-mono text-xs overflow-x-auto max-h-72 overflow-y-auto whitespace-pre-wrap">
          {snapshot.logs.map((l) => `${l.ts} [${l.tag}] ${l.msg}`).join("\n") || "No events logged yet."}
        </pre>
      </section>

      <footer class="pt-3 border-t border-neutral-300 dark:border-neutral-800 text-xs opacity-65 flex flex-wrap justify-between gap-3">
        <span class="font-mono">{initial.hash.slice(0, 16)} · deno {initial.deno}</span>
        <span class="flex gap-3">
          <a class="underline" href="/api/machines">/api/machines</a>
          <a class="underline" href="/api/logs">/api/logs</a>
          <a class="underline" href="/version">/version</a>
        </span>
      </footer>
    </main>
  );
};

if (typeof document !== "undefined") {
  const root = document.getElementById("root");
  const initialEl = document.getElementById("initial-state");
  if (root !== null && initialEl !== null) {
    const initial = JSON.parse(initialEl.textContent || "{}") as InitialPayload;
    render(<SmarthomeApp initial={initial} />, root);
  }
}
