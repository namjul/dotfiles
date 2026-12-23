import * as Evolu from "@evolu/common";
import { stringify as stringifyYaml } from "@std/yaml";
import { machineFromJSON } from "xstate";
import {
  BROKER_TOPICS,
  type BrokerTransportHandlers,
  buildCouplingMachine,
  buildSuggestions,
  computeWorldClock,
  createApp,
  createBrokerLifecycle,
  createBufferedConsole,
  createControlSyncMachine,
  createRuntime,
  diagnoseControlFailure,
  evaluateCel,
  interpolateRange,
  MachineId,
  MachineKind,
  parseBridgeDevices,
  parseBridgeLogError,
} from "./server.ts";

const assert = (condition: boolean, message: string): void => {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
};

const assertEquals = (actual: unknown, expected: unknown, message: string): void => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`Assertion failed (${message}): expected ${e}, got ${a}`);
  }
};

const FLOALT_BRIDGE_PAYLOAD = new TextEncoder().encode(
  JSON.stringify([
    { friendly_name: "Coordinator", type: "Coordinator" },
    {
      friendly_name: "studio_light_floalt",
      type: "Router",
      definition: {
        description: "FLOALT light panel, white spectrum, 30x90 cm",
        vendor: "IKEA",
        model: "L1528",
        exposes: [
          {
            type: "light",
            features: [
              { access: 7, label: "State", property: "state", type: "binary", value_on: "ON", value_off: "OFF" },
              { access: 7, label: "Brightness", property: "brightness", type: "numeric", value_min: 0, value_max: 254 },
              {
                access: 7,
                label: "Color temp",
                property: "color_temp",
                type: "numeric",
                unit: "mired",
                value_min: 250,
                value_max: 454,
                presets: [
                  { name: "cool", value: 250 },
                  { name: "neutral", value: 370 },
                  { name: "warm", value: 454 },
                ],
              },
              { access: 7, label: "Level config", property: "level_config", type: "composite", features: [] },
            ],
          },
          { access: 2, label: "Effect", property: "effect", type: "enum", values: ["blink", "breathe", "okay"] },
          { access: 7, category: "config", label: "Power-on behavior", property: "power_on_behavior", type: "enum", values: ["off", "on"] },
          { access: 2, category: "config", label: "Identify", property: "identify", type: "enum", values: ["identify"] },
          { access: 1, category: "diagnostic", label: "Linkquality", property: "linkquality", type: "numeric", value_min: 0, value_max: 255 },
        ],
      },
    },
    {
      friendly_name: "studio_switch",
      type: "EndDevice",
      definition: {
        description: "Wireless dimmer switch",
        vendor: "IKEA",
        model: "E2002",
        exposes: [
          { access: 1, label: "Action", property: "action", type: "enum", values: ["on", "off", "toggle"] },
          { access: 1, category: "diagnostic", label: "Battery", property: "battery", type: "numeric", value_min: 0, value_max: 100 },
        ],
      },
    },
  ]),
);

const STUDIO_EVENING_YAML = `id: studio_light_floalt_evening
description: Lower studio_light_floalt color temperature from sunset until lowest (454 mired) at 22:00
"@exprLang": cel
meta:
  kind: trajectory
  device: studio_light_floalt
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
              device: studio_light_floalt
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
                    device: studio_light_floalt
                    onlyWhenOn: true
                    property: color_temp
                    value:
                      "@expr": ramp(250, 454, world.sunsetMinute, 1320)
                    transition: 60
          mqtt:studio_light_floalt:
            matches:
              state: ON
            actions:
              - type: publish
                params:
                  device: studio_light_floalt
                  onlyWhenOn: true
                  property: color_temp
                  value:
                    "@expr": ramp(250, 454, world.sunsetMinute, 1320)
                  transition: 60
      night:
        entry:
          - type: publish
            params:
              device: studio_light_floalt
              onlyWhenOn: true
              payload:
                color_temp: 454
                transition: 60
        on:
          mqtt:studio_light_floalt:
            matches:
              state: ON
            actions:
              - type: publish
                params:
                  device: studio_light_floalt
                  onlyWhenOn: true
                  payload:
                    color_temp: 454
                    transition: 60
          world:tick:
            guard:
              "@expr": event.minute >= 420 && event.minute < event.sunsetMinute
            target: day
`;

