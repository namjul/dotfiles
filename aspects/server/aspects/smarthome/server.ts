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
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { streamSSE } from "hono/streaming";
import { connect, type MqttClient } from "mqtt";
import * as SunCalc from "suncalc";
import {
  type AnyActor,
  createActor,
  machineFromJSON,
  type MachineJSON,
  machineToJSON,
} from "xstate";

const BROKER_URL = Deno.env.get("MQTT_URL") ?? "mqtt://127.0.0.1:1883";
const PORT = Number(Deno.env.get("PORT") ?? "8093");
const DATA_DIR = Deno.env.get("DATA_DIR") ?? `${Deno.cwd()}/.state`;
const TIME_ZONE = Deno.env.get("SMARTHOME_TZ") ?? "Europe/Vienna";
const LATITUDE = Number(Deno.env.get("SMARTHOME_LAT") ?? "48.2082");
const LONGITUDE = Number(Deno.env.get("SMARTHOME_LON") ?? "16.3738");
const ZIGBEE_URL = Deno.env.get("ZIGBEE_URL") ?? "";
const TIMEOUT_MS = 3000;
const TICK_INTERVAL_MS = 5 * 60 * 1000;
const MAX_LOG_ENTRIES = 100;
const SSE_MAX_LOGS = 40;
const COUPLING_CONFIRM_DELAY = "3s";
const COUPLING_REVERT_DELAY = "3s";
const SSE_KEEPALIVE_MS = 25_000;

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
  readonly stateful?: boolean | undefined;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly unit?: string | undefined;
  readonly values?: ReadonlyArray<string> | undefined;
  readonly presets?: ReadonlyArray<ControlPreset> | undefined;
}

export interface DeviceInputSpec {
  readonly property: string;
  readonly values?: ReadonlyArray<string> | undefined;
}

export interface DiscoveredDevice {
  readonly friendlyName: string;
  readonly ieeeAddress?: string | undefined;
  readonly description: string;
  readonly vendor: string;
  readonly model: string;
  readonly softwareBuildId?: string | undefined;
  readonly controls: ReadonlyArray<ControlSpec>;
  readonly inputs: ReadonlyArray<DeviceInputSpec>;
}

export interface Suggestion {
  readonly id: string;
  readonly label: string;
  readonly description: string;
  readonly device: string;
  readonly controlType: ControlType;
  readonly yaml: string;
}

export type ControlSyncState = "synced" | "pending" | "reverted";

export interface ControlSyncError {
  readonly code: string;
  readonly summary: string;
  readonly hint: string;
  readonly attempted: unknown;
  readonly confirmed: unknown;
  readonly facts: ReadonlyArray<string>;
  readonly raw: string;
}

export interface ControlSyncView {
  readonly state: ControlSyncState;
  readonly pending: unknown;
  readonly error: ControlSyncError | undefined;
}

export type ContextScalarType = "integer" | "number" | "boolean" | "string";

export interface ContextFieldSchema {
  readonly key: string;
  readonly type: ContextScalarType;
  readonly label: string;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  readonly enumValues?: ReadonlyArray<string> | undefined;
}

export interface MachineView {
  readonly id: MachineId;
  readonly kind: MachineKind;
  readonly description: string;
  readonly stateValue: unknown;
  readonly stateLabel: string;
  readonly context: Readonly<Record<string, unknown>> | undefined;
  readonly sync: ControlSyncView | undefined;
  readonly enabled: boolean | undefined;
  readonly control: ControlSpec | undefined;
  readonly definition: MachineJSON;
  readonly yaml: string;
}

export type BrokerState = "loading" | "connecting" | "subscribing" | "connected" | "disconnected";

export interface DeviceStateSummary {
  readonly otaLabel: string;
  readonly scalarLine: string;
}

