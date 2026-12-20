// ============================================================================
// 1. Imports & Configuration
// ============================================================================

import * as Evolu from "@evolu/common";
import {
  type ConsoleDep,
  type ConsoleEntry,
  err,
  isPlainObject,
  ok,
  type Result,
  safelyStringifyUnknownValue,
  type TimeDep,
  tryAsync,
  trySync,
  type Typed,
} from "@evolu/common";
import * as Cel from "@marcbachmann/cel-js";
import { parse as parseYaml, stringify as stringifyYaml } from "@std/yaml";
import tailwindScript from "@tailwindcss/browser" with { type: "text" };
import alpineScript from "alpinejs/dist/cdn.min.js" with { type: "text" };
import { Hono, type MiddlewareHandler } from "hono";
import { html, raw } from "hono/html";
import { connect, type MqttClient } from "mqtt";
import * as SunCalc from "suncalc";
import {
  type AnyActor,
  createActor,
  machineFromJSON,
  type MachineJSON,
  machineToJSON,
  type StateNodeJSON,
} from "xstate";

const BROKER_URL = Deno.env.get("MQTT_URL") ?? "mqtt://127.0.0.1:1883";
const PORT = Number(Deno.env.get("PORT") ?? "8093");
const DATA_DIR = Deno.env.get("DATA_DIR") ?? `${Deno.cwd()}/.state`;
const TIME_ZONE = Deno.env.get("SMARTHOME_TZ") ?? "Europe/Vienna";
const LATITUDE = Number(Deno.env.get("SMARTHOME_LAT") ?? "48.2082");
const LONGITUDE = Number(Deno.env.get("SMARTHOME_LON") ?? "16.3738");
const TIMEOUT_MS = 3000;
const TICK_INTERVAL_MS = 5 * 60 * 1000;
const MAX_LOG_ENTRIES = 100;

// ============================================================================
// 2. Domain Codecs, Types & Errors (@evolu/common)
// ============================================================================

export const MachineId = Evolu.regex("MachineId", /^[a-z0-9][a-z0-9_-]{0,63}$/)(Evolu.String);
export type MachineId = Evolu.InferType<typeof MachineId>;

export const MachineKind = Evolu.union(Evolu.literal("coupling"), Evolu.literal("trajectory"));
export type MachineKind = Evolu.InferType<typeof MachineKind>;

const PublishParams = Evolu.object({
  device: Evolu.NonEmptyTrimmedString,
  onlyWhenOn: Evolu.optional(Evolu.Boolean),
  payload: Evolu.optional(Evolu.JsonObject),
  property: Evolu.optional(Evolu.NonEmptyTrimmedString),
  value: Evolu.optional(Evolu.Unknown),
  transition: Evolu.optional(Evolu.FiniteNumber),
});

export type ControlType = "toggle" | "slider" | "select";

export interface WorldClock {
  readonly minute: number;
  readonly sunsetMinute: number;
  readonly time: string;
  readonly sunset: string;
  readonly timeZone: string;
}

export interface ControlPreset {
  readonly name: string;
  readonly value: number;
}

export interface ControlSpec {
  readonly type: ControlType;
  readonly device: string;
  readonly property: string;
  readonly event: string;
  readonly label: string;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly unit?: string | undefined;
  readonly values?: ReadonlyArray<string> | undefined;
  readonly presets?: ReadonlyArray<ControlPreset> | undefined;
}

export interface DiscoveredDevice {
  readonly friendlyName: string;
  readonly description: string;
  readonly vendor: string;
  readonly model: string;
  readonly controls: ReadonlyArray<ControlSpec>;
  readonly inputs: ReadonlyArray<string>;
}

export interface Suggestion {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly device: string;
  readonly controlType: ControlType;
  readonly yaml: string;
}

export interface MachineView {
  readonly id: MachineId;
  readonly kind: MachineKind;
  readonly description: string;
  readonly stateValue: unknown;
  readonly stateLabel: string;
  readonly enabled: boolean | undefined;
  readonly control: ControlSpec | undefined;
  readonly definition: MachineJSON;
  readonly yaml: string;
}

export interface LogEntry {
  readonly ts: string;
  readonly level: string;
  readonly tag: string;
  readonly msg: string;
}

export interface InvalidMachineIdError extends Typed<"InvalidMachineId"> {
  readonly value: unknown;
}

export interface InvalidMachineYamlError extends Typed<"InvalidMachineYaml"> {
  readonly message: string;
}

export interface MachineNotFoundError extends Typed<"MachineNotFound"> {
  readonly kind: MachineKind;
  readonly id: string;
}

export interface StorageError extends Typed<"StorageError"> {
  readonly message: string;
}

export type MachineError =
  | InvalidMachineIdError
  | InvalidMachineYamlError
  | MachineNotFoundError
  | StorageError;

export interface PublishDep {
  readonly publish: (device: string, payload: Readonly<Record<string, unknown>>) => Promise<void> | void;
}

export interface RuntimeDeps extends TimeDep, ConsoleDep, PublishDep {
  readonly dataDir: string;
  readonly getLogs?: (() => ReadonlyArray<LogEntry>) | undefined;
  readonly timeZone?: string | undefined;
  readonly latitude?: number | undefined;
  readonly longitude?: number | undefined;
}

interface ManagedMachine {
  readonly id: MachineId;
  readonly kind: MachineKind;
  readonly yaml: string;
  readonly definition: MachineJSON;
  readonly actor: AnyActor;
}

const formatMachineError = (error: MachineError): string => {
  switch (error.type) {
    case "InvalidMachineId":
      return `Invalid machine id "${String(error.value)}"`;
    case "InvalidMachineYaml":
      return error.message;
    case "MachineNotFound":
      return `Machine "${error.kind}/${error.id}" not found`;
    case "StorageError":
      return error.message;
  }
};

// ============================================================================
// 3. World Time & CEL Evaluator (@exprLang: "cel")
// ============================================================================

const localMinutes = (date: Date, timeZone: string): number => {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  return pick("hour") * 60 + pick("minute");
};

const formatMinutes = (minutes: number): string => {
  const clamped = ((Math.round(minutes) % 1440) + 1440) % 1440;
  return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
};

export const computeWorldClock = (
  now: Date,
  latitude: number = LATITUDE,
  longitude: number = LONGITUDE,
  timeZone: string = TIME_ZONE,
): WorldClock => {
  const minute = localMinutes(now, timeZone);
  const sunsetDate = SunCalc.getTimes(now, latitude, longitude).sunset;
  const sunsetMinute =
    sunsetDate === null || Number.isNaN(sunsetDate.getTime()) ? 18 * 60 : localMinutes(sunsetDate, timeZone);
  return {
    minute,
    sunsetMinute,
    time: formatMinutes(minute),
    sunset: formatMinutes(sunsetMinute),
    timeZone,
  };
};