Deno.test("Evolu codecs, CEL evaluator, suncalc Vienna sunset, and range interpolation", () => {
  assert(MachineId.fromUnknown("studio_light").ok, "valid MachineId");
  assert(!MachineId.fromUnknown("../escape").ok, "rejects path traversal MachineId");
  assert(MachineKind.fromUnknown("coupling").ok, "valid MachineKind");
  assert(!MachineKind.fromUnknown("other").ok, "rejects unknown MachineKind");

  const scope = { world: { minute: 1100, sunsetMinute: 962 }, event: { value: 180 }, flag: false };
  assertEquals(evaluateCel("world.minute >= world.sunsetMinute && world.minute < 1320", scope, 1100), true, "in ramp window");
  assertEquals(evaluateCel("world.sunsetMinute - 30", scope, 1100), 932, "CEL arithmetic coerced from bigint");
  assertEquals(evaluateCel("event.value", scope, 1100), 180, "path resolution");
  assertEquals(evaluateCel("ramp(250, 454, 960, 1320)", scope, 1140), 352, "CEL ramp helper");

  const winter = computeWorldClock(new Date("2026-12-20T12:00:00+01:00"), 48.2082, 16.3738, "Europe/Vienna");
  assert(winter.sunsetMinute >= 950 && winter.sunsetMinute <= 975, `expected Vienna Dec sunset ~16:02, got ${winter.sunset}`);

  const summer = computeWorldClock(new Date("2026-06-21T12:00:00+02:00"), 48.2082, 16.3738, "Europe/Vienna");
  assert(summer.sunsetMinute >= 1245 && summer.sunsetMinute <= 1270, `expected Vienna Jun sunset ~20:58, got ${summer.sunset}`);

  assertEquals(interpolateRange(250, 454, 960, 1320, 960), 250, "ramp start");
  assertEquals(interpolateRange(250, 454, 960, 1320, 1140), 352, "ramp midpoint");
  assertEquals(interpolateRange(250, 454, 960, 1320, 1320), 454, "ramp end at 22:00");
});

Deno.test("bridge/devices discovery maps primary parameters 1-to-1, captures inputs, and never suggests trajectories", () => {
  const res = parseBridgeDevices(FLOALT_BRIDGE_PAYLOAD);
  assert(res.ok, "parses bridge/devices payload");
  if (!res.ok) return;

  assertEquals(res.value.length, 2, "discovers all non-Coordinator devices");
  assertEquals(
    res.value[0]!.controls.map((c) => `${c.property}:${c.type}:${c.stateful ? "stateful" : "cmd"}`),
    ["state:toggle:stateful", "brightness:slider:stateful", "color_temp:slider:stateful", "effect:select:cmd"],
    "1 parameter -> 1 control mapping with stateful flag",
  );
  assertEquals(res.value[1]!.inputs, ["action"], "captures read-only button input");

  const suggestions = buildSuggestions(res.value, new Set());
  assertEquals(
    suggestions.map((s) => s.id),
    [
      "studio_light_floalt_state",
      "studio_light_floalt_brightness",
      "studio_light_floalt_color_temp",
      "studio_light_floalt_effect",
    ],
    "only coupling control suggestions, never trajectories",
  );

  const couplingDef = buildCouplingMachine(res.value[0]!.controls[2]!);
  assertEquals(couplingDef.initial, "ready", "coupling YAML stays minimal 1-state ready");
  const syncDef = createControlSyncMachine("studio_light_floalt", "color_temp");
  assertEquals(syncDef.initial, "synced", "universal sync FSM starts in synced");
  assert(
    syncDef.states !== undefined && "pending" in syncDef.states && "reverted" in syncDef.states,
    "universal sync FSM defines pending and reverted states",
  );

  const parsedErr = parseBridgeLogError(
    new TextEncoder().encode(
      JSON.stringify({
        level: "error",
        message: "z2m: Publish 'set' 'color_temp' to 'studio_light_floalt' failed: 'Error: ZCL timeout'",
      }),
    ),
    ["studio_light_floalt"],
  );
  assertEquals(parsedErr?.device, "studio_light_floalt", "extracts device from Z2M publish error");

  const ignoredInfo = parseBridgeLogError(
    new TextEncoder().encode(JSON.stringify({ level: "info", message: "Publish 'set' 'color_temp' to 'studio_light_floalt' failed" })),
    ["studio_light_floalt"],
  );
  assertEquals(ignoredInfo, undefined, "ignores non-error Z2M log messages");

  const unsupported = diagnoseControlFailure({
    property: "color_temp_startup",
    attempted: 393,
    deviceState: {
      state: "OFF",
      linkquality: 78,
      update: { state: "available", installed_version: 304182642, latest_version: 587757105 },
    },
    rawError: "z2m: Publish 'set' 'color_temp_startup' to 'studio_light_floalt' failed: 'Error: ZCL command failed (Status 'UNSUPPORTED_ATTRIBUTE')'",
  });
  assertEquals(unsupported.code, "UNSUPPORTED_ATTRIBUTE", "classifies ZCL UNSUPPORTED_ATTRIBUTE");
  assert(unsupported.summary.includes("Unsupported by device firmware"), "human-readable unsupported summary");
  assert(unsupported.facts.includes("tried color_temp_startup=393"), "includes attempted value");
  assert(unsupported.facts.includes("confirmed: unset"), "includes confirmed value");
  assert(unsupported.facts.includes("state=OFF"), "includes device state");
  assert(unsupported.facts.some((f) => f.includes("OTA available (304182642 -> 587757105)")), "includes OTA update info");

  const silentWhileOff = diagnoseControlFailure({
    property: "color_temp",
    attempted: 300,
    deviceState: { state: "OFF", color_temp: 454 },
    rawError: "No confirmation from device",
  });
  assertEquals(silentWhileOff.code, "NO_CONFIRMATION", "classifies silent timeout");
  assert(silentWhileOff.hint.includes("while OFF"), "explains OFF-state light constraint");
});

