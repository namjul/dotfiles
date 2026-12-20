import * as Evolu from "@evolu/common";
import { machineFromJSON } from "xstate";
import {
  buildSuggestions,
  computeWorldClock,
  createApp,
  createBufferedConsole,
  createRuntime,
  evaluateCel,
  interpolateRange,
  MachineId,
  MachineKind,
  parseBridgeDevices,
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
    res.value[0]!.controls.map((c) => `${c.property}:${c.type}`),
    ["state:toggle", "brightness:slider", "color_temp:slider", "effect:select"],
    "1 parameter -> 1 control mapping",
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
    const app = createApp(restarted, { isBrokerConnected: () => true });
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