export const interpolateRange = (
  from: number,
  to: number,
  startMinute: number,
  endMinute: number,
  nowMinute: number,
): number => {
  if (endMinute <= startMinute) {
    return Math.round(to);
  }
  const progress = Math.max(0, Math.min(1, (nowMinute - startMinute) / (endMinute - startMinute)));
  return Math.round(from + (to - from) * progress);
};

const toCelValue = (value: unknown): unknown => {
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (Array.isArray(value)) return value.map(toCelValue);
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toCelValue(v)]));
  return value;
};

export const evaluateCel = (
  source: string,
  scope: Readonly<Record<string, unknown>>,
  nowMinute: number,
): unknown => {
  const env = new Cel.Environment({ unlistedVariablesAreDyn: true });
  env.registerFunction("ramp(dyn, dyn, dyn, dyn): double", (from: unknown, to: unknown, start: unknown, end: unknown) =>
    interpolateRange(Number(from), Number(to), Number(start), Number(end), nowMinute),
  );
  const result: unknown = env.evaluate(source, toCelValue(scope) as Record<string, unknown>);
  return typeof result === "bigint" ? Number(result) : result;
};

// ============================================================================
// 4. Device Discovery & Coupling Suggestions (1 Parameter -> 1 Control)
// ============================================================================

const sanitizeId = (value: string): string =>
  value.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z0-9]+/, "").slice(0, 64);

const formatDeviceLabel = (friendlyName: string): string =>
  friendlyName
    .split(/[_-]+/)
    .filter((p) => p.length > 0)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join(" ");

const extractPresets = (raw: unknown): ReadonlyArray<ControlPreset> | undefined => {
  if (!Array.isArray(raw)) {
    return undefined;
  }
  const presets = raw.filter(
    (item): item is ControlPreset =>
      isPlainObject(item) && typeof item.name === "string" && typeof item.value === "number",
  );
  return presets.length > 0 ? presets : undefined;
};

// Extracts primary writable controls and read-only inputs (skipping config/diagnostic noise).
const collectExposes = (
  device: string,
  exposes: ReadonlyArray<unknown>,
  outControls: ControlSpec[],
  outInputs: string[],
): void => {
  for (const entry of exposes) {
    if (!isPlainObject(entry) || entry.category === "config" || entry.category === "diagnostic") {
      continue;
    }
    if (Array.isArray(entry.features) && entry.type !== "composite") {
      collectExposes(device, entry.features, outControls, outInputs);
      continue;
    }
    if (entry.type === "composite" || typeof entry.property !== "string" || entry.property === "identify") {
      continue;
    }

    const access = typeof entry.access === "number" ? entry.access : 0;
    if ((access & 2) === 0) {
      if ((access & 1) !== 0) {
        outInputs.push(entry.property);
      }
      continue;
    }

    const rawLabel = typeof entry.label === "string" ? entry.label : entry.property;
    const label = `${formatDeviceLabel(device)} ${rawLabel.toLowerCase()}`;

    if (entry.type === "binary") {
      outControls.push({ type: "toggle", device, property: entry.property, event: "ui:press", label });
    } else if (entry.type === "numeric") {
      const presets = extractPresets(entry.presets);
      outControls.push({
        type: "slider",
        device,
        property: entry.property,
        event: "ui:set",
        label,
        ...(typeof entry.value_min === "number" ? { min: entry.value_min } : {}),
        ...(typeof entry.value_max === "number" ? { max: entry.value_max } : {}),
        ...(typeof entry.unit === "string" ? { unit: entry.unit } : {}),
        ...(presets !== undefined ? { presets } : {}),
      });
    } else if (entry.type === "enum" && Array.isArray(entry.values)) {
      const values = entry.values.filter((v): v is string => typeof v === "string");
      if (values.length > 0) {
        outControls.push({ type: "select", device, property: entry.property, event: "ui:set", label, values });
      }
    }
  }
};

export const parseBridgeDevices = (payload: Uint8Array): Result<ReadonlyArray<DiscoveredDevice>, InvalidMachineYamlError> => {
  const decoded = trySync(
    () => JSON.parse(new TextDecoder().decode(payload)) as unknown,
    (cause): InvalidMachineYamlError => ({
      type: "InvalidMachineYaml",
      message: cause instanceof Error ? cause.message : String(cause),
    }),
  );
  if (!decoded.ok) return decoded;
  if (!Array.isArray(decoded.value)) return ok([]);

  const devices: DiscoveredDevice[] = [];
  for (const entry of decoded.value) {
    if (!isPlainObject(entry) || entry.type === "Coordinator" || typeof entry.friendly_name !== "string") {
      continue;
    }
    const definition = isPlainObject(entry.definition) ? entry.definition : undefined;
    const exposes = definition && Array.isArray(definition.exposes) ? definition.exposes : [];
    const controls: ControlSpec[] = [];
    const inputs: string[] = [];
    collectExposes(entry.friendly_name, exposes, controls, inputs);

    devices.push({
      friendlyName: entry.friendly_name,
      description: typeof definition?.description === "string" ? definition.description : entry.friendly_name,
      vendor: typeof definition?.vendor === "string" ? definition.vendor : "",
      model: typeof definition?.model === "string" ? definition.model : "",
      controls,
      inputs,
    });
  }
  return ok(devices);
};

const buildCouplingMachine = (control: ControlSpec): MachineJSON => {
  const id = sanitizeId(`${control.device}_${control.property}`);
  if (control.type === "toggle") {
    return {
      id,
      description: `Toggle ${control.device} ${control.property}`,
      meta: { kind: "coupling", control },
      initial: "ready",
      states: {
        ready: {
          on: {
            "ui:press": {
              actions: [{ type: "publish", params: { device: control.device, payload: { [control.property]: "TOGGLE" } } }],
            },
          },
        },
      },
    };
  }

  return {
    id,
    description: `Control ${control.device} ${control.property}`,
    "@exprLang": "cel",
    meta: { kind: "coupling", control },
    initial: "ready",
    states: {
      ready: {
        on: {
          "ui:set": {
            actions: [
              {
                type: "publish",
                params: { device: control.device, property: control.property, value: { "@expr": "event.value" } },
              },
            ],
          },
        },
      },
    },
  };
};

// Suggestions are strictly 1-parameter -> 1-control couplings implied by device exposes.
// Trajectories depend on the lived context of the space and are never guessed by the machine.
export const buildSuggestions = (
  devices: ReadonlyArray<DiscoveredDevice>,
  activeKeys: ReadonlySet<string>,
): ReadonlyArray<Suggestion> => {
  const suggestions: Suggestion[] = [];
  for (const device of devices) {
    for (const control of device.controls) {
      const def = buildCouplingMachine(control);
      const id = def.id ?? sanitizeId(`${control.device}_${control.property}`);
      if (!activeKeys.has(`coupling:${id}`)) {
        suggestions.push({
          id,
          label: control.label,
          description: def.description ?? "",
          device: device.friendlyName,
          controlType: control.type,
          yaml: stringifyYaml(def),
        });
      }
    }
  }
  return suggestions;
};