Deno.test("Evolu Time/Console/Result runtime covers couplings, 24h trajectory, restart persistence, and HTTP API", async () => {
  const dataDir = await Deno.makeTempDir({ prefix: "smarthome-test-" });
  const published: { readonly device: string; readonly payload: Readonly<Record<string, unknown>> }[] = [];

  const startMillis = Evolu.Millis.orThrow(Date.parse("2026-12-20T14:00:00+01:00"));
  const time = Evolu.testCreateTime({ startAt: startMillis });
  const { console: testConsole, getLogs } = createBufferedConsole({ time }, { native: false });

  const makeRuntime = (clock: Evolu.Time) =>
    createRuntime({
      time: clock,
      console: testConsole,
      getLogs,
      dataDir,
      timeZone: "Europe/Vienna",
      latitude: 48.2082,
      longitude: 16.3738,
      publish: (device, payload) => {
        published.push({ device, payload });
      },
    });

  try {
    {
      using runtime = makeRuntime(time);
      const loaded = await runtime.loadFromDisk();
      assert(loaded.ok, "loads empty dirs");
      runtime.handleBridgeDevices(FLOALT_BRIDGE_PAYLOAD);

      const suggestions = runtime.listSuggestions();
      const stateSug = suggestions.find((s) => s.id === "studio_light_floalt_state")!;
      const tempSug = suggestions.find((s) => s.id === "studio_light_floalt_color_temp")!;

      const toggleRes = await runtime.saveMachineYaml("coupling", stateSug.id, stateSug.yaml);
      assert(toggleRes.ok && toggleRes.value.control?.type === "toggle", "toggle control saved");

      const sliderRes = await runtime.saveMachineYaml("coupling", tempSug.id, tempSug.yaml);
      assert(sliderRes.ok && sliderRes.value.control?.type === "slider", "slider control saved");

      const eveningRes = await runtime.saveMachineYaml("trajectory", "studio_light_floalt_evening", STUDIO_EVENING_YAML);
      assert(eveningRes.ok, "evening trajectory saved");
      if (!eveningRes.ok) return;
      assertEquals(eveningRes.value.stateLabel, "enabled.day", "starts in day at 14:00");
      assertEquals(eveningRes.value.enabled, true, "trajectory starts enabled");

      // Button coupling toggles light; slider coupling sets color_temp via CEL event.value
      const pressRes = runtime.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" });
      assert(pressRes.ok, "toggle event handled");
      assertEquals(published.at(-1), { device: "studio_light_floalt", payload: { state: "TOGGLE" } }, "toggle published");

      const setRes = runtime.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 370 });
      assert(setRes.ok, "slider event handled");
      assertEquals(published.at(-1), { device: "studio_light_floalt", payload: { color_temp: 370 } }, "slider published");

      // Lamp is OFF when sunset passes (14:00 -> 18:00) -> enters ramping, must NOT publish while off
      published.length = 0;
      runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "OFF", color_temp: 250 })));
      time.advance("4h");
      runtime.tick();
      assertEquals(runtime.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.ramping", "enters ramping at 18:00");
      assertEquals(published.length, 0, "does not publish while lamp is OFF");

      // Lamp turns ON at 18:00 -> immediately applies CEL ramp temp
      runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "ON", color_temp: 250 })));
      assertEquals(published.length, 1, "applies ramp temp on turn-on");
      const temp18 = Number(published[0]!.payload.color_temp);
      assert(temp18 > 250 && temp18 < 454, `expected intermediate temp at 18:00, got ${temp18}`);

      // Mid-transition MQTT echo should not trigger a redundant publish for the same payload
      runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "ON", color_temp: 265 })));
      assertEquals(published.length, 1, "deduplicates MQTT echo during transition");

      // Periodic tick at 20:00 lowers color temp further (higher mired)
      time.advance("2h");
      runtime.tick();
      assertEquals(published.length, 2, "publishes warmer step at 20:00");
      const temp20 = Number(published[1]!.payload.color_temp);
      assert(temp20 > temp18 && temp20 < 454, `expected temp20 (${temp20}) > temp18 (${temp18})`);

      // Turning whole trajectory OFF stops all updates
      const disRes = runtime.sendEvent("trajectory", "studio_light_floalt_evening", { type: "ui:disable" });
      assert(disRes.ok && disRes.value.stateLabel === "disabled" && disRes.value.enabled === false, "trajectory disabled");
      time.advance("1h"); // 21:00
      runtime.tick();
      assertEquals(published.length, 2, "no publishes while disabled");

      // Turning whole trajectory back ON at 21:00 immediately enters ramping and applies 21:00 temp
      const enRes = runtime.sendEvent("trajectory", "studio_light_floalt_evening", { type: "ui:enable" });
      assert(enRes.ok && enRes.value.stateLabel === "enabled.ramping", "re-enabled into ramping at 21:00");
      assertEquals(published.length, 3, "publishes 21:00 temp on re-enable");
      const temp21 = Number(published[2]!.payload.color_temp);
      assert(temp21 > temp20 && temp21 < 454, `expected temp21 (${temp21}) > temp20 (${temp20})`);

      // At 22:00 reaches lowest/warmest 454 mired and transitions to night
      time.advance("1h");
      runtime.tick();
      assertEquals(runtime.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.night", "reaches night at 22:00");
      assertEquals(published.at(-1)?.payload.color_temp, 454, "reaches lowest temp (454 mired) at 22:00");

      // Next morning at 08:00 returns to day
      time.advance("10h");
      runtime.tick();
      assertEquals(runtime.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.day", "returns to day at 08:00");

      // Invalid YAML edit returns typed Err without disturbing running actor
      const invalidRes = await runtime.saveMachineYaml("trajectory", "studio_light_floalt_evening", "not: [valid: yaml");
      assert(!invalidRes.ok && invalidRes.error.type === "InvalidMachineYaml", "invalid YAML returns InvalidMachineYaml");
      assertEquals(runtime.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.day", "running actor preserved");

      // Exported MachineJSON round-trips cleanly through machineFromJSON with 1 action ("publish") + CEL
      const def = runtime.getMachine("trajectory", "studio_light_floalt_evening")!.definition;
      const revived = machineFromJSON(def, {
        actions: { publish: (): void => undefined },
        evaluators: { cel: ({ source, scope }) => evaluateCel(source, scope, 1200) },
      });
      assertEquals(revived.id, "studio_light_floalt_evening", "lossless machineFromJSON round-trip");
    }

    // Restart at 20:30 loads persisted YAML from disk and lands in enabled.ramping
    const restartTime = Evolu.testCreateTime({ startAt: Evolu.Millis.orThrow(Date.parse("2026-12-20T20:30:00+01:00")) });
    using restarted = makeRuntime(restartTime);
    const reloaded = await restarted.loadFromDisk();
    assert(reloaded.ok, "reloads persisted YAML");
    assertEquals(restarted.listMachines("coupling").length, 2, "reloaded 2 couplings from disk");
    assertEquals(restarted.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.ramping", "restart lands in ramping at 20:30");

    // HTTP API & HTML UI checks
    restarted.handleBridgeDevices(FLOALT_BRIDGE_PAYLOAD);
    const app = createApp(restarted, { getBrokerState: () => "connected" });
    const homeRes = await app.request("/");
    assertEquals(homeRes.status, 200, "GET / returns 200");
    const homeHtml = await homeRes.text();
    assert(!homeHtml.includes("<style>"), "uses Tailwind utilities instead of custom CSS block");
    assert(homeHtml.includes('<script src="/tailwind.js"></script>'), "layout injects /tailwind.js via Hono renderer");
    assert(homeHtml.includes('<script src="/alpine.js" defer></script>'), "layout injects /alpine.js via Hono renderer");
    assert(homeHtml.includes("Turn trajectory off"), "UI shows whole-trajectory off button");
    assert(homeHtml.includes('data-state="ramping" data-active="true"'), "UI highlights active nested state box");
    assert(homeHtml.includes("Connected devices"), "UI includes Connected devices section");
    assert(homeHtml.includes("studio_switch"), "UI lists read-only connected button device");
    assert(homeHtml.includes('id="initial-state"'), "UI embeds initial live state JSON");
    assert(homeHtml.includes("new EventSource('/api/events')"), "UI subscribes to live SSE stream");
    assert(homeHtml.includes("displayVal("), "UI binds controls to confirmed/pending display helper");

    assertEquals((await app.request("/tailwind.js")).status, 200, "serves vendored Tailwind browser script");
    assertEquals((await app.request("/alpine.js")).status, 200, "serves vendored Alpine script");

    const apiRes = await app.request("/api/machines");
    assertEquals(apiRes.status, 200, "GET /api/machines returns 200");
    const apiBody = await apiRes.json();
    assertEquals(apiBody.trajectories.length, 1, "agent API exposes trajectory");

    const logsRes = await app.request("/api/logs");
    assertEquals(logsRes.status, 200, "GET /api/logs returns 200");
    const logsBody = await logsRes.json();
    assert(Array.isArray(logsBody) && logsBody.length > 0, "Evolu ConsoleStoreOutput populates /api/logs");

    const badPut = await app.request("/api/machines/coupling/studio_light_floalt_state", {
      method: "PUT",
      headers: { "content-type": "text/yaml" },
      body: "foo: bar",
    });
    assertEquals(badPut.status, 400, "PUT invalid machine returns 400");

    const delRes = await app.request("/api/machines/coupling/studio_light_floalt_state", { method: "DELETE" });
    assertEquals(delRes.status, 200, "DELETE removes coupling");
    assert(
      restarted.listSuggestions().some((s) => s.id === "studio_light_floalt_state"),
      "deleted coupling returns to suggestions",
    );
  } finally {
    await Deno.remove(dataDir, { recursive: true });
  }
});