export interface LiveStateSnapshot {
  readonly bootId?: string;
  readonly seq: number;
  readonly brokerState: BrokerState;
  readonly brokerConnected: boolean;
  readonly world: WorldClock;
  readonly devices: ReadonlyArray<DiscoveredDevice>;
  readonly deviceStates: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly deviceSummaries: Readonly<Record<string, DeviceStateSummary>>;
  readonly couplings: ReadonlyArray<MachineView>;
  readonly trajectories: ReadonlyArray<MachineView>;
  readonly suggestions: ReadonlyArray<Suggestion>;
  readonly logs: ReadonlyArray<LogEntry>;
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

export interface InvalidEventError extends Typed<"InvalidEvent"> {
  readonly message: string;
}

export interface StorageError extends Typed<"StorageError"> {
  readonly message: string;
}

export type MachineError =
  | InvalidMachineIdError
  | InvalidMachineYamlError
  | MachineNotFoundError
  | InvalidEventError
  | StorageError;

export interface BrokerConnection {
  readonly subscribe: (topic: string) => Promise<void>;
  readonly publish: (topic: string, payload: string) => Promise<void>;
}

export interface BrokerTransportHandlers {
  readonly onConnect: () => void;
  readonly onClose: () => void;
  readonly onError: (message: string) => void;
  readonly onMessage: (topic: string, message: Uint8Array, retained?: boolean) => void;
}

export interface BrokerTransport {
  readonly connect: (handlers: BrokerTransportHandlers) => BrokerConnection;
}

export interface EngineDeps extends TimeDep, ConsoleDep {
  readonly transport: BrokerTransport;
  readonly dataDir: string;
  readonly getLogs?: (() => ReadonlyArray<LogEntry>) | undefined;
  readonly timeZone?: string | undefined;
  readonly latitude?: number | undefined;
  readonly longitude?: number | undefined;
  readonly confirmDelay?: string | undefined;
  readonly revertDelay?: string | undefined;
}

interface ManagedMachine {
  readonly id: MachineId;
  readonly kind: MachineKind;
  readonly yaml: string;
  readonly definition: MachineJSON;
  readonly control: ControlSpec | undefined;
  readonly actor: AnyActor;
  unsubscribe?: (() => void) | undefined;
}

const formatMachineError = (error: MachineError): string => {
  switch (error.type) {
    case "InvalidMachineId":
      return `Invalid machine id "${String(error.value)}"`;
    case "InvalidMachineYaml":
      return error.message;
    case "MachineNotFound":
      return `Machine "${error.kind}/${error.id}" not found`;
    case "InvalidEvent":
      return error.message;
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

const computeWorldClock = (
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

const interpolateRange = (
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

const evaluateCel = (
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
// 4. Zigbee2MQTT Protocol Module (Wire Codecs, Discovery & Device Summaries)
// ============================================================================

const Z2M_TOPICS: ReadonlyArray<string> = [
  "zigbee2mqtt/bridge/devices",
  "zigbee2mqtt/bridge/logging",
  "zigbee2mqtt/+",
];

const PUBLISH_ERROR_RE = /Publish 'set' .*? to '([^']+)' failed/i;
const ZCL_STATUS_RE = /Status '([A-Z0-9_]+)'/i;
const UNREACHABLE_RE = /\b(TIMEOUT|NO_NETWORK_ROUTE|MAC_NO_ACK|Data request failed|SRSP)\b/i;

type Z2mInboundEvent =
  | { readonly type: "devices"; readonly devices: ReadonlyArray<DiscoveredDevice> }
  | { readonly type: "bridge_error"; readonly device: string; readonly raw: string }
  | { readonly type: "device_state"; readonly device: string; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly type: "parse_error"; readonly topic: string; readonly message: string };

interface Z2mErrorClassification {
  readonly code: string;
  readonly kind: "unsupported" | "read_only" | "invalid_value" | "unreachable" | "mqtt" | "timeout" | "other";
}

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
  outInputs: DeviceInputSpec[],
): void => {
  for (const entry of exposes) {
    if (!isPlainObject(entry) || entry.category === "config") {
      continue;
    }
    // Zigbee2MQTT 2.x tags button/remote `action` exposes as diagnostic.
    if (entry.category === "diagnostic" && entry.property !== "action") {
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
        const values = Array.isArray(entry.values)
          ? entry.values.filter((v): v is string => typeof v === "string")
          : [];
        outInputs.push({
          property: entry.property,
          ...(values.length > 0 ? { values } : {}),
        });
      }
      continue;
    }

    const stateful = (access & 1) !== 0;
    const rawLabel = typeof entry.label === "string" ? entry.label : entry.property;
    const label = `${formatDeviceLabel(device)} ${rawLabel.toLowerCase()}`;

    if (entry.type === "binary") {
      outControls.push({ type: "toggle", device, property: entry.property, event: "ui:press", label, stateful });
    } else if (entry.type === "numeric") {
      const presets = extractPresets(entry.presets);
      outControls.push({
        type: "slider",
        device,
        property: entry.property,
        event: "ui:set",
        label,
        stateful,
        ...(typeof entry.value_min === "number" ? { min: entry.value_min } : {}),
        ...(typeof entry.value_max === "number" ? { max: entry.value_max } : {}),
        ...(typeof entry.unit === "string" ? { unit: entry.unit } : {}),
        ...(presets !== undefined ? { presets } : {}),
      });
    } else if (entry.type === "enum" && Array.isArray(entry.values)) {
      const values = entry.values.filter((v): v is string => typeof v === "string");
      if (values.length > 0) {
        outControls.push({ type: "select", device, property: entry.property, event: "ui:set", label, stateful, values });
      }
    }
  }
};

const parseBridgeDevicesPayload = (payload: Uint8Array): Result<ReadonlyArray<DiscoveredDevice>, InvalidMachineYamlError> => {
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
    const inputs: DeviceInputSpec[] = [];
    collectExposes(entry.friendly_name, exposes, controls, inputs);

    devices.push({
      friendlyName: entry.friendly_name,
      ...(typeof entry.ieee_address === "string" && entry.ieee_address.length > 0
        ? { ieeeAddress: entry.ieee_address }
        : {}),
      description: typeof definition?.description === "string" ? definition.description : entry.friendly_name,
      vendor: typeof definition?.vendor === "string" ? definition.vendor : "",
      model: typeof definition?.model === "string" ? definition.model : "",
      ...(typeof entry.software_build_id === "string" && entry.software_build_id.length > 0
        ? { softwareBuildId: entry.software_build_id }
        : {}),
      controls,
      inputs,
    });
  }
  return ok(devices);
};

const parseBridgeLogPayload = (
  payload: Uint8Array,
  knownDevices: ReadonlyArray<string>,
): { readonly device: string; readonly raw: string } | undefined => {
  const decoded = trySync(
    () => JSON.parse(new TextDecoder().decode(payload)) as unknown,
    () => undefined,
  );
  if (!decoded.ok || !isPlainObject(decoded.value)) return undefined;
  if (decoded.value.level !== "error" || typeof decoded.value.message !== "string") return undefined;

  const raw = decoded.value.message;
  const match = PUBLISH_ERROR_RE.exec(raw);
  if (match?.[1]) {
    return { device: match[1], raw };
  }
  for (const device of knownDevices) {
    if (raw.includes(`'${device}'`) || raw.includes(`"${device}"`)) {
      return { device, raw };
    }
  }
  return undefined;
};

const decodeZ2mMessage = (
  topic: string,
  payload: Uint8Array,
  knownDevices: ReadonlyArray<string>,
): Z2mInboundEvent | undefined => {
  if (topic === "zigbee2mqtt/bridge/devices") {
    const res = parseBridgeDevicesPayload(payload);
    return res.ok
      ? { type: "devices", devices: res.value }
      : { type: "parse_error", topic, message: res.error.message };
  }
  if (topic === "zigbee2mqtt/bridge/logging") {
    const parsed = parseBridgeLogPayload(payload, knownDevices);
    return parsed !== undefined ? { type: "bridge_error", device: parsed.device, raw: parsed.raw } : undefined;
  }
  if (topic.startsWith("zigbee2mqtt/")) {
    const device = topic.slice("zigbee2mqtt/".length);
    if (device === "bridge" || device.includes("/")) return undefined;
    const decoded = trySync(
      () => JSON.parse(new TextDecoder().decode(payload)) as unknown,
      () => undefined,
    );
    if (!decoded.ok || !isPlainObject(decoded.value)) return undefined;
    return { type: "device_state", device, patch: decoded.value };
  }
  return undefined;
};

const stripRetainedEphemeralFields = (
  patch: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> => {
  const entries = Object.entries(patch).filter(([key]) => key !== "action" && !key.startsWith("action_"));
  return Object.fromEntries(entries);
};

const encodeZ2mCommand = (
  device: string,
  payload: Readonly<Record<string, unknown>>,
): { readonly topic: string; readonly body: string } => ({
  topic: `zigbee2mqtt/${device}/set`,
  body: JSON.stringify(payload),
});

const summarizeDeviceState = (state: Readonly<Record<string, unknown>> | undefined): DeviceStateSummary => {
  if (state === undefined) {
    return { otaLabel: "", scalarLine: "No live state reported yet." };
  }
  const update = state.update;
  let otaLabel = "";
  if (isPlainObject(update) && typeof update.state === "string") {
    if (update.state === "available") {
      otaLabel = typeof update.installed_version === "number" && typeof update.latest_version === "number"
        ? `OTA available (${update.installed_version} -> ${update.latest_version})`
        : "OTA available";
    } else if (update.state === "updating") {
      otaLabel = "OTA updating";
    }
  }
  const scalarEntries = Object.entries(state).filter(([, v]) => typeof v !== "object");
  const scalarLine = scalarEntries.length > 0
    ? scalarEntries.map(([k, v]) => `${k}=${String(v)}`).join(" · ")
    : "No live state reported yet.";
  return { otaLabel, scalarLine };
};

const classifyZ2mError = (rawError: string): Z2mErrorClassification => {
  const zclStatus = ZCL_STATUS_RE.exec(rawError)?.[1]?.toUpperCase();
  const unreachable = UNREACHABLE_RE.exec(rawError)?.[1];
  if (zclStatus === "UNSUPPORTED_ATTRIBUTE" || zclStatus === "UNSUPPORTED_CLUSTER") {
    return { code: zclStatus, kind: "unsupported" };
  }
  if (zclStatus === "READ_ONLY") {
    return { code: zclStatus, kind: "read_only" };
  }
  if (zclStatus === "INVALID_VALUE" || zclStatus === "INVALID_DATA_TYPE") {
    return { code: zclStatus, kind: "invalid_value" };
  }
  if (unreachable !== undefined || zclStatus === "TIMEOUT") {
    return {
      code: (zclStatus ?? unreachable ?? "UNREACHABLE").toUpperCase().replace(/\s+/g, "_"),
      kind: "unreachable",
    };
  }
  if (rawError.startsWith("MQTT publish failed:")) {
    return { code: "MQTT_ERROR", kind: "mqtt" };
  }
  if (rawError === "No confirmation from device") {
    return { code: "NO_CONFIRMATION", kind: "timeout" };
  }
  return { code: "DEVICE_ERROR", kind: "other" };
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
const buildSuggestions = (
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
// 5. Control Reconciliation Module (UI Intent <-> Confirmed Device Truth)
// ============================================================================

const formatDiagnosticValue = (value: unknown): string =>
  value === undefined || value === null ? "unset" : String(value);

const buildControlFailure = (params: {
  readonly property: string;
  readonly attempted: unknown;
  readonly deviceState: Readonly<Record<string, unknown>> | undefined;
  readonly rawError: string;
}): ControlSyncError => {
  const { property, attempted, deviceState, rawError } = params;
  const confirmed = deviceState?.[property];
  const cls = classifyZ2mError(rawError);

  let summary = "Device rejected command";
  let hint = "Inspect the raw Zigbee2MQTT error below.";

  switch (cls.kind) {
    case "unsupported":
      summary = `Unsupported by device firmware (${cls.code})`;
      hint = "Device firmware rejected this attribute. Check firmware OTA in Zigbee2MQTT or remove this coupling.";
      break;
    case "read_only":
      summary = "Read-only attribute (READ_ONLY)";
      hint = "The device does not allow writing this property.";
      break;
    case "invalid_value":
      summary = `Rejected value (${cls.code})`;
      hint = "Value is outside the range or type accepted by the device.";
      break;
    case "unreachable":
      summary = `Device unreachable (${cls.code})`;
      hint = "Check wall power, Zigbee link quality/range, or whether a battery device is asleep.";
      break;
    case "mqtt":
      summary = "Broker publish failed";
      hint = "Check Mosquitto broker connectivity.";
      break;
    case "timeout":
      summary = "No confirmation from device";
      if (deviceState?.state === "OFF" && property !== "state") {
        hint = "Device stayed silent while OFF. Many Zigbee lights ignore this property when turned off, or clamp/drop the write.";
      } else if (confirmed !== undefined && confirmed !== attempted) {
        hint = "Device did not confirm the requested value; it may have clamped or ignored the write.";
      } else {
        hint = "No matching state arrived within 3s. The device may be unreachable, sleeping, or ignoring writes.";
      }
      break;
    case "other":
      break;
  }

  const facts: string[] = [
    `tried ${property}=${formatDiagnosticValue(attempted)}`,
    `confirmed: ${formatDiagnosticValue(confirmed)}`,
  ];
  if (typeof deviceState?.state === "string" && property !== "state") {
    facts.push(`state=${deviceState.state}`);
  }
  if (typeof deviceState?.linkquality === "number") {
    facts.push(`linkquality=${deviceState.linkquality}`);
  }
  const summaryInfo = summarizeDeviceState(deviceState);
  if (summaryInfo.otaLabel.length > 0) {
    facts.push(summaryInfo.otaLabel);
  }

  return {
    code: cls.code,
    summary,
    hint,
    attempted,
    confirmed,
    facts,
    raw: rawError,
  };
};

const createControlSyncMachineJson = (
  device: string,
  property: string,
  confirmDelay: string,
  revertDelay: string,
): MachineJSON => {
  const quotedProp = JSON.stringify(property);
  const startPending = (reenter: boolean) => ({
    target: "pending",
    ...(reenter ? { reenter: true } : {}),
    context: { pending: { "@expr": "event.value" }, attempted: { "@expr": "event.value" }, error: null },
  });
  const clearContext = { pending: null, attempted: null, error: null };

  return {
    id: sanitizeId(`sync_${device}_${property}`),
    "@exprLang": "cel",
    context: clearContext,
    initial: "synced",
    states: {
      synced: {
        on: {
          "sync:publish": startPending(false),
          "sync:dismiss": { context: clearContext },
          [`mqtt:${device}`]: {
            guard: {
              "@expr": `context.error != null && ${quotedProp} in event && (context.attempted == "TOGGLE" || event[${quotedProp}] == context.attempted)`,
            },
            context: clearContext,
          },
        },
      },
      pending: {
        on: {
          "sync:publish": startPending(true),
          [`mqtt:${device}`]: {
            guard: {
              "@expr": `${quotedProp} in event && (context.pending == "TOGGLE" || event[${quotedProp}] == context.pending)`,
            },
            target: "synced",
            context: clearContext,
          },
          "mqtt:bridge:error": {
            matches: { device },
            target: "reverted",
            context: {
              pending: null,
              attempted: { "@expr": "context.pending" },
              error: { "@expr": "event.message" },
            },
          },
        },
        after: {
          [confirmDelay]: {
            target: "reverted",
            context: {
              pending: null,
              attempted: { "@expr": "context.pending" },
              error: "No confirmation from device",
            },
          },
        },
      },
      reverted: {
        on: {
          "sync:publish": startPending(false),
          "sync:dismiss": {
            target: "synced",
            context: clearContext,
          },
          [`mqtt:${device}`]: {
            guard: {
              "@expr": `${quotedProp} in event && (context.attempted == "TOGGLE" || event[${quotedProp}] == context.attempted)`,
            },
            target: "synced",
            context: clearContext,
          },
        },
        // Relax badge back to synced while preserving error/attempted until dismissed or retried.
        after: {
          [revertDelay]: {
            target: "synced",
          },
        },
      },
    },
  };
};

interface ReconciledControl {
  readonly control: ControlSpec;
  readonly actor: AnyActor;
  readonly unsubscribe: () => void;
}

const createControlReconciler = (deps: {
  readonly celEvaluator: (args: {
    readonly source: string;
    readonly scope: { readonly event?: unknown; readonly context?: unknown; readonly params?: unknown };
  }) => unknown;
  readonly startActor: (actor: AnyActor, label: string) => () => void;
  readonly sendToActor: (actor: AnyActor, event: Readonly<Record<string, unknown>> & { readonly type: string }) => void;
  readonly confirmDelay: string;
  readonly revertDelay: string;
}) => {
  const entries = new Map<string, ReconciledControl>();

  const unregister = (id: string): void => {
    const existing = entries.get(id);
    if (existing === undefined) return;
    existing.unsubscribe();
    existing.actor.stop();
    entries.delete(id);
  };

  return {
    register: (id: string, control: ControlSpec | undefined): void => {
      unregister(id);
      if (control === undefined || control.stateful === false) return;
      const machine = machineFromJSON(
        createControlSyncMachineJson(control.device, control.property, deps.confirmDelay, deps.revertDelay),
        { evaluators: { cel: deps.celEvaluator } },
      );
      const actor = createActor(machine);
      const unsubscribe = deps.startActor(actor, `sync/${id}`);
      entries.set(id, { control, actor, unsubscribe });
    },

    unregister,

    prepareWrite: (
      id: string,
      device: string,
      payload: Readonly<Record<string, unknown>>,
      activeEvent: (Readonly<Record<string, unknown>> & { readonly type: string }) | undefined,
      confirmedState: Readonly<Record<string, unknown>> | undefined,
    ): Readonly<Record<string, unknown>> => {
      const entry = entries.get(id);
      if (entry === undefined || entry.control.device !== device || !(entry.control.property in payload)) {
        return payload;
      }
      const prop = entry.control.property;
      const rawVal = payload[prop];
      const explicitState =
        prop === "state" &&
        rawVal === "TOGGLE" &&
        (activeEvent?.value === "ON" || activeEvent?.value === "OFF")
          ? activeEvent.value
          : undefined;
      const normalizedPayload = explicitState !== undefined ? { ...payload, [prop]: explicitState } : payload;

      const snap = entry.actor.getSnapshot();
      const currentPending =
        snap.value === "pending" && isPlainObject(snap.context) ? snap.context.pending : undefined;
      const baseState =
        currentPending === "ON" || currentPending === "OFF" ? currentPending : confirmedState?.state;
      const expected = explicitState ?? (
        prop === "state" && rawVal === "TOGGLE"
          ? (baseState === "ON" ? "OFF" : baseState === "OFF" ? "ON" : "TOGGLE")
          : rawVal
      );
      deps.sendToActor(entry.actor, { type: "sync:publish", value: expected });
      return normalizedPayload;
    },

    onDeviceState: (device: string, patch: Readonly<Record<string, unknown>>): void => {
      const event = { ...patch, type: `mqtt:${device}` };
      for (const entry of entries.values()) {
        if (entry.control.device === device) {
          deps.sendToActor(entry.actor, event);
        }
      }
    },

    onDeviceError: (device: string, rawMessage: string): void => {
      const event = { type: "mqtt:bridge:error", device, message: rawMessage };
      for (const entry of entries.values()) {
        if (entry.control.device === device) {
          deps.sendToActor(entry.actor, event);
        }
      }
    },

    dismiss: (id: string): void => {
      const entry = entries.get(id);
      if (entry !== undefined) {
        deps.sendToActor(entry.actor, { type: "sync:dismiss" });
      }
    },

    getView: (
      id: string,
      confirmedState: Readonly<Record<string, unknown>> | undefined,
    ): ControlSyncView | undefined => {
      const entry = entries.get(id);
      if (entry === undefined) return undefined;
      const snap = entry.actor.getSnapshot();
      const state: ControlSyncState = snap.value === "pending" || snap.value === "reverted" ? snap.value : "synced";
      const ctx = isPlainObject(snap.context) ? snap.context : {};
      const error = typeof ctx.error === "string"
        ? buildControlFailure({
            property: entry.control.property,
            attempted: ctx.attempted ?? undefined,
            deviceState: confirmedState,
            rawError: ctx.error,
          })
        : undefined;
      return {
        state,
        pending: ctx.pending ?? undefined,
        error,
      };
    },

    [Symbol.dispose]: (): void => {
      for (const id of Array.from(entries.keys())) {
        unregister(id);
      }
    },
  };
};

// ============================================================================
// 6. Unified Smarthome Engine (Broker Lifecycle, Machines & Live Snapshots)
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

const INTEGER_RE = /^-?\d+$/;

export const extractContextSchema = (definition: MachineJSON): ReadonlyArray<ContextFieldSchema> => {
  const schemas = isPlainObject(definition.schemas) ? definition.schemas : undefined;
  const ctxSchema = schemas !== undefined && isPlainObject(schemas.context) ? schemas.context : undefined;
  const props = ctxSchema !== undefined && isPlainObject(ctxSchema.properties) ? ctxSchema.properties : undefined;
  if (props === undefined) return [];

  const fields: ContextFieldSchema[] = [];
  for (const [key, rawProp] of Object.entries(props)) {
    if (!isPlainObject(rawProp)) continue;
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
        : formatDeviceLabel(key),
      ...(typeof rawProp.minimum === "number" && Number.isFinite(rawProp.minimum) ? { minimum: rawProp.minimum } : {}),
      ...(typeof rawProp.maximum === "number" && Number.isFinite(rawProp.maximum) ? { maximum: rawProp.maximum } : {}),
      ...(enumValues !== undefined && enumValues.length > 0 ? { enumValues } : {}),
    });
  }
  return fields;
};

export const parseContextScalar = (
  field: ContextFieldSchema,
  raw: unknown,
): Result<number | boolean | string, string> => {
  switch (field.type) {
    case "integer": {
      let n: number;
      if (typeof raw === "number") {
        n = raw;
      } else if (typeof raw === "string" && INTEGER_RE.test(raw.trim())) {
        n = Number(raw.trim());
      } else {
        return err(`${field.label} must be an integer`);
      }
      if (!Number.isSafeInteger(n)) {
        return err(`${field.label} must be an integer`);
      }
      if (field.minimum !== undefined && n < field.minimum) {
        return err(`${field.label} must be at least ${field.minimum}`);
      }
      if (field.maximum !== undefined && n > field.maximum) {
        return err(`${field.label} must be at most ${field.maximum}`);
      }
      return ok(n);
    }
    case "number": {
      let n: number;
      if (typeof raw === "number") {
        n = raw;
      } else if (typeof raw === "string" && raw.trim().length > 0) {
        n = Number(raw.trim());
      } else {
        return err(`${field.label} must be a number`);
      }
      if (!Number.isFinite(n)) {
        return err(`${field.label} must be a finite number`);
      }
      if (field.minimum !== undefined && n < field.minimum) {
        return err(`${field.label} must be at least ${field.minimum}`);
      }
      if (field.maximum !== undefined && n > field.maximum) {
        return err(`${field.label} must be at most ${field.maximum}`);
      }
      return ok(n);
    }
    case "boolean": {
      if (typeof raw === "boolean") return ok(raw);
      if (raw === "true") return ok(true);
      if (raw === "false") return ok(false);
      return err(`${field.label} must be a boolean`);
    }
    case "string": {
      if (typeof raw !== "string") {
        return err(`${field.label} must be a string`);
      }
      if (field.enumValues !== undefined && !field.enumValues.includes(raw)) {
        return err(`${field.label} must be one of: ${field.enumValues.join(", ")}`);
      }
      return ok(raw);
    }
  }
};

const detectEnabled = (definition: MachineJSON, stateValue: unknown): boolean | undefined => {
  if (!isPlainObject(definition.states) || !("disabled" in definition.states) || !("enabled" in definition.states)) {
    return undefined;
  }
  return stateValue !== "disabled";
};

const BROKER_MACHINE_JSON: MachineJSON = {
  id: "broker_lifecycle",
  initial: "loading",
  states: {
    loading: {
      on: {
        "disk:loaded": { target: "connecting" },
      },
    },
    connecting: {
      entry: [{ type: "openTransport" }],
      on: {
        "mqtt:connect": { target: "subscribing" },
        "mqtt:close": { target: "disconnected" },
      },
    },
    subscribing: {
      entry: [{ type: "subscribeTopics" }],
      on: {
        "mqtt:subscribed": { target: "connected" },
        "mqtt:subscribe_failed": { target: "disconnected" },
        "mqtt:close": { target: "disconnected" },
      },
    },
    connected: {
      on: {
        "mqtt:close": { target: "disconnected" },
        "mqtt:connect": { target: "subscribing" },
      },
    },
    disconnected: {
      on: {
        "mqtt:connect": { target: "subscribing" },
      },
    },
  },
};

export const createEngine = (deps: EngineDeps) => {
  const timeZone = deps.timeZone ?? TIME_ZONE;
  const latitude = deps.latitude ?? LATITUDE;
  const longitude = deps.longitude ?? LONGITUDE;
  const confirmDelay = deps.confirmDelay ?? COUPLING_CONFIRM_DELAY;
  const revertDelay = deps.revertDelay ?? COUPLING_REVERT_DELAY;

  const logConn = deps.console.child("mqtt:conn");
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
  const pendingSubscribingEvents: Array<{
    readonly device: string;
    readonly patch: Readonly<Record<string, unknown>>;
  }> = [];
  const listeners = new Set<() => void>();
  const bootId = crypto.randomUUID();
  let discoveredDevices: ReadonlyArray<DiscoveredDevice> = [];
  let seq = 0;
  let notifyDepth = 0;
  let notifyDirty = false;
  let activeEvent: (Readonly<Record<string, unknown>> & { readonly type: string }) | undefined;
  let connection: BrokerConnection | undefined;
  let subscribeAttempt = 0;

  const keyOf = (kind: MachineKind, id: string): string => `${kind}:${id}`;
  const getWorld = (): WorldClock => computeWorldClock(new Date(deps.time.now()), latitude, longitude, timeZone);

  const emitNotify = (): void => {
    seq += 1;
    for (const listener of Array.from(listeners)) {
      listener();
    }
  };

  const notify = (): void => {
    if (notifyDepth > 0) {
      notifyDirty = true;
      return;
    }
    emitNotify();
  };

  const batchNotify = <T>(fn: () => T): T => {
    notifyDepth += 1;
    try {
      return fn();
    } finally {
      notifyDepth -= 1;
      if (notifyDepth === 0 && notifyDirty) {
        notifyDirty = false;
        emitNotify();
      }
    }
  };

  const sendToActor = (
    actor: AnyActor,
    event: Readonly<Record<string, unknown>> & { readonly type: string },
  ): void => {
    const prevEvent = activeEvent;
    activeEvent = event;
    try {
      actor.send(event);
    } finally {
      activeEvent = prevEvent;
    }
  };

  const startObservedActor = (actor: AnyActor, label: string): (() => void) => {
    let started = false;
    let prevState = "";
    let prevContext = "";
    const sub = actor.subscribe((snapshot) => {
      const nextState = formatStateValue(snapshot.value);
      const nextContext = JSON.stringify(isPlainObject(snapshot.context) ? snapshot.context : {});
      if (!started) {
        prevState = nextState;
        prevContext = nextContext;
        return;
      }
      if (nextState !== prevState) {
        const trigger = activeEvent?.type ?? "after";
        logState.info(`${label}: ${prevState} -> ${nextState} (${trigger})`);
      }
      if (nextState !== prevState || nextContext !== prevContext) {
        prevState = nextState;
        prevContext = nextContext;
        notify();
      }
    });
    actor.start();
    const initial = actor.getSnapshot();
    prevState = formatStateValue(initial.value);
    prevContext = JSON.stringify(isPlainObject(initial.context) ? initial.context : {});
    started = true;
    return (): void => sub.unsubscribe();
  };

  const celEvaluator = ({ source, scope }: {
    readonly source: string;
    readonly scope: { readonly event?: unknown; readonly context?: unknown; readonly params?: unknown };
  }): unknown => {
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
  };

  const reconciler = createControlReconciler({
    celEvaluator,
    startActor: startObservedActor,
    sendToActor,
    confirmDelay,
    revertDelay,
  });

  const dispatchMachines = (event: Readonly<Record<string, unknown>> & { readonly type: string }): void => {
    for (const entry of managed.values()) {
      sendToActor(entry.actor, event);
    }
  };

  const clearOnlyWhenOnForDevice = (device: string): void => {
    for (const k of Array.from(lastOnlyWhenOn.keys())) {
      if (k.endsWith(`:${device}`)) {
        lastOnlyWhenOn.delete(k);
      }
    }
  };

  const clearOnlyWhenOnForMachine = (machineKey: string): void => {
    for (const k of Array.from(lastOnlyWhenOn.keys())) {
      if (k.startsWith(`${machineKey}:`)) {
        lastOnlyWhenOn.delete(k);
      }
    }
  };

  const handleInboundMessage = (topic: string, payload: Uint8Array, retained = false): void => {
    const known = Array.from(new Set([...discoveredDevices.map((d) => d.friendlyName), ...deviceStates.keys()]));
    const decoded = decodeZ2mMessage(topic, payload, known);
    if (decoded === undefined) return;

    switch (decoded.type) {
      case "parse_error":
        logMqttRx.error(`Failed parsing ${decoded.topic}:`, decoded.message);
        return;
      case "devices":
        discoveredDevices = decoded.devices;
        notify();
        return;
      case "bridge_error":
        logMqttRx.error(`<- ${topic} (${decoded.device})`, decoded.raw);
        batchNotify(() => {
          clearOnlyWhenOnForDevice(decoded.device);
          reconciler.onDeviceError(decoded.device, decoded.raw);
          dispatchMachines({ type: "mqtt:bridge:error", device: decoded.device, message: decoded.raw });
          notify();
        });
        return;
      case "device_state": {
        const patch = retained ? stripRetainedEphemeralFields(decoded.patch) : decoded.patch;
        if (Object.keys(patch).length === 0) return;
        batchNotify(() => {
          deviceStates.set(decoded.device, { ...(deviceStates.get(decoded.device) ?? {}), ...patch });
          logMqttRx.info(`<- ${topic}${retained ? " (retained)" : ""}`, JSON.stringify(patch));
          if (patch.state === "OFF") {
            clearOnlyWhenOnForDevice(decoded.device);
          }
          reconciler.onDeviceState(decoded.device, patch);
          if (getBrokerState() === "connected") {
            dispatchMachines({ ...patch, type: `mqtt:${decoded.device}` });
          } else {
            pendingSubscribingEvents.push({ device: decoded.device, patch });
          }
          notify();
        });
        return;
      }
    }
  };

  const brokerActor = createActor(
    machineFromJSON(BROKER_MACHINE_JSON, {
      actions: {
        openTransport: (): void => {
          let connectedBeforeReturn = false;
          connection = deps.transport.connect({
            onConnect: (): void => {
              if (connection === undefined) {
                connectedBeforeReturn = true;
                return;
              }
              brokerActor.send({ type: "mqtt:connect" });
            },
            onClose: (): void => {
              brokerActor.send({ type: "mqtt:close" });
            },
            onError: (message: string): void => {
              logConn.error("broker error:", message);
            },
            onMessage: handleInboundMessage,
          });
          if (connectedBeforeReturn) {
            brokerActor.send({ type: "mqtt:connect" });
          }
        },
        subscribeTopics: (): void => {
          const attempt = ++subscribeAttempt;
          const active = connection;
          if (active === undefined) {
            brokerActor.send({ type: "mqtt:subscribe_failed" });
            return;
          }
          void tryAsync(
            async () => {
              await Promise.all(Z2M_TOPICS.map((topic) => active.subscribe(topic)));
            },
            (cause) => (cause instanceof Error ? cause.message : String(cause)),
          ).then((res) => {
            if (attempt !== subscribeAttempt) return;
            if (res.ok) {
              brokerActor.send({ type: "mqtt:subscribed" });
            } else {
              logConn.error("subscribe failed:", res.error);
              brokerActor.send({ type: "mqtt:subscribe_failed" });
            }
          });
        },
      },
    }),
  );

  let prevBrokerState: BrokerState = "loading";
  const brokerSub = brokerActor.subscribe((snapshot) => {
    const next = snapshot.value as BrokerState;
    if (next === prevBrokerState) return;
    if (next === "disconnected") logConn.warn(`${prevBrokerState} -> ${next}`);
    else logConn.info(`${prevBrokerState} -> ${next}`);
    prevBrokerState = next;
    if (next === "connected" && pendingSubscribingEvents.length > 0) {
      const queued = pendingSubscribingEvents.splice(0);
      batchNotify(() => {
        for (const item of queued) {
          dispatchMachines({ ...item.patch, type: `mqtt:${item.device}` });
        }
        notify();
      });
      return;
    }
    if (next === "disconnected") {
      pendingSubscribingEvents.length = 0;
    }
    notify();
  });
  brokerActor.start();

  const getBrokerState = (): BrokerState => brokerActor.getSnapshot().value as BrokerState;

  const publishToBroker = async (device: string, payload: Readonly<Record<string, unknown>>): Promise<void> => {
    const state = getBrokerState();
    if (state !== "connected" || connection === undefined) {
      throw new Error(`MQTT broker is ${state}`);
    }
    const { topic, body } = encodeZ2mCommand(device, payload);
    await connection.publish(topic, body);
  };

  const emitPublish = (device: string, payload: Readonly<Record<string, unknown>>): void => {
    const { topic, body } = encodeZ2mCommand(device, payload);
    logMqttTx.info(`-> ${topic}`, body);
    void tryAsync(
      () => publishToBroker(device, payload),
      (cause) => (cause instanceof Error ? cause.message : String(cause)),
    ).then((res) => {
      if (res.ok) {
        logMqttTx.info(`ok ${topic}`, body);
      } else {
        logMqttTx.error(`FAIL ${topic}`, body, res.error);
        batchNotify(() => {
          clearOnlyWhenOnForDevice(device);
          reconciler.onDeviceError(device, `MQTT publish failed: ${res.error}`);
          dispatchMachines({ type: "mqtt:bridge:error", device, message: `MQTT publish failed: ${res.error}` });
          notify();
        });
      }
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

              let payload: Readonly<Record<string, unknown>> | undefined;
              if (p.payload !== undefined) {
                payload = p.transition !== undefined && p.payload.transition === undefined
                  ? { ...p.payload, transition: p.transition }
                  : { ...p.payload };
              } else if (p.property !== undefined && p.value !== undefined) {
                payload = p.transition !== undefined
                  ? { [p.property]: p.value, transition: p.transition }
                  : { [p.property]: p.value };
              }
              if (payload === undefined) {
                logAction.warn(`${kind}/${id} publish skipped (empty payload)`, rawParams);
                return;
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
              if (kind === "coupling") {
                payload = reconciler.prepareWrite(id, p.device, payload, activeEvent, deviceStates.get(p.device));
              }
              emitPublish(p.device, payload);
            },
          },
          evaluators: {
            cel: celEvaluator,
          },
        }),
      (cause): InvalidMachineYamlError => ({
        type: "InvalidMachineYaml",
        message: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    if (!built.ok) return built;

    const compiledDef = machineToJSON(built.value);
    const control = isPlainObject(compiledDef.meta) && isPlainObject(compiledDef.meta.control)
      ? (compiledDef.meta.control as unknown as ControlSpec)
      : undefined;

    return ok({
      id,
      kind,
      yaml: yamlText,
      definition: compiledDef,
      control,
      actor: createActor(built.value),
    });
  };

  const toView = (entry: ManagedMachine): MachineView => {
    const snap = entry.actor.getSnapshot();
    const stateValue = snap.value;
    const confirmed = entry.control ? deviceStates.get(entry.control.device) : undefined;
    return {
      id: entry.id,
      kind: entry.kind,
      description: entry.definition.description ?? "",
      stateValue,
      stateLabel: formatStateValue(stateValue),
      context: isPlainObject(snap.context) ? { ...snap.context } : undefined,
      sync: entry.kind === "coupling" ? reconciler.getView(entry.id, confirmed) : undefined,
      enabled: detectEnabled(entry.definition, stateValue),
      control: entry.control,
      definition: entry.definition,
      yaml: entry.yaml,
    };
  };

  const stopEntry = (entry: ManagedMachine | undefined): void => {
    if (entry === undefined) return;
    entry.unsubscribe?.();
    entry.actor.stop();
    if (entry.kind === "coupling") {
      reconciler.unregister(entry.id);
    }
  };

  const activate = (entry: ManagedMachine): void => {
    const key = keyOf(entry.kind, entry.id);
    stopEntry(managed.get(key));
    clearOnlyWhenOnForMachine(key);
    managed.set(key, entry);
    entry.unsubscribe = startObservedActor(entry.actor, `${entry.kind}/${entry.id}`);
    if (entry.kind === "coupling") {
      reconciler.register(entry.id, entry.control);
    }
    notify();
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

  const listMachines = (kind?: MachineKind): ReadonlyArray<MachineView> =>
    Array.from(managed.values())
      .filter((e) => kind === undefined || e.kind === kind)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(toView);

  const getLogs = (): ReadonlyArray<LogEntry> => deps.getLogs?.() ?? [];

  const getSnapshot = (): LiveStateSnapshot => {
    const brokerState = getBrokerState();
    const statesObj = Object.fromEntries(deviceStates);
    const deviceSummaries: Record<string, DeviceStateSummary> = {};
    for (const d of discoveredDevices) {
      deviceSummaries[d.friendlyName] = summarizeDeviceState(deviceStates.get(d.friendlyName));
    }
    for (const name of deviceStates.keys()) {
      if (!(name in deviceSummaries)) {
        deviceSummaries[name] = summarizeDeviceState(deviceStates.get(name));
      }
    }
    return {
      bootId,
      seq,
      brokerState,
      brokerConnected: brokerState === "connected",
      world: getWorld(),
      devices: discoveredDevices,
      deviceStates: statesObj,
      deviceSummaries,
      couplings: listMachines("coupling"),
      trajectories: listMachines("trajectory"),
      suggestions: buildSuggestions(discoveredDevices, new Set(managed.keys())),
      logs: getLogs().slice(0, SSE_MAX_LOGS),
    };
  };

  return {
    start: async (): Promise<Result<void, StorageError>> => {
      const dirs = await ensureDirs();
      if (!dirs.ok) return dirs;
      await loadKind("coupling");
      await loadKind("trajectory");
      brokerActor.send({ type: "disk:loaded" });
      return ok();
    },

    tick: (): void => {
      const world = getWorld();
      const event = { type: "world:tick", minute: world.minute, sunsetMinute: world.sunsetMinute, time: world.time };
      batchNotify(() => {
        dispatchMachines(event);
      });
    },

    sendEvent: (
      kind: MachineKind,
      id: string,
      event: Readonly<Record<string, unknown>> & { readonly type: string },
    ): Result<MachineView, MachineNotFoundError | InvalidEventError> => {
      const entry = managed.get(keyOf(kind, id));
      if (entry === undefined) {
        return err({ type: "MachineNotFound", kind, id });
      }
      let normalizedEvent = event;
      if (event.type === "ui:set" && typeof event.key === "string") {
        const field = extractContextSchema(entry.definition).find((f) => f.key === event.key);
        if (field !== undefined) {
          const parsed = parseContextScalar(field, event.value);
          if (!parsed.ok) {
            return err({ type: "InvalidEvent", message: parsed.error });
          }
          normalizedEvent = { ...event, value: parsed.value };
        }
      }
      logEvent.info(`${kind}/${id} <-`, JSON.stringify(normalizedEvent));
      batchNotify(() => {
        if (kind === "coupling" && normalizedEvent.type === "sync:dismiss") {
          reconciler.dismiss(id);
        } else {
          clearOnlyWhenOnForMachine(keyOf(kind, id));
          sendToActor(entry.actor, normalizedEvent);
        }
        notify();
      });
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
      stopEntry(managed.get(key));
      managed.delete(key);
      notify();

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

    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },

    getBrokerState,
    getWorld,
    getDevices: (): ReadonlyArray<DiscoveredDevice> => discoveredDevices,
    getDeviceStates: (): Readonly<Record<string, Readonly<Record<string, unknown>>>> =>
      Object.fromEntries(deviceStates),
    listMachines,
    getMachine: (kind: MachineKind, id: string): MachineView | undefined => {
      const entry = managed.get(keyOf(kind, id));
      return entry !== undefined ? toView(entry) : undefined;
    },
    listSuggestions: (): ReadonlyArray<Suggestion> => buildSuggestions(discoveredDevices, new Set(managed.keys())),
    getLogs,
    getSnapshot,

    [Symbol.dispose]: (): void => {
      subscribeAttempt += 1;
      brokerSub.unsubscribe();
      brokerActor.stop();
      reconciler[Symbol.dispose]();
      for (const entry of managed.values()) {
        stopEntry(entry);
      }
      managed.clear();
      listeners.clear();
    },
  };
};

export type SmarthomeEngine = ReturnType<typeof createEngine>;

// ============================================================================
// 7. Web UI & HTTP Interface (Hono)
// ============================================================================

const safeJsonForScript = (value: unknown): string =>
  JSON.stringify(value).replaceAll("<", "\\u003c");

const renderShell = (initial: {
  readonly snapshot: LiveStateSnapshot;
  readonly hash: string;
  readonly deno: string;
  readonly zigbeeUrl: string;
}): ReturnType<typeof html> => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>smarthome</title>
<script src="/tailwind.js"></script>
</head>
<body class="bg-white text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100 antialiased">
<script type="application/json" id="initial-state">${raw(safeJsonForScript(initial))}</script>
<div id="root"></div>
<script type="module" src="/client.js"></script>
</body>
</html>`;

const CLIENT_ENTRY = decodeURIComponent(new URL("./client.tsx", import.meta.url).pathname);

let cachedClientBundle: Promise<Result<string, string>> | undefined;

const bundleClientJs = (): Promise<Result<string, string>> => {
  if (cachedClientBundle !== undefined) return cachedClientBundle;
  const pending = tryAsync(
    async () => {
      const result = await Deno.bundle({
        entrypoints: [CLIENT_ENTRY],
        platform: "browser",
        write: false,
        minify: true,
      });
      if (!result.success) {
        throw new Error(result.errors.map((e) => e.text).join("; "));
      }
      const output = result.outputFiles?.[0];
      if (output === undefined) {
        throw new Error("Client bundle produced no output");
      }
      return output.text();
    },
    (cause) => (cause instanceof Error ? cause.message : String(cause)),
  ).then((res) => {
    if (!res.ok) cachedClientBundle = undefined;
    return res;
  });
  cachedClientBundle = pending;
  return pending;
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

const createApi = (engine: SmarthomeEngine) =>
  new Hono()
    .get("/events", (c) => {
      c.header("x-accel-buffering", "no");
      return streamSSE(c, async (stream) => {
        let closed = false;
        let chain = Promise.resolve();
        let resolveDone: (() => void) | undefined;
        const done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        let keepalive: ReturnType<typeof setInterval> | undefined;
        let unsubscribe: (() => void) | undefined;
        const close = (): void => {
          if (closed) return;
          closed = true;
          if (keepalive !== undefined) clearInterval(keepalive);
          unsubscribe?.();
          resolveDone?.();
        };
        const enqueueState = (): void => {
          if (closed) return;
          const data = JSON.stringify(engine.getSnapshot());
          chain = chain
            .then(() => (closed ? undefined : stream.writeSSE({ event: "state", data })))
            .catch(close);
        };
        unsubscribe = engine.subscribe(enqueueState);
        keepalive = setInterval(() => {
          if (closed) return;
          chain = chain
            .then(() => (closed ? undefined : stream.writeSSE({ event: "ping", data: "" })))
            .catch(close);
        }, SSE_KEEPALIVE_MS);
        stream.onAbort(close);
        enqueueState();
        await done;
      });
    })
    .get("/logs", (c) => c.json(engine.getLogs()))
    .get("/machines", (c) => c.json(engine.getSnapshot()))
    .get("/machines/:kind/:file", (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const file = c.req.param("file");
      if (file.endsWith(".yaml")) {
        const m = engine.getMachine(kind.value, file.slice(0, -5));
        return m ? c.body(m.yaml, 200, { "content-type": "text/yaml; charset=utf-8" }) : c.json({ error: "Not found" }, 404);
      }
      if (file.endsWith(".json")) {
        const m = engine.getMachine(kind.value, file.slice(0, -5));
        return m ? c.json(m.definition) : c.json({ error: "Not found" }, 404);
      }
      const m = engine.getMachine(kind.value, file);
      return m ? c.json(m) : c.json({ error: "Not found" }, 404);
    })
    .post("/machines/:kind/:id/event", async (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const parsed = await tryAsync(() => c.req.json() as Promise<unknown>, () => undefined);
      if (!parsed.ok || !isPlainObject(parsed.value) || typeof parsed.value.type !== "string" || parsed.value.type.length === 0) {
        return c.json({ error: "Missing event type" }, 400);
      }
      const res = engine.sendEvent(
        kind.value,
        c.req.param("id"),
        parsed.value as Record<string, unknown> & { readonly type: string },
      );
      return res.ok
        ? c.json({ ...res.value, snapshot: engine.getSnapshot() })
        : c.json({ error: formatMachineError(res.error) }, res.error.type === "InvalidEvent" ? 400 : 404);
    })
    .put("/machines/:kind/:id", async (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const res = await engine.saveMachineYaml(kind.value, c.req.param("id"), await c.req.text());
      return res.ok
        ? c.json({ ...res.value, snapshot: engine.getSnapshot() })
        : c.json({ error: formatMachineError(res.error) }, 400);
    })
    .delete("/machines/:kind/:id", async (c) => {
      const kind = MachineKind.fromUnknown(c.req.param("kind"));
      if (!kind.ok) return c.json({ error: "Invalid kind" }, 400);
      const res = await engine.deleteMachine(kind.value, c.req.param("id"));
      return res.ok
        ? c.json({ deleted: `${kind.value}/${c.req.param("id")}`, snapshot: engine.getSnapshot() })
        : c.json({ error: formatMachineError(res.error) }, 400);
    });

export type ApiType = ReturnType<typeof createApi>;

export const createApp = (
  engine: SmarthomeEngine,
  opts: { readonly zigbeeUrl?: string | undefined } = {},
): Hono => {
  const app = new Hono();
  const zigbeeUrl = opts.zigbeeUrl ?? ZIGBEE_URL;

  app.get("/", async (c) =>
    c.html(
      renderShell({
        snapshot: engine.getSnapshot(),
        hash: await sourceHash(),
        deno: Deno.version.deno,
        zigbeeUrl,
      }),
    ),
  );

  app.route("/api", createApi(engine));

  app.get("/tailwind.js", (c) =>
    c.body(tailwindScript, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=86400",
    }),
  );

  app.get("/client.js", async (c) => {
    const bundled = await bundleClientJs();
    if (!bundled.ok) {
      return c.text(`Failed to bundle client.tsx: ${bundled.error}`, 500);
    }
    return c.body(bundled.value, 200, {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": "no-cache",
    });
  });

  app.get("/version", async (c) =>
    c.json({ hash: await sourceHash(), deno: Deno.version.deno, dataDir: DATA_DIR, world: engine.getWorld() }),
  );

  return app;
};

// ============================================================================
// 8. Production MQTT Adapter & Server Entrypoint
// ============================================================================

const createMqttTransport = (brokerUrl: string): BrokerTransport => ({
  connect: (handlers): BrokerConnection => {
    const mqttClient: MqttClient = connect(brokerUrl, {
      connectTimeout: TIMEOUT_MS,
      reconnectPeriod: TIMEOUT_MS,
    });
    mqttClient.on("error", (cause) => handlers.onError(cause.message));
    mqttClient.on("close", handlers.onClose);
    mqttClient.on("connect", handlers.onConnect);
    mqttClient.on("message", (topic, message, packet) => handlers.onMessage(topic, message, packet.retain));
    return {
      subscribe: async (topic: string): Promise<void> => {
        await mqttClient.subscribeAsync(topic);
      },
      publish: async (topic: string, payload: string): Promise<void> => {
        await mqttClient.publishAsync(topic, payload);
      },
    };
  },
});

if (import.meta.main) {
  const time = Evolu.createTime();
  const { console: rootConsole, getLogs } = createBufferedConsole({ time });

  const engine = createEngine({
    time,
    console: rootConsole,
    getLogs,
    dataDir: DATA_DIR,
    timeZone: TIME_ZONE,
    latitude: LATITUDE,
    longitude: LONGITUDE,
    transport: createMqttTransport(BROKER_URL),
  });

  const started = await engine.start();
  if (!started.ok) {
    rootConsole.error("Failed starting smarthome engine:", started.error.message);
  }

  setInterval(() => engine.tick(), TICK_INTERVAL_MS);

  const app = createApp(engine, { zigbeeUrl: ZIGBEE_URL });
  Deno.serve({ hostname: "127.0.0.1", port: PORT }, app.fetch);
}