// ============================================================================
// 5. Console Output & XState v6 Runtime (@evolu/common Deps + Result)
// ============================================================================

const formatConsoleArg = (arg: unknown): string =>
  typeof arg === "string" ? arg : safelyStringifyUnknownValue(arg);

export const createBufferedConsole = (
  deps: TimeDep,
  options: { readonly native?: boolean | undefined } = {},
): { readonly console: Evolu.Console; readonly getLogs: () => ReadonlyArray<LogEntry> } => {
  const entries: LogEntry[] = [];
  const storeOutput = Evolu.createConsoleStoreOutput();

  storeOutput.entry.subscribe(() => {
    const entry: ConsoleEntry | null = storeOutput.entry.get();
    if (entry === null) return;
    entries.unshift({
      ts: new Date(deps.time.now()).toISOString().slice(11, 23),
      level: entry.method,
      tag: entry.path.join(":") || "app",
      msg: entry.args.map(formatConsoleArg).join(" "),
    });
    if (entries.length > MAX_LOG_ENTRIES) {
      entries.length = MAX_LOG_ENTRIES;
    }
  });

  const output = options.native === false
    ? storeOutput
    : Evolu.createMultiOutput([Evolu.createNativeConsoleOutput(), storeOutput]);

  const console_ = Evolu.createConsole({
    level: "debug",
    output,
    formatter: Evolu.createConsoleFormatter(deps)({ timestampFormat: "absolute" }),
  });

  return {
    console: console_,
    getLogs: (): ReadonlyArray<LogEntry> => [...entries],
  };
};

const kindDir = (kind: MachineKind): string => (kind === "coupling" ? "couplings" : "trajectories");

const formatStateValue = (value: unknown): string =>
  typeof value === "string"
    ? value
    : isPlainObject(value)
      ? Object.entries(value).map(([k, v]) => `${k}.${formatStateValue(v)}`).join(" + ")
      : String(value);

const detectEnabled = (definition: MachineJSON, stateValue: unknown): boolean | undefined => {
  if (!isPlainObject(definition.states) || !("disabled" in definition.states) || !("enabled" in definition.states)) {
    return undefined;
  }
  return stateValue !== "disabled";
};