Deno.test("Universal runtime sync FSM wraps minimal couplings, reverts on Z2M error or timeout, and streams SSE updates", async () => {
  const dataDir = await Deno.makeTempDir({ prefix: "smarthome-fsm-test-" });
  const time = Evolu.testCreateTime({ startAt: Evolu.Millis.orThrow(Date.parse("2026-12-20T20:00:00+01:00")) });
  const { console: testConsole, getLogs } = createBufferedConsole({ time }, { native: false });
  let failPublish = false;
  let publishCalls = 0;
  const publishedPayloads: { readonly device: string; readonly payload: Readonly<Record<string, unknown>> }[] = [];

  try {
    using runtime = createRuntime({
      time,
      console: testConsole,
      getLogs,
      dataDir,
      confirmDelay: "60ms",
      revertDelay: "60ms",
      publish: async (device, payload): Promise<void> => {
        publishCalls += 1;
        publishedPayloads.push({ device, payload });
        if (failPublish) {
          throw new Error("broker offline");
        }
      },
    });
    assert((await runtime.loadFromDisk()).ok, "loads empty dirs");
    runtime.handleBridgeDevices(FLOALT_BRIDGE_PAYLOAD);

    const parsed = parseBridgeDevices(FLOALT_BRIDGE_PAYLOAD);
    assert(parsed.ok, "parsed bridge payload");
    if (!parsed.ok) return;
    const stateControl = parsed.value[0]!.controls[0]!;
    const tempControl = parsed.value[0]!.controls[2]!;
    const effectControl = parsed.value[0]!.controls[3]!;

    const stateYaml = stringifyYaml(buildCouplingMachine(stateControl));
    const tempYaml = stringifyYaml(buildCouplingMachine(tempControl));
    const effectYaml = stringifyYaml(buildCouplingMachine(effectControl));

    assert((await runtime.saveMachineYaml("coupling", "studio_light_floalt_state", stateYaml)).ok, "saved state coupling");
    assert((await runtime.saveMachineYaml("coupling", "studio_light_floalt_color_temp", tempYaml)).ok, "saved color_temp coupling");
    assert((await runtime.saveMachineYaml("coupling", "studio_light_floalt_effect", effectYaml)).ok, "saved effect coupling");
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_effect")?.sync, undefined, "write-only effect has no sync FSM");

    // 0. Toggle while device state is unknown accepts whichever real state (ON or OFF) the bulb lands in
    const unknownToggle = runtime.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" });
    assert(unknownToggle.ok && unknownToggle.value.sync?.state === "pending", "unknown toggle enters pending");
    assertEquals(unknownToggle.ok ? unknownToggle.value.sync?.pending : undefined, "TOGGLE", "unknown toggle tracks TOGGLE pending");
    runtime.handleDeviceMessage(
      "studio_light_floalt",
      new TextEncoder().encode(JSON.stringify({ state: "OFF", color_temp: 454 })),
    );
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "synced", "unknown toggle confirms even when bulb settles on OFF");

    // 1. Non-optimistic write + stale MQTT echo + real confirmation
    const setRes = runtime.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 300 });
    assert(setRes.ok, "ui:set handled");
    if (!setRes.ok) return;
    assertEquals(setRes.value.stateLabel, "ready", "coupling YAML actor itself stays minimal ready");
    assertEquals(setRes.value.sync?.state, "pending", "universal sync FSM enters pending after ui:set");
    assertEquals(setRes.value.sync?.pending, 300, "stores pending value in sync state");
    assertEquals(runtime.getDeviceStates().studio_light_floalt?.color_temp, 454, "does NOT optimistically overwrite deviceStates");

    // Partial / stale MQTT messages must not error or prematurely exit pending
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ linkquality: 80 })));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "pending", "stays pending on partial MQTT message");
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ color_temp: 454 })));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "pending", "stays pending on stale mismatching value");

    // Matching MQTT confirmation settles to synced
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ color_temp: 300 })));
    const confirmed = runtime.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(confirmed.sync?.state, "synced", "returns to synced on matching MQTT report");
    assertEquals(confirmed.sync?.pending, undefined, "clears pending on confirm");
    assertEquals(runtime.getDeviceStates().studio_light_floalt?.color_temp, 300, "deviceStates reflects confirmed value");

    // 2. Rapid toggles: explicit ON/OFF intent is idempotent and ignores intermediate replies;
    //    bare TOGGLE while pending flips pending instead of reading stale deviceStates.
    const rapidOn = runtime.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press", value: "ON" });
    assert(rapidOn.ok && rapidOn.value.sync?.state === "pending" && rapidOn.value.sync?.pending === "ON", "explicit ON enters pending(ON)");
    assertEquals(publishedPayloads.at(-1)?.payload, { state: "ON" }, "ui:press with value=ON publishes explicit ON");
    const rapidOff = runtime.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press", value: "OFF" });
    assert(rapidOff.ok && rapidOff.value.sync?.state === "pending" && rapidOff.value.sync?.pending === "OFF", "rapid OFF updates pending(OFF)");
    assertEquals(publishedPayloads.at(-1)?.payload, { state: "OFF" }, "ui:press with value=OFF publishes explicit OFF");
    // Stale ON reply from first click must NOT prematurely settle second click
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "ON" })));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "pending", "stays pending(OFF) on stale ON reply");
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "OFF" })));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "synced", "settles to synced on matching OFF reply");

    // Bare TOGGLE twice before reply flips pending ON -> OFF
    const bare1 = runtime.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" });
    assert(bare1.ok && bare1.value.sync?.pending === "ON", "first bare TOGGLE from OFF expects ON");
    const bare2 = runtime.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" });
    assert(bare2.ok && bare2.value.sync?.pending === "OFF", "second bare TOGGLE while pending(ON) flips expectation to OFF");
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "ON" })));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "pending", "first reply does not prematurely settle second TOGGLE");
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "OFF" })));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "synced", "second TOGGLE confirms on OFF");
    // Leave light ON for subsequent tests
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ state: "ON" })));

    // 3. Fast revert on zigbee2mqtt/bridge/logging error; error persists past revert badge until dismissed
    runtime.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 260 });
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "pending", "enters pending before Z2M error");
    runtime.handleBridgeLogging(
      new TextEncoder().encode(
        JSON.stringify({
          level: "error",
          message: "z2m: Publish 'set' 'color_temp' to 'studio_light_floalt' failed: 'Error: ZCL command failed (Status 'UNSUPPORTED_ATTRIBUTE')'",
        }),
      ),
    );
    const errored = runtime.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(errored.sync?.state, "reverted", "Z2M bridge error immediately transitions to reverted");
    assertEquals(errored.sync?.pending, undefined, "clears pending on Z2M error");
    assertEquals(errored.sync?.error?.code, "UNSUPPORTED_ATTRIBUTE", "classifies ZCL status code");
    assert(errored.sync?.error?.facts.includes("tried color_temp=260") === true, "records attempted value in facts");
    assertEquals(runtime.getDeviceStates().studio_light_floalt?.color_temp, 300, "confirmed device state stays intact");
    await new Promise((r) => setTimeout(r, 85));
    const afterRevertHold = runtime.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(afterRevertHold.sync?.state, "synced", "reverted badge relaxes back to synced after hold");
    assertEquals(afterRevertHold.sync?.error?.code, "UNSUPPORTED_ATTRIBUTE", "preserves failure diagnosis until dismissed");
    const dismissed = runtime.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "sync:dismiss" });
    assert(dismissed.ok && dismissed.value.sync?.error === undefined, "sync:dismiss clears persisted failure diagnosis");

    // 4. Silent drop / hardware clamping reverts after confirmDelay
    runtime.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 240 });
    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ color_temp: 250 })));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "pending", "clamped value does not match 240 yet");
    await new Promise((r) => setTimeout(r, 85));
    const timedOut = runtime.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(timedOut.sync?.state, "reverted", "times out into reverted");
    assertEquals(timedOut.sync?.pending, undefined, "clears pending on timeout");
    assertEquals(timedOut.sync?.error?.code, "NO_CONFIRMATION", "classifies timeout as NO_CONFIRMATION");
    assertEquals(runtime.getDeviceStates().studio_light_floalt?.color_temp, 250, "reconciles to actual hardware-clamped value");
    await new Promise((r) => setTimeout(r, 85));
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "synced", "timeout revert settles back to synced");

    // 5. Async MQTT publish failure immediately reverts
    failPublish = true;
    runtime.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 350 });
    await new Promise((r) => setTimeout(r, 15));
    const pubFailed = runtime.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(pubFailed.sync?.state, "reverted", "MQTT publish error reverts coupling");
    assertEquals(pubFailed.sync?.error?.code, "MQTT_ERROR", "classifies publish failure as MQTT_ERROR");
    assert(pubFailed.sync?.error?.raw.includes("broker offline") === true, "captures raw publish error");
    failPublish = false;
    await new Promise((r) => setTimeout(r, 85));
    runtime.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "sync:dismiss" });

    // 6. Trajectories publishing to the same device do not falsely put coupling into pending,
    //    and failed trajectory publishes clear onlyWhenOn dedupe so retries go through.
    assert((await runtime.saveMachineYaml("trajectory", "studio_light_floalt_evening", STUDIO_EVENING_YAML)).ok, "saved trajectory");
    assertEquals(runtime.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "synced", "trajectory publish does not mark UI coupling pending");
    const callsBeforeDedupedTick = publishCalls;
    runtime.tick();
    assertEquals(publishCalls, callsBeforeDedupedTick, "identical trajectory step stays deduped while healthy");
    // Simulate Z2M failure on trajectory device: next tick must re-publish instead of staying deduped
    runtime.handleBridgeLogging(
      new TextEncoder().encode(
        JSON.stringify({
          level: "error",
          message: "z2m: Publish 'set' 'color_temp' to 'studio_light_floalt' failed: 'Error: TIMEOUT'",
        }),
      ),
    );
    const callsBeforeRetry = publishCalls;
    runtime.tick();
    assertEquals(publishCalls, callsBeforeRetry + 1, "trajectory retries publish after bridge error clears onlyWhenOn dedupe");

    // 7. SSE /api/events streams initial state and live transitions, HTML surfaces OTA & Zigbee2MQTT link
    runtime.handleDeviceMessage(
      "studio_light_floalt",
      new TextEncoder().encode(JSON.stringify({ update: { state: "available", installed_version: 1, latest_version: 2 } })),
    );
    const app = createApp(runtime, { getBrokerState: () => "connected", zigbeeUrl: "https://zigbee.homelab.xyz" });
    const htmlPage = await (await app.request("/")).text();
    assert(htmlPage.includes("https://zigbee.homelab.xyz"), "renders Zigbee2MQTT link when configured");
    assert(htmlPage.includes("OTA available (1 -&gt; 2)"), "surfaces OTA update availability on device card");
    assert(htmlPage.includes("Raw error"), "renders collapsible raw error panel");
    assert(htmlPage.includes("streamState: 'connecting'"), "tracks browser SSE connection state");
    assert(htmlPage.includes("inFlight: 0"), "tracks overlapping requests with inFlight counter");
    assert(htmlPage.includes("phase: 'idle'"), "uses explicit idle/dragging/submitting control phases");
    const abort = new AbortController();
    const sseRes = await app.request("/api/events", { signal: abort.signal });
    assertEquals(sseRes.status, 200, "GET /api/events returns 200");
    assert(sseRes.headers.get("content-type")?.includes("text/event-stream") === true, "serves text/event-stream");
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    const readEvent = async (): Promise<Record<string, unknown>> => {
      let buf = "";
      while (!buf.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE stream closed unexpectedly");
        buf += decoder.decode(chunk.value, { stream: true });
      }
      const dataLine = buf.split("\n").find((l) => l.startsWith("data:"))!;
      return JSON.parse(dataLine.slice("data:".length).trim()) as Record<string, unknown>;
    };

    const first = await readEvent();
    const firstStates = first.deviceStates as Record<string, Record<string, unknown>>;
    assertEquals(firstStates.studio_light_floalt?.color_temp, 250, "SSE sends initial confirmed state");
    assert(typeof first.seq === "number", "SSE snapshot includes monotonic seq");

    const postRes = await app.request("/api/machines/coupling/studio_light_floalt_color_temp/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ui:set", value: 400 }),
    });
    const postBody = await postRes.json() as { readonly snapshot?: { readonly seq?: number } };
    assert(
      typeof postBody.snapshot?.seq === "number" && postBody.snapshot.seq > (first.seq as number),
      "POST /event returns atomic snapshot with higher seq",
    );
    const second = await readEvent();
    const secondMachines = second.machines as Record<string, { readonly sync?: { readonly state: string; readonly pending?: unknown } }>;
    assertEquals(secondMachines["coupling:studio_light_floalt_color_temp"]?.sync?.state, "pending", "SSE pushes pending state");
    assertEquals(secondMachines["coupling:studio_light_floalt_color_temp"]?.sync?.pending, 400, "SSE pushes pending value");
    assert((second.seq as number) > (first.seq as number), "SSE seq strictly increases on transition");

    runtime.handleDeviceMessage("studio_light_floalt", new TextEncoder().encode(JSON.stringify({ color_temp: 400 })));
    const third = await readEvent();
    const thirdMachines = third.machines as Record<string, { readonly sync?: { readonly state: string } }>;
    const thirdStates = third.deviceStates as Record<string, Record<string, unknown>>;
    assertEquals(thirdMachines["coupling:studio_light_floalt_color_temp"]?.sync?.state, "synced", "SSE pushes synced state");
    assertEquals(thirdStates.studio_light_floalt?.color_temp, 400, "SSE pushes confirmed device value");
    assert((third.seq as number) > (second.seq as number), "SSE seq strictly increases on confirmation");

    abort.abort();
    await reader.cancel();
  } finally {
    await Deno.remove(dataDir, { recursive: true });
  }
});