export const createRuntime = (deps: RuntimeDeps) => {
  const timeZone = deps.timeZone ?? TIME_ZONE;
  const latitude = deps.latitude ?? LATITUDE;
  const longitude = deps.longitude ?? LONGITUDE;

  const logEvent = deps.console.child("event");
  const logAction = deps.console.child("action");
  const logState = deps.console.child("state");
  const logMqttTx = deps.console.child("mqtt:tx");
  const logMqttRx = deps.console.child("mqtt:rx");
  const logDisk = deps.console.child("disk");

  const managed = new Map<string, ManagedMachine>();
  const deviceStates = new Map<string, Record<string, unknown>>();
  // Deduplicates repeated onlyWhenOn publishes during multi-second Zigbee transitions.
  const lastOnlyWhenOn = new Map<string, string>();
  let discoveredDevices: ReadonlyArray<DiscoveredDevice> = [];

  const keyOf = (kind: MachineKind, id: string): string => `${kind}:${id}`;
  const getWorld = (): WorldClock => computeWorldClock(new Date(deps.time.now()), latitude, longitude, timeZone);

  const emitPublish = (device: string, payload: Readonly<Record<string, unknown>>): void => {
    const current = deviceStates.get(device) ?? {};
    const next: Record<string, unknown> = { ...current };
    for (const [k, v] of Object.entries(payload)) {
      if (k === "state" && v === "TOGGLE") {
        next.state = current.state === "ON" ? "OFF" : "ON";
      } else if (k !== "transition") {
        next[k] = v;
      }
    }
    deviceStates.set(device, next);
    const json = JSON.stringify(payload);
    logMqttTx.info(`-> zigbee2mqtt/${device}/set`, json);
    void tryAsync(
      () => Promise.resolve(deps.publish(device, payload)),
      (cause) => (cause instanceof Error ? cause.message : String(cause)),
    ).then((res) => {
      if (res.ok) logMqttTx.info(`ok zigbee2mqtt/${device}/set`, json);
      else logMqttTx.error(`FAIL zigbee2mqtt/${device}/set`, json, res.error);
    });
  };

  const compileMachine = (kind: MachineKind, id: MachineId, yamlText: string): Result<ManagedMachine, InvalidMachineYamlError> => {
    const parsed = trySync(
      () => parseYaml(yamlText) as unknown,
      (cause): InvalidMachineYamlError => ({
        type: "InvalidMachineYaml",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    if (!parsed.ok) return parsed;
    if (!isPlainObject(parsed.value) || !isPlainObject(parsed.value.states)) {
      return err({
        type: "InvalidMachineYaml",
        message: "YAML must define an XState v6 machine object with a top-level 'states' map",
      });
    }

    const definition = { ...parsed.value, id } as unknown as MachineJSON;
    const built = trySync(
      () =>
        machineFromJSON(definition, {
          actions: {
            publish: (rawParams: unknown): void => {
              const decoded = PublishParams.fromUnknown(rawParams);
              if (!decoded.ok) {
                logAction.warn(`${kind}/${id} publish skipped (invalid params)`, decoded.error);
                return;
              }
              const p = decoded.value;
              const onlyWhenOn = p.onlyWhenOn === true;
              const knownState = deviceStates.get(p.device)?.state;
              if (onlyWhenOn && knownState !== "ON") {
                logAction.debug(`${kind}/${id} publish skipped (onlyWhenOn, ${p.device}.state=${String(knownState)})`);
                return;
              }

              let payload: Record<string, unknown> | undefined;
              if (p.payload !== undefined) {
                payload = { ...p.payload };
              } else if (p.property !== undefined && p.value !== undefined) {
                payload = { [p.property]: p.value };
              }
              if (payload === undefined) {
                logAction.warn(`${kind}/${id} publish skipped (empty payload)`, rawParams);
                return;
              }
              if (p.transition !== undefined && payload.transition === undefined) {
                payload.transition = p.transition;
              }

              if (onlyWhenOn) {
                const dedupeKey = `${kind}:${id}:${p.device}`;
                const sig = JSON.stringify(payload);
                if (lastOnlyWhenOn.get(dedupeKey) === sig) {
                  logAction.debug(`${kind}/${id} publish skipped (dedupe)`, sig);
                  return;
                }
                lastOnlyWhenOn.set(dedupeKey, sig);
              }
              emitPublish(p.device, payload);
            },
          },
          evaluators: {
            cel: ({ source, scope }): unknown => {
              const world = getWorld();
              return evaluateCel(
                source,
                {
                  event: scope.event,
                  context: scope.context,
                  params: scope.params,
                  world,
                  devices: Object.fromEntries(deviceStates),
                },
                world.minute,
              );
            },
          },
        }),
      (cause): InvalidMachineYamlError => ({
        type: "InvalidMachineYaml",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    if (!built.ok) return built;

    return ok({
      id,
      kind,
      yaml: yamlText,
      definition: machineToJSON(built.value),
      actor: createActor(built.value),
    });
  };

  const toView = (entry: ManagedMachine): MachineView => {
    const stateValue = entry.actor.getSnapshot().value;
    const control = isPlainObject(entry.definition.meta) && isPlainObject(entry.definition.meta.control)
      ? (entry.definition.meta.control as unknown as ControlSpec)
      : undefined;
    return {
      id: entry.id,
      kind: entry.kind,
      description: entry.definition.description ?? "",
      stateValue,
      stateLabel: formatStateValue(stateValue),
      enabled: detectEnabled(entry.definition, stateValue),
      control,
      definition: entry.definition,
      yaml: entry.yaml,
    };
  };

  const dispatch = (
    entry: ManagedMachine,
    event: Readonly<Record<string, unknown>> & { readonly type: string },
  ): void => {
    const before = formatStateValue(entry.actor.getSnapshot().value);
    entry.actor.send(event);
    const after = formatStateValue(entry.actor.getSnapshot().value);
    if (before !== after) {
      logState.info(`${entry.kind}/${entry.id}: ${before} -> ${after} (${event.type})`);
    }
  };

  const activate = (entry: ManagedMachine): void => {
    const key = keyOf(entry.kind, entry.id);
    managed.get(key)?.actor.stop();
    for (const k of Array.from(lastOnlyWhenOn.keys())) {
      if (k.startsWith(`${key}:`)) {
        lastOnlyWhenOn.delete(k);
      }
    }
    managed.set(key, entry);
    entry.actor.start();
  };

  const ensureDirs = async (): Promise<Result<void, StorageError>> =>
    tryAsync(
      async () => {
        await Deno.mkdir(`${deps.dataDir}/couplings`, { recursive: true });
        await Deno.mkdir(`${deps.dataDir}/trajectories`, { recursive: true });
      },
      (cause): StorageError => ({
        type: "StorageError",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    );

  const loadKind = async (kind: MachineKind): Promise<void> => {
    const dir = `${deps.dataDir}/${kindDir(kind)}`;
    for await (const item of Deno.readDir(dir)) {
      if (!item.isFile || !item.name.endsWith(".yaml")) continue;
      const idRes = MachineId.fromUnknown(item.name.slice(0, -5));
      if (!idRes.ok) continue;

      const textRes = await tryAsync(
        () => Deno.readTextFile(`${dir}/${item.name}`),
        (cause) => (cause instanceof Error ? cause.message : String(cause)),
      );
      if (!textRes.ok) {
        logDisk.error(`Failed reading ${kind}/${idRes.value}:`, textRes.error);
        continue;
      }
      const compiled = compileMachine(kind, idRes.value, textRes.value);
      if (!compiled.ok) {
        logDisk.error(`Skipping invalid ${kind}/${idRes.value}:`, compiled.error.message);
        continue;
      }
      activate(compiled.value);
    }
  };

  return {
    loadFromDisk: async (): Promise<Result<void, StorageError>> => {
      const dirs = await ensureDirs();
      if (!dirs.ok) return dirs;
      await loadKind("coupling");
      await loadKind("trajectory");
      return ok();
    },

    handleBridgeDevices: (payload: Uint8Array): void => {
      const res = parseBridgeDevices(payload);
      if (!res.ok) {
        logMqttRx.error("Failed parsing bridge/devices:", res.error.message);
        return;
      }
      discoveredDevices = res.value;
    },

    handleDeviceMessage: (device: string, payload: Uint8Array): void => {
      const decoded = trySync(
        () => JSON.parse(new TextDecoder().decode(payload)) as unknown,
        () => undefined,
      );
      if (!decoded.ok || !isPlainObject(decoded.value)) return;

      deviceStates.set(device, { ...(deviceStates.get(device) ?? {}), ...decoded.value });
      logMqttRx.info(`<- zigbee2mqtt/${device}`, JSON.stringify(decoded.value));

      // Clear dedupe when device turns off so next turn-on re-applies current trajectory state.
      if (decoded.value.state === "OFF") {
        for (const k of Array.from(lastOnlyWhenOn.keys())) {
          if (k.endsWith(`:${device}`)) {
            lastOnlyWhenOn.delete(k);
          }
        }
      }

      const event = { ...decoded.value, type: `mqtt:${device}` };
      for (const entry of managed.values()) {
        dispatch(entry, event);
      }
    },

    tick: (): void => {
      const world = getWorld();
      const event = { type: "world:tick", minute: world.minute, sunsetMinute: world.sunsetMinute, time: world.time };
      for (const entry of managed.values()) {
        dispatch(entry, event);
      }
    },

    sendEvent: (
      kind: MachineKind,
      id: string,
      event: Readonly<Record<string, unknown>> & { readonly type: string },
    ): Result<MachineView, MachineNotFoundError> => {
      const entry = managed.get(keyOf(kind, id));
      if (entry === undefined) {
        return err({ type: "MachineNotFound", kind, id });
      }
      logEvent.info(`${kind}/${id} <-`, JSON.stringify(event));
      dispatch(entry, event);
      return ok(toView(entry));
    },

    saveMachineYaml: async (kind: MachineKind, rawId: string, yamlText: string): Promise<Result<MachineView, MachineError>> => {
      const idRes = MachineId.fromUnknown(rawId);
      if (!idRes.ok) {
        return err({ type: "InvalidMachineId", value: rawId });
      }
      // Validate completely before touching disk or the running actor.
      const compiled = compileMachine(kind, idRes.value, yamlText);
      if (!compiled.ok) return compiled;

      const dirs = await ensureDirs();
      if (!dirs.ok) return dirs;

      const dir = `${deps.dataDir}/${kindDir(kind)}`;
      const written = await tryAsync(
        async () => {
          const temp = `${dir}/.${idRes.value}.${crypto.randomUUID()}.tmp`;
          await Deno.writeTextFile(temp, yamlText);
          await Deno.rename(temp, `${dir}/${idRes.value}.yaml`);
        },
        (cause): StorageError => ({
          type: "StorageError",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      if (!written.ok) return written;

      activate(compiled.value);
      return ok(toView(compiled.value));
    },

    deleteMachine: async (kind: MachineKind, rawId: string): Promise<Result<void, MachineError>> => {
      const idRes = MachineId.fromUnknown(rawId);
      if (!idRes.ok) {
        return err({ type: "InvalidMachineId", value: rawId });
      }
      const key = keyOf(kind, idRes.value);
      managed.get(key)?.actor.stop();
      managed.delete(key);

      return tryAsync(
        async () => {
          try {
            await Deno.remove(`${deps.dataDir}/${kindDir(kind)}/${idRes.value}.yaml`);
          } catch (cause) {
            if (!(cause instanceof Deno.errors.NotFound)) throw cause;
          }
        },
        (cause): StorageError => ({
          type: "StorageError",
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    },

    getWorld,
    getDevices: (): ReadonlyArray<DiscoveredDevice> => discoveredDevices,
    getDeviceStates: (): Readonly<Record<string, Readonly<Record<string, unknown>>>> =>
      Object.fromEntries(deviceStates),

    listMachines: (kind?: MachineKind): ReadonlyArray<MachineView> =>
      Array.from(managed.values())
        .filter((e) => kind === undefined || e.kind === kind)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(toView),

    getMachine: (kind: MachineKind, id: string): MachineView | undefined => {
      const entry = managed.get(keyOf(kind, id));
      return entry !== undefined ? toView(entry) : undefined;
    },

    listSuggestions: (): ReadonlyArray<Suggestion> => buildSuggestions(discoveredDevices, new Set(managed.keys())),
    getLogs: (): ReadonlyArray<LogEntry> => deps.getLogs?.() ?? [],

    [Symbol.dispose]: (): void => {
      for (const entry of managed.values()) {
        entry.actor.stop();
      }
      managed.clear();
    },
  };
};

export type SmarthomeRuntime = ReturnType<typeof createRuntime>;

// ============================================================================
// 6. Web UI & Agent HTTP API (Hono)
// ============================================================================

const TW_CARD = "rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-4 grid gap-3 content-start";
const TW_GRID = "grid grid-cols-[repeat(auto-fit,minmax(19rem,1fr))] gap-4";
const TW_PILL = "inline-block px-2.5 py-0.5 rounded-full text-xs border border-neutral-300 dark:border-neutral-700";
const TW_PILL_ON = "inline-block px-2.5 py-0.5 rounded-full text-xs border border-amber-600 dark:border-amber-400 bg-amber-500/20 font-semibold";
const TW_BTN = "px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait no-underline";
const TW_BTN_PRIMARY = "px-2.5 py-1.5 rounded-md border border-amber-600 dark:border-amber-400 bg-amber-500/15 font-semibold text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait";
const TW_BTN_DANGER = "px-2.5 py-1.5 rounded-md border border-red-600 text-red-600 dark:text-red-400 text-sm cursor-pointer disabled:opacity-45 disabled:cursor-wait";
const TW_INPUT = "w-full font-mono text-xs p-2 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent";

type Html = ReturnType<typeof html>;

const renderControlWidget = (
  machine: MachineView,
  deviceState: Readonly<Record<string, unknown>> | undefined,
): Html => {
  const c = machine.control;
  if (c === undefined) {
    return html``;
  }
  const currentVal = deviceState?.[c.property];

  if (c.type === "toggle") {
    const isOn = currentVal === "ON";
    return html`
      <div class="flex flex-wrap items-center gap-2.5">
        <span class="${isOn ? TW_PILL_ON : TW_PILL}">${typeof currentVal === "string" ? currentVal : "unknown"}</span>
        <button type="button" class="${TW_BTN_PRIMARY}" x-bind:disabled="busy"
          x-on:click="act('/api/machines/coupling/${machine.id}/event', { method: 'POST', json: { type: '${c.event}' } })">
          ${isOn ? "Turn off" : "Turn on"}
        </button>
      </div>
    `;
  }

  if (c.type === "slider") {
    const min = c.min ?? 0;
    const max = c.max ?? 254;
    const initial = typeof currentVal === "number" ? currentVal : Math.round((min + max) / 2);
    const presets = c.presets ?? [];
    return html`
      <div class="grid gap-2" x-data="{ val: ${initial} }">
        <div class="flex flex-wrap items-center gap-2.5">
          <input type="range" class="flex-1 min-w-32 accent-amber-600" min="${min}" max="${max}" x-model.number="val"
            x-on:change="act('/api/machines/coupling/${machine.id}/event', { method: 'POST', json: { type: '${c.event}', value: val }, reload: false })">
          <span class="font-mono text-sm" x-text="val + '${c.unit ? ` ${c.unit}` : ""}'">${initial}${c.unit ? ` ${c.unit}` : ""}</span>
        </div>
        ${presets.length > 0
          ? html`<div class="flex flex-wrap gap-1.5">
            ${presets.map((p) =>
              html`<button type="button" class="${TW_BTN}"
                x-on:click="val = ${p.value}; act('/api/machines/coupling/${machine.id}/event', { method: 'POST', json: { type: '${c.event}', value: ${p.value} }, reload: false })">${p.name}</button>`,
            )}
          </div>`
          : ""}
      </div>
    `;
  }

  const values = c.values ?? [];
  return html`
    <div class="flex flex-wrap items-center gap-2.5" x-data="{ val: '${values[0] ?? ""}' }">
      <select class="px-2 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm" x-model="val">
        ${values.map((v) => html`<option value="${v}">${v}</option>`)}
      </select>
      <button type="button" class="${TW_BTN}" x-bind:disabled="busy"
        x-on:click="act('/api/machines/coupling/${machine.id}/event', { method: 'POST', json: { type: '${c.event}', value: val } })">Apply</button>
    </div>
  `;
};

const summarizeTransitions = (node: StateNodeJSON): ReadonlyArray<string> => {
  const lines: string[] = [];
  const add = (event: string, rawCfg: unknown): void => {
    for (const item of Array.isArray(rawCfg) ? rawCfg : [rawCfg]) {
      if (typeof item === "string") {
        lines.push(`${event} -> ${item}`);
      } else if (isPlainObject(item) && typeof item.target === "string") {
        lines.push(`${event} -> ${item.target}`);
      } else if (isPlainObject(item) && Array.isArray(item.actions)) {
        const names = item.actions.map((a) => (isPlainObject(a) && typeof a.type === "string" ? a.type : "action")).join(", ");
        lines.push(`${event} -> (${names})`);
      }
    }
  };
  if (isPlainObject(node.on)) {
    for (const [ev, cfg] of Object.entries(node.on)) add(ev, cfg);
  }
  if (isPlainObject(node.after)) {
    for (const [delay, cfg] of Object.entries(node.after)) add(`after ${delay}`, cfg);
  }
  if (node.always !== undefined) add("always", node.always);
  return Array.from(new Set(lines));
};

const renderStateBoxes = (parent: StateNodeJSON, activeValue: unknown): Html => {
  if (!isPlainObject(parent.states)) {
    return html``;
  }
  return html`
    <div class="flex flex-wrap gap-2 items-start">
      ${Object.entries(parent.states).map(([name, node]) => {
        const active = activeValue === name || (isPlainObject(activeValue) && name in activeValue);
        const childActive = isPlainObject(activeValue) ? activeValue[name] : undefined;
        const entryActions = (Array.isArray(node.entry) ? node.entry : node.entry ? [node.entry] : [])
          .map((a) => (isPlainObject(a) && typeof a.type === "string" ? a.type : ""))
          .filter(Boolean);
        const transitions = summarizeTransitions(node);
        const boxCls = active
          ? "rounded-lg border-2 border-amber-600 dark:border-amber-400 bg-amber-500/15 p-2.5 grid gap-1.5"
          : "rounded-lg border border-neutral-300 dark:border-neutral-700 bg-white/50 dark:bg-neutral-950/40 p-2.5 grid gap-1.5 opacity-80";
        return html`
          <div class="${boxCls}" data-state="${name}" data-active="${active ? "true" : "false"}">
            <div class="font-mono text-xs font-semibold flex items-center gap-1.5">
              ${parent.initial === name ? html`<span title="initial">●</span>` : ""}
              <span>${name}</span>
            </div>
            ${entryActions.length > 0 ? html`<div class="font-mono text-[11px] opacity-70">entry: ${entryActions.join(", ")}</div>` : ""}
            ${transitions.length > 0
              ? html`<div class="flex flex-wrap gap-1">
                ${transitions.map((t) => html`<span class="font-mono text-[11px] px-1.5 py-0.5 rounded bg-neutral-200/70 dark:bg-neutral-800">${t}</span>`)}
              </div>`
              : ""}
            ${renderStateBoxes(node, childActive)}
          </div>
        `;
      })}
    </div>
  `;
};

const renderMachineInspector = (machine: MachineView, inlineBoxes: boolean): Html => html`
  ${inlineBoxes ? renderStateBoxes(machine.definition, machine.stateValue) : ""}
  <details class="grid gap-2">
    <summary class="cursor-pointer text-sm opacity-75">Statechart, YAML &amp; Stately Sketch</summary>
    ${!inlineBoxes ? html`<div class="mt-2">${renderStateBoxes(machine.definition, machine.stateValue)}</div>` : ""}
    <div class="flex flex-wrap items-center gap-2 mt-2">
      <button type="button" class="${TW_BTN}" x-on:click="copy($refs['yaml_${machine.id}'].value)">Copy YAML</button>
      <button type="button" class="${TW_BTN}" x-on:click="copy($refs['json_${machine.id}'].value)">Copy JSON</button>
      <a class="${TW_BTN}" href="https://sketch.stately.ai/" target="_blank" rel="noreferrer">Open Stately Sketch</a>
      <a class="${TW_BTN}" href="/api/machines/${machine.kind}/${machine.id}.yaml" target="_blank">Raw YAML</a>
    </div>
    <textarea x-ref="json_${machine.id}" hidden>${JSON.stringify(machine.definition, null, 2)}</textarea>
    <form class="grid gap-2 mt-2" x-data="{ error: '' }"
      x-on:submit.prevent="act('/api/machines/${machine.kind}/${machine.id}', { method: 'PUT', text: $refs['yaml_${machine.id}'].value, onError: (e) => error = e })">
      <textarea x-ref="yaml_${machine.id}" name="yaml" rows="12" spellcheck="false" class="${TW_INPUT}">${machine.yaml}</textarea>
      <p class="text-sm text-red-600 dark:text-red-400 m-0" x-show="error" x-text="error"></p>
      <div class="flex flex-wrap items-center gap-2">
        <button type="submit" class="${TW_BTN_PRIMARY}" x-bind:disabled="busy">Validate &amp; Save YAML</button>
        <button type="button" class="${TW_BTN_DANGER}" x-bind:disabled="busy"
          x-on:click="act('/api/machines/${machine.kind}/${machine.id}', { method: 'DELETE' })">Remove</button>
      </div>
    </form>
  </details>
`;

const renderBody = (
  runtime: SmarthomeRuntime,
  meta: { readonly hash: string; readonly deno: string; readonly brokerConnected: boolean },
): Html => {
  const world = runtime.getWorld();
  const devices = runtime.getDevices();
  const deviceStates = runtime.getDeviceStates();
  const couplings = runtime.listMachines("coupling");
  const trajectories = runtime.listMachines("trajectory");
  const suggestions = runtime.listSuggestions();

  return html`
<main class="max-w-5xl mx-auto p-6 grid gap-8" x-data="smarthomeApp()">
  <header class="flex flex-wrap justify-between items-baseline gap-3 pb-3 border-b border-neutral-300 dark:border-neutral-800">
    <h1 class="text-2xl font-semibold tracking-tight">smarthome</h1>
    <div class="font-mono text-sm opacity-65">
      ${world.timeZone} ${world.time} · sunset ${world.sunset} · broker ${meta.brokerConnected ? "connected" : "offline"}
    </div>
  </header>

  <section class="grid gap-3">
    <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Couplings</h2>
    ${couplings.length === 0
      ? html`<p class="text-sm opacity-65">No active couplings yet. Pick a suggested device control below or create a YAML coupling.</p>`
      : html`<div class="${TW_GRID}">
        ${couplings.map((m) => html`
          <article class="${TW_CARD}">
            <div class="flex justify-between items-center gap-2">
              <span class="font-semibold">${m.control?.label ?? m.id}</span>
              <span class="${TW_PILL}">${m.stateLabel}</span>
            </div>
            ${m.description ? html`<p class="text-sm opacity-65">${m.description}</p>` : ""}
            ${renderControlWidget(m, m.control ? deviceStates[m.control.device] : undefined)}
            ${renderMachineInspector(m, false)}
          </article>
        `)}
      </div>`}
  </section>

  <section class="grid gap-3">
    <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Trajectories</h2>
    ${trajectories.length === 0
      ? html`<p class="text-sm opacity-65">No active trajectories yet. Create a YAML trajectory below or via <code class="font-mono">PUT /api/machines/trajectory/:id</code>.</p>`
      : html`<div class="${TW_GRID}">
        ${trajectories.map((m) => html`
          <article class="${TW_CARD}">
            <div class="flex justify-between items-center gap-2">
              <span class="font-semibold">${m.id}</span>
              <div class="flex flex-wrap items-center gap-2">
                <span class="${m.enabled === true ? TW_PILL_ON : TW_PILL}">${m.stateLabel}</span>
                ${m.enabled !== undefined
                  ? html`<button type="button" class="${TW_BTN_PRIMARY}" x-bind:disabled="busy"
                      x-on:click="act('/api/machines/trajectory/${m.id}/event', { method: 'POST', json: { type: '${m.enabled ? "ui:disable" : "ui:enable"}' } })">
                      ${m.enabled ? "Turn trajectory off" : "Turn trajectory on"}
                    </button>`
                  : ""}
              </div>
            </div>
            ${m.description ? html`<p class="text-sm opacity-65">${m.description}</p>` : ""}
            ${renderMachineInspector(m, true)}
          </article>
        `)}
      </div>`}
  </section>

  <section class="grid gap-3">
    <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Suggested couplings</h2>
    ${suggestions.length === 0
      ? html`<p class="text-sm opacity-65">All suggested device controls are already active.</p>`
      : html`<div class="${TW_GRID}">
        ${suggestions.map((s) => html`
          <article class="${TW_CARD}">
            <div class="flex justify-between items-center gap-2">
              <span class="font-semibold">${s.label}</span>
              <span class="${TW_PILL}">${s.controlType}</span>
            </div>
            <p class="text-sm opacity-65">${s.description}</p>
            <textarea x-ref="sug_${s.id}" hidden>${s.yaml}</textarea>
            <div class="flex flex-wrap items-center gap-2">
              <button type="button" class="${TW_BTN_PRIMARY}" x-bind:disabled="busy"
                x-on:click="act('/api/machines/coupling/${s.id}', { method: 'PUT', text: $refs['sug_${s.id}'].value })">Add coupling</button>
            </div>
            <details class="grid gap-2">
              <summary class="cursor-pointer text-sm opacity-75">Preview YAML</summary>
              <textarea rows="8" readonly class="${TW_INPUT} mt-2">${s.yaml}</textarea>
            </details>
          </article>
        `)}
      </div>`}
  </section>

  <section class="grid gap-3">
    <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Connected devices</h2>
    ${devices.length === 0
      ? html`<p class="text-sm opacity-65">Waiting for devices from <code class="font-mono">zigbee2mqtt/bridge/devices</code>.</p>`
      : html`<div class="${TW_GRID}">
        ${devices.map((d) => {
          const live = deviceStates[d.friendlyName];
          const liveEntries = live ? Object.entries(live).filter(([, v]) => typeof v !== "object") : [];
          return html`
            <article class="${TW_CARD}">
              <div class="flex justify-between items-center gap-2">
                <span class="font-semibold">${d.friendlyName}</span>
                ${d.vendor || d.model ? html`<span class="${TW_PILL}">${[d.vendor, d.model].filter(Boolean).join(" · ")}</span>` : ""}
              </div>
              ${d.description && d.description !== d.friendlyName ? html`<p class="text-sm opacity-65">${d.description}</p>` : ""}
              <div class="flex flex-wrap items-center gap-1.5">
                ${d.controls.map((c) => html`<span class="${TW_PILL}">${c.property} (${c.type})</span>`)}
                ${d.inputs.map((inp) => html`<span class="${TW_PILL}">in: ${inp}</span>`)}
              </div>
              ${liveEntries.length > 0
                ? html`<p class="font-mono text-xs opacity-65">${liveEntries.map(([k, v]) => `${k}=${String(v)}`).join(" · ")}</p>`
                : html`<p class="text-sm opacity-65">No live state reported yet.</p>`}
            </article>
          `;
        })}
      </div>`}
  </section>

  <section>
    <details class="grid gap-2">
      <summary class="cursor-pointer text-sm opacity-75">Create custom YAML coupling or trajectory</summary>
      <form class="grid gap-2 mt-2" x-data="{ kind: 'coupling', id: '', yaml: '', error: '' }"
        x-on:submit.prevent="act('/api/machines/' + kind + '/' + id, { method: 'PUT', text: yaml, onError: (e) => error = e })">
        <div class="flex flex-wrap items-center gap-2">
          <select class="px-2 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm" x-model="kind">
            <option value="coupling">coupling</option>
            <option value="trajectory">trajectory</option>
          </select>
          <input type="text" class="flex-1 min-w-48 px-2.5 py-1.5 rounded-md border border-neutral-300 dark:border-neutral-700 bg-transparent text-sm" x-model="id" placeholder="id (e.g. studio_evening)" required>
        </div>
        <textarea x-model="yaml" rows="10" class="${TW_INPUT}" placeholder="XState v6 MachineJSON in YAML..." required></textarea>
        <p class="text-sm text-red-600 dark:text-red-400" x-show="error" x-text="error"></p>
        <div><button type="submit" class="${TW_BTN_PRIMARY}" x-bind:disabled="busy">Validate &amp; Create</button></div>
      </form>
    </details>
  </section>

  <section class="grid gap-3">
    <div class="flex justify-between items-center gap-2">
      <h2 class="text-sm font-semibold uppercase tracking-wider opacity-70">Logs</h2>
      <div class="flex items-center gap-2">
        <button type="button" class="${TW_BTN}" x-on:click="refreshLogs()">Refresh logs</button>
        <a class="${TW_BTN}" href="/api/logs" target="_blank">/api/logs</a>
      </div>
    </div>
    <pre x-ref="logs" class="rounded-xl border border-neutral-300 dark:border-neutral-800 bg-neutral-50 dark:bg-neutral-900 p-3 font-mono text-xs overflow-x-auto max-h-72 overflow-y-auto whitespace-pre-wrap">${runtime.getLogs().map((l) => `${l.ts} [${l.tag}] ${l.msg}`).join("\n") || "No events logged yet."}</pre>
  </section>

  <footer class="pt-3 border-t border-neutral-300 dark:border-neutral-800 text-xs opacity-65 flex flex-wrap justify-between gap-3">
    <span class="font-mono">${meta.hash.slice(0, 16)} · deno ${meta.deno}</span>
    <span class="flex gap-3"><a class="underline" href="/api/machines">/api/machines</a><a class="underline" href="/api/logs">/api/logs</a><a class="underline" href="/version">/version</a></span>
  </footer>
</main>
<script>
function smarthomeApp() {
  return {
    busy: false,
    async act(url, { method = 'POST', json, text, reload = true, onError } = {}) {
      this.busy = true;
      if (onError) onError('');
      try {
        const headers = json !== undefined
          ? { 'content-type': 'application/json' }
          : text !== undefined ? { 'content-type': 'text/yaml' } : undefined;
        const body = json !== undefined ? JSON.stringify(json) : text;
        const res = await fetch(url, { method, headers, body });
        if (!res.ok) {
          const data = await res.json().catch(() => ({ error: res.statusText }));
          if (onError) onError(data.error || 'Request failed');
          return;
        }
        if (reload) window.location.reload();
        else await this.refreshLogs();
      } finally {
        this.busy = false;
      }
    },
    async refreshLogs() {
      const res = await fetch('/api/logs');
      if (!res.ok) return;
      const entries = await res.json();
      this.$refs.logs.textContent = entries.map((l) => l.ts + ' [' + l.tag + '] ' + l.msg).join('\\n') || 'No events logged yet.';
    },
    async copy(text) {
      try { await navigator.clipboard.writeText(text); } catch {}
    },
  };
}
</script>`;
};

// Hono renderer middleware owns the HTML document shell and vendored browser scripts.
const pageLayout: MiddlewareHandler = async (c, next): Promise<void> => {
  c.setRenderer((content) =>
    c.html(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>smarthome</title>
<script src="/tailwind.js"></script>
<script src="/alpine.js" defer></script>
</head>
<body class="bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 antialiased">
${raw(typeof content === "string" ? content : String(content))}
</body>
</html>`),
  );
  await next();
};

const VENDOR_SCRIPTS: Readonly<Record<string, string>> = {
  "/tailwind.js": tailwindScript,
  "/alpine.js": alpineScript,
};

let cachedHash: string | undefined;

const sourceHash = async (): Promise<string> => {
  if (cachedHash !== undefined) return cachedHash;
  const res = await tryAsync(
    async () => {
      const digest = await crypto.subtle.digest("SHA-256", await Deno.readFile(new URL(import.meta.url)));
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
    },
    () => "unhashed",
  );
  cachedHash = res.ok ? res.value : res.error;
  return cachedHash;
};

const createApi = (runtime: SmarthomeRuntime, isBrokerConnected: () => boolean) =>
  new Hono()
    .get("/logs", (c) => c.json(runtime.getLogs()))
    .get("/machines", (c) =>
      c.json({
        world: runtime.getWorld(),
        brokerConnected: isBrokerConnected(),
        devices: runtime.getDevices(),
        deviceStates: runtime.getDeviceStates(),
        couplings: runtime.listMachines("coupling"),
        trajectories: runtime.listMachines("trajectory"),
        suggestions: runtime.listSuggestions(),
      }),
    )
    .get("/machines/:kind/:file", (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const file = c.req.param("file");
      if (file.endsWith(".yaml")) {
        const m = runtime.getMachine(kind.value, file.slice(0, -5));
        return m ? c.body(m.yaml, 200, { "content-type": "text/yaml; charset=utf-8" }) : c.json({ error: "Not found" }, 404);
      }
      if (file.endsWith(".json")) {
        const m = runtime.getMachine(kind.value, file.slice(0, -5));
        return m ? c.json(m.definition) : c.json({ error: "Not found" }, 404);
      }
      const m = runtime.getMachine(kind.value, file);
      return m ? c.json(m) : c.json({ error: "Not found" }, 404);
    })
    .post("/machines/:kind/:id/event", async (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const parsed = await tryAsync(() => c.req.json() as Promise<unknown>, () => undefined);
      if (!parsed.ok || !isPlainObject(parsed.value) || typeof parsed.value.type !== "string" || parsed.value.type.length === 0) {
        return c.json({ error: "Missing event type" }, 400);
      }
      const res = runtime.sendEvent(
        kind.value,
        c.req.param("id"),
        parsed.value as Record<string, unknown> & { readonly type: string },
      );
      return res.ok ? c.json(res.value) : c.json({ error: formatMachineError(res.error) }, 404);
    })
    .put("/machines/:kind/:id", async (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const res = await runtime.saveMachineYaml(kind.value, c.req.param("id"), await c.req.text());
      return res.ok ? c.json(res.value) : c.json({ error: formatMachineError(res.error) }, 400);
    })
    .delete("/machines/:kind/:id", async (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const res = await runtime.deleteMachine(kind.value, c.req.param("id"));
      return res.ok ? c.json({ deleted: `${kind.value}/${c.req.param("id")}` }) : c.json({ error: formatMachineError(res.error) }, 400);
    });

export type ApiType = ReturnType<typeof createApi>;

export const createApp = (
  runtime: SmarthomeRuntime,
  opts: { readonly isBrokerConnected: () => boolean },
): Hono => {
  const app = new Hono();

  app.use("/", pageLayout);

  app.get("/", async (c) =>
    c.render(
      await renderBody(runtime, {
        hash: await sourceHash(),
        deno: Deno.version.deno,
        brokerConnected: opts.isBrokerConnected(),
      }),
    ),
  );

  app.route("/api", createApi(runtime, opts.isBrokerConnected));

  for (const [path, body] of Object.entries(VENDOR_SCRIPTS)) {
    app.get(path, (c) =>
      c.body(body, 200, {
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "public, max-age=86400",
      }),
    );
  }

  app.get("/version", async (c) =>
    c.json({ hash: await sourceHash(), deno: Deno.version.deno, dataDir: DATA_DIR, world: runtime.getWorld() }),
  );

  return app;
};

// ============================================================================
// 7. MQTT Transport & Server Entrypoint
// ============================================================================

if (import.meta.main) {
  const time = Evolu.createTime();
  const { console: rootConsole, getLogs } = createBufferedConsole({ time });
  const logConn = rootConsole.child("mqtt:conn");
  let brokerConnected = false;

  const client: MqttClient = connect(BROKER_URL, {
    connectTimeout: TIMEOUT_MS,
    reconnectPeriod: TIMEOUT_MS,
  });

  const runtime = createRuntime({
    time,
    console: rootConsole,
    getLogs,
    dataDir: DATA_DIR,
    timeZone: TIME_ZONE,
    latitude: LATITUDE,
    longitude: LONGITUDE,
    publish: async (device, payload): Promise<void> => {
      await client.publishAsync(`zigbee2mqtt/${device}/set`, JSON.stringify(payload));
    },
  });

  const loaded = await runtime.loadFromDisk();
  if (!loaded.ok) {
    rootConsole.error("Failed loading machines from disk:", loaded.error.message);
  }

  client.on("error", (cause) => {
    logConn.error("broker error:", cause.message);
  });
  client.on("close", () => {
    brokerConnected = false;
    logConn.warn("disconnected");
  });
  client.on("connect", () => {
    brokerConnected = true;
    logConn.info(`connected to ${BROKER_URL}`);
    const onSub = (topic: string) => (cause: Error | null): void => {
      if (cause) logConn.error(`subscribe ${topic} failed:`, cause.message);
    };
    client.subscribe("zigbee2mqtt/bridge/devices", onSub("zigbee2mqtt/bridge/devices"));
    client.subscribe("zigbee2mqtt/+", onSub("zigbee2mqtt/+"));
  });

  client.on("message", (topic: string, message: Uint8Array) => {
    if (topic === "zigbee2mqtt/bridge/devices") {
      runtime.handleBridgeDevices(message);
      return;
    }
    if (topic.startsWith("zigbee2mqtt/")) {
      const device = topic.slice("zigbee2mqtt/".length);
      if (device !== "bridge" && !device.includes("/")) {
        runtime.handleDeviceMessage(device, message);
      }
    }
  });

  setInterval(() => runtime.tick(), TICK_INTERVAL_MS);

  const app = createApp(runtime, { isBrokerConnected: () => brokerConnected });
  Deno.serve({ hostname: "127.0.0.1", port: PORT }, app.fetch);
}