Deno.test("Broker lifecycle FSM enforces loading -> connecting -> subscribing -> connected and gates publish", async () => {
  const time = Evolu.testCreateTime();
  const { console: testConsole } = createBufferedConsole({ time }, { native: false });
  const subscribed: string[] = [];
  const published: { readonly topic: string; readonly payload: string }[] = [];
  let savedHandlers: BrokerTransportHandlers | undefined;
  let releaseSub: (() => void) | undefined;
  let failSub = false;
  let connectCalled = false;

  const expectReject = async (fn: () => Promise<void>, substr: string, msg: string): Promise<void> => {
    let failed = false;
    try {
      await fn();
    } catch (cause) {
      failed = true;
      const text = cause instanceof Error ? cause.message : String(cause);
      assert(text.includes(substr), `${msg}: expected "${substr}" in "${text}"`);
    }
    assert(failed, `${msg}: expected promise to reject`);
  };

  using broker = createBrokerLifecycle({
    console: testConsole,
    onMessage: (): void => undefined,
    transport: {
      connect: (handlers) => {
        connectCalled = true;
        savedHandlers = handlers;
        // Simulate loopback MQTT firing connect synchronously before connect() returns.
        handlers.onConnect();
        return {
          subscribe: async (topic: string): Promise<void> => {
            if (failSub) throw new Error("SUBACK denied");
            subscribed.push(topic);
            if (releaseSub === undefined) {
              await new Promise<void>((resolve) => {
                releaseSub = resolve;
              });
            }
          },
          publish: async (topic: string, payload: string): Promise<void> => {
            published.push({ topic, payload });
          },
        };
      },
    },
  });

  // 1. Starts in loading: cannot connect or publish yet
  assertEquals(broker.getState(), "loading", "starts in loading");
  assert(!connectCalled, "does not connect before disk load finishes");
  await expectReject(() => broker.publish("lamp", { state: "ON" }), "loading", "rejects publish while loading");

  // 2. Disk load completes -> connecting -> immediate synchronous onConnect -> subscribing
  await broker.start(async () => {
    await Promise.resolve();
  });
  assert(connectCalled, "connects after disk load");
  assertEquals(broker.getState(), "subscribing", "synchronous onConnect enters subscribing");
  await expectReject(() => broker.publish("lamp", { state: "ON" }), "subscribing", "rejects publish before SUBACK");

  // 3. Subscriptions complete -> connected -> publish succeeds
  releaseSub!();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(broker.getState(), "connected", "enters connected after all topics subscribed");
  assertEquals(subscribed, [...BROKER_TOPICS], "subscribes to all required broker topics");
  await broker.publish("lamp", { state: "ON" });
  assertEquals(published.at(-1), { topic: "zigbee2mqtt/lamp/set", payload: '{"state":"ON"}' }, "publishes when connected");

  // 4. Close -> disconnected -> publish rejected
  savedHandlers!.onClose();
  assertEquals(broker.getState(), "disconnected", "enters disconnected on close");
  await expectReject(() => broker.publish("lamp", { state: "OFF" }), "disconnected", "rejects publish while disconnected");

  // 5. Subscribe failure keeps broker disconnected instead of falsely connected
  failSub = true;
  savedHandlers!.onConnect();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(broker.getState(), "disconnected", "subscribe failure returns to disconnected");

  // 6. Clean reconnect re-subscribes all topics and returns to connected
  failSub = false;
  subscribed.length = 0;
  savedHandlers!.onConnect();
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(broker.getState(), "connected", "reconnect re-subscribes and reaches connected");
  assertEquals(subscribed, [...BROKER_TOPICS], "re-subscribes all topics on reconnect");
});
