import * as Evolu from "@evolu/common";
import { createActor, machineFromJSON } from "xstate";
import {
  applySnapshot,
  buildZigbeeDeviceUrl,
  collectFilterTokens,
  collectNewNotices,
  computeControlDisplay,
  computeToggleNext,
  createDialogMachine,
  dedupePresets,
  type EventSourceLike,
  extractMachineContextFields,
  extractMachineEventActions,
  formatControlShortLabel,
  formatCouplingBadge,
  formatHeaderStatus,
  formatSliderValue,
  formatTrajectoryStateBadge,
  groupCouplingsByDevice,
  type InitialPayload,
  inspectorDialogMachine,
  isBoilerplateDescription,
  machineAcceptsEvent,
  matchesTokenFilter,
  parseContextFieldInput,
  selectEnumControlKind,
  shouldShowSyncBadge,
  sliderMachine,
  startEventStream,
  streamMachine,
  summarizeTrajectory,
  summarizeTransitions,
  tokenizeName,
} from "./client.tsx";
import {
  type BrokerTransport,
  type BrokerTransportHandlers,
  createApp,
  createBufferedConsole,
  createEngine,
  extractContextSchema,
  type LiveStateSnapshot,
  MachineId,
  MachineKind,
  type MachineView,
  parseContextScalar,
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

const FLOALT_DEVICES_JSON = [
  { friendly_name: "Coordinator", type: "Coordinator" },
  {
    friendly_name: "studio_light_floalt",
    ieee_address: "0x804b50fffef513b2",
    type: "Router",
    software_build_id: "2.3.087",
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
        { access: 1, category: "diagnostic", label: "Action", property: "action", type: "enum", values: ["on", "off", "toggle"] },
        { access: 1, category: "diagnostic", label: "Battery", property: "battery", type: "numeric", value_min: 0, value_max: 100 },
      ],
    },
  },
];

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

interface PublishedPacket {
  readonly topic: string;
  readonly payload: Readonly<Record<string, unknown>>;
}

const createInMemoryBroker = (opts: { readonly autoConnect?: boolean | undefined } = {}) => {
  const autoConnect = opts.autoConnect ?? true;
  const subscribed: string[] = [];
  const published: PublishedPacket[] = [];
  let handlers: BrokerTransportHandlers | undefined;
  let connectCount = 0;
  let failSubscribe = false;
  let failPublish = false;
  let holdSubscribe = false;
  let releaseSubscribe: (() => void) | undefined;

  const transport: BrokerTransport = {
    connect: (h) => {
      connectCount += 1;
      handlers = h;
      if (autoConnect) {
        // Exercises synchronous loopback connect before connect() returns.
        h.onConnect();
      }
      return {
        subscribe: async (topic: string): Promise<void> => {
          if (failSubscribe) throw new Error("SUBACK denied");
          subscribed.push(topic);
          if (holdSubscribe && releaseSubscribe === undefined) {
            await new Promise<void>((resolve) => {
              releaseSubscribe = resolve;
            });
          }
        },
        publish: async (topic: string, body: string): Promise<void> => {
          if (failPublish) throw new Error("broker offline");
          published.push({ topic, payload: JSON.parse(body) as Record<string, unknown> });
        },
      };
    },
  };

  return {
    transport,
    subscribed,
    published,
    getConnectCount: (): number => connectCount,
    deliver: (topic: string, data: unknown, retained = false): void => {
      handlers?.onMessage(topic, new TextEncoder().encode(JSON.stringify(data)), retained);
    },
    triggerConnect: (): void => handlers?.onConnect(),
    triggerClose: (): void => handlers?.onClose(),
    setFailSubscribe: (v: boolean): void => {
      failSubscribe = v;
    },
    setFailPublish: (v: boolean): void => {
      failPublish = v;
    },
    setHoldSubscribe: (v: boolean): void => {
      holdSubscribe = v;
      releaseSubscribe = undefined;
    },
    releaseSub: (): void => {
      releaseSubscribe?.();
      releaseSubscribe = undefined;
    },
  };
};

Deno.test("Engine codecs, Z2M discovery, coupling suggestions, 24h trajectory, restart persistence, and HTTP interface", async () => {
  assert(MachineId.fromUnknown("studio_light").ok, "valid MachineId");
  assert(!MachineId.fromUnknown("../escape").ok, "rejects path traversal MachineId");
  assert(MachineKind.fromUnknown("coupling").ok, "valid MachineKind");
  assert(!MachineKind.fromUnknown("other").ok, "rejects unknown MachineKind");

  const dataDir = await Deno.makeTempDir({ prefix: "smarthome-engine-test-" });
  const startMillis = Evolu.Millis.orThrow(Date.parse("2026-12-20T14:00:00+01:00"));
  const time = Evolu.testCreateTime({ startAt: startMillis });
  const { console: testConsole, getLogs } = createBufferedConsole({ time }, { native: false });

  try {
    {
      const broker = createInMemoryBroker();
      using engine = createEngine({
        time,
        console: testConsole,
        getLogs,
        dataDir,
        timeZone: "Europe/Vienna",
        latitude: 48.2082,
        longitude: 16.3738,
        transport: broker.transport,
      });

      assert((await engine.start()).ok, "starts engine and loads empty dirs");
      await new Promise((r) => setTimeout(r, 10));
      assertEquals(engine.getBrokerState(), "connected", "reaches connected after startup");

      const world = engine.getWorld();
      assert(world.sunsetMinute >= 950 && world.sunsetMinute <= 975, `expected Vienna Dec sunset ~16:02, got ${world.sunset}`);

      // Deliver bridge/devices through the MQTT seam
      broker.deliver("zigbee2mqtt/bridge/devices", FLOALT_DEVICES_JSON);
      assertEquals(engine.getDevices().length, 2, "discovers non-Coordinator devices");
      assertEquals(engine.getDevices()[0]!.ieeeAddress, "0x804b50fffef513b2", "captures ieee_address");
      assertEquals(engine.getDevices()[0]!.softwareBuildId, "2.3.087", "captures software_build_id");
      assertEquals(
        engine.getDevices()[0]!.controls.map((c) => `${c.property}:${c.type}:${c.stateful ? "stateful" : "cmd"}`),
        ["state:toggle:stateful", "brightness:slider:stateful", "color_temp:slider:stateful", "effect:select:cmd"],
        "1 parameter -> 1 control mapping with stateful flag",
      );
      assertEquals(
        engine.getDevices()[1]!.inputs,
        [{ property: "action", values: ["on", "off", "toggle"] }],
        "captures read-only button input and values even when tagged diagnostic",
      );

      const suggestions = engine.listSuggestions();
      assertEquals(
        suggestions.map((s) => s.id),
        [
          "studio_light_floalt_state",
          "studio_light_floalt_brightness",
          "studio_light_floalt_color_temp",
          "studio_light_floalt_effect",
        ],
        "suggests only couplings, never trajectories",
      );

      const stateSug = suggestions.find((s) => s.id === "studio_light_floalt_state")!;
      const tempSug = suggestions.find((s) => s.id === "studio_light_floalt_color_temp")!;

      const toggleRes = await engine.saveMachineYaml("coupling", stateSug.id, stateSug.yaml);
      assert(toggleRes.ok && toggleRes.value.control?.type === "toggle", "toggle control saved");
      const sliderRes = await engine.saveMachineYaml("coupling", tempSug.id, tempSug.yaml);
      assert(sliderRes.ok && sliderRes.value.control?.type === "slider", "slider control saved");

      const remoteRes = await engine.saveMachineYaml(
        "coupling",
        "studio_switch_to_floalt",
        `id: studio_switch_to_floalt
description: Control studio_light_floalt with studio_switch
meta:
  kind: coupling
initial: ready
states:
  ready:
    on:
      mqtt:studio_switch:
        - matches:
            action: toggle
          actions:
            - type: publish
              params:
                device: studio_light_floalt
                payload:
                  state: TOGGLE
        - matches:
            action: "on"
          actions:
            - type: publish
              params:
                device: studio_light_floalt
                payload:
                  brightness_step: 40
`,
      );
      assert(remoteRes.ok, "remote button coupling saved");
      broker.deliver("zigbee2mqtt/studio_switch", { action: "toggle", battery: 47 });
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(
        broker.published.at(-1),
        { topic: "zigbee2mqtt/studio_light_floalt/set", payload: { state: "TOGGLE" } },
        "remote toggle action publishes TOGGLE",
      );
      broker.deliver("zigbee2mqtt/studio_switch", { action: "on", battery: 47 });
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(
        broker.published.at(-1),
        { topic: "zigbee2mqtt/studio_light_floalt/set", payload: { brightness_step: 40 } },
        "remote secondary action publishes brightness_step",
      );
      assert((await engine.deleteMachine("coupling", "studio_switch_to_floalt")).ok, "remote test coupling cleaned up");

      const eveningRes = await engine.saveMachineYaml("trajectory", "studio_light_floalt_evening", STUDIO_EVENING_YAML);
      assert(eveningRes.ok, "evening trajectory saved");
      if (!eveningRes.ok) return;
      assertEquals(eveningRes.value.stateLabel, "enabled.day", "starts in day at 14:00");
      assertEquals(eveningRes.value.enabled, true, "trajectory starts enabled");

      // Button coupling toggles light; slider coupling sets color_temp via CEL event.value
      assert(engine.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" }).ok, "toggle handled");
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(
        broker.published.at(-1),
        { topic: "zigbee2mqtt/studio_light_floalt/set", payload: { state: "TOGGLE" } },
        "toggle published on Z2M set topic",
      );

      assert(engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 370 }).ok, "slider handled");
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(
        broker.published.at(-1),
        { topic: "zigbee2mqtt/studio_light_floalt/set", payload: { color_temp: 370 } },
        "slider published on Z2M set topic",
      );

      // Lamp is OFF when sunset passes (14:00 -> 18:00) -> enters ramping, must NOT publish while off
      broker.published.length = 0;
      broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "OFF", color_temp: 250 });
      time.advance("4h");
      engine.tick();
      assertEquals(engine.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.ramping", "enters ramping at 18:00");
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(broker.published.length, 0, "does not publish while lamp is OFF");

      // Lamp turns ON at 18:00 -> immediately applies CEL ramp temp
      broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "ON", color_temp: 250 });
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(broker.published.length, 1, "applies ramp temp on turn-on");
      const temp18 = Number(broker.published[0]!.payload.color_temp);
      assert(temp18 > 250 && temp18 < 454, `expected intermediate temp at 18:00, got ${temp18}`);

      // Mid-transition MQTT echo should not trigger a redundant publish for the same payload
      broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "ON", color_temp: 265 });
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(broker.published.length, 1, "deduplicates MQTT echo during transition");

      // Periodic tick at 20:00 lowers color temp further (higher mired)
      time.advance("2h");
      engine.tick();
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(broker.published.length, 2, "publishes warmer step at 20:00");
      const temp20 = Number(broker.published[1]!.payload.color_temp);
      assert(temp20 > temp18 && temp20 < 454, `expected temp20 (${temp20}) > temp18 (${temp18})`);

      // Turning whole trajectory OFF stops all updates
      const disRes = engine.sendEvent("trajectory", "studio_light_floalt_evening", { type: "ui:disable" });
      assert(disRes.ok && disRes.value.stateLabel === "disabled" && disRes.value.enabled === false, "trajectory disabled");
      time.advance("1h");
      engine.tick();
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(broker.published.length, 2, "no publishes while disabled");

      // Turning whole trajectory back ON at 21:00 immediately enters ramping and applies 21:00 temp
      const enRes = engine.sendEvent("trajectory", "studio_light_floalt_evening", { type: "ui:enable" });
      assert(enRes.ok && enRes.value.stateLabel === "enabled.ramping", "re-enabled into ramping at 21:00");
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(broker.published.length, 3, "publishes 21:00 temp on re-enable");
      const temp21 = Number(broker.published[2]!.payload.color_temp);
      assert(temp21 > temp20 && temp21 < 454, `expected temp21 (${temp21}) > temp20 (${temp20})`);

      // Disabling, manually changing the lamp, and re-enabling in the same minute must re-apply temp21
      assert(engine.sendEvent("trajectory", "studio_light_floalt_evening", { type: "ui:disable" }).ok, "disables at 21:00");
      broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "ON", color_temp: 454 });
      assert(engine.sendEvent("trajectory", "studio_light_floalt_evening", { type: "ui:enable" }).ok, "re-enables in same minute");
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(broker.published.length, 4, "re-publishes same-minute temp after disable/enable");
      assertEquals(broker.published[3]!.payload.color_temp, temp21, "restores time-dictated temp21 on re-enable");

      // At 22:00 reaches lowest/warmest 454 mired and transitions to night
      time.advance("1h");
      engine.tick();
      await new Promise((r) => setTimeout(r, 5));
      assertEquals(engine.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.night", "reaches night at 22:00");
      assertEquals(broker.published.at(-1)?.payload.color_temp, 454, "reaches lowest temp (454 mired) at 22:00");

      // Next morning at 08:00 returns to day
      time.advance("10h");
      engine.tick();
      assertEquals(engine.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.day", "returns to day at 08:00");

      // Invalid YAML edit returns typed Err without disturbing running actor
      const invalidRes = await engine.saveMachineYaml("trajectory", "studio_light_floalt_evening", "not: [valid: yaml");
      assert(!invalidRes.ok && invalidRes.error.type === "InvalidMachineYaml", "invalid YAML returns InvalidMachineYaml");
      assertEquals(engine.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.day", "running actor preserved");

      // Exported MachineJSON round-trips cleanly through machineFromJSON
      const def = engine.getMachine("trajectory", "studio_light_floalt_evening")!.definition;
      const revived = machineFromJSON(def, {
        actions: { publish: (): void => undefined },
        evaluators: { cel: () => false },
      });
      assertEquals(revived.id, "studio_light_floalt_evening", "lossless machineFromJSON round-trip");
    }

    // Restart at 20:30 loads persisted YAML from disk and lands in enabled.ramping
    const restartBroker = createInMemoryBroker();
    const restartTime = Evolu.testCreateTime({ startAt: Evolu.Millis.orThrow(Date.parse("2026-12-20T20:30:00+01:00")) });
    using restarted = createEngine({
      time: restartTime,
      console: testConsole,
      getLogs,
      dataDir,
      timeZone: "Europe/Vienna",
      latitude: 48.2082,
      longitude: 16.3738,
      transport: restartBroker.transport,
    });
    assert((await restarted.start()).ok, "reloads persisted YAML on restart");
    await new Promise((r) => setTimeout(r, 10));
    restartBroker.deliver("zigbee2mqtt/bridge/devices", FLOALT_DEVICES_JSON);
    assertEquals(restarted.listMachines("coupling").length, 2, "reloaded 2 couplings from disk");
    assertEquals(restarted.getMachine("trajectory", "studio_light_floalt_evening")?.stateLabel, "enabled.ramping", "restart lands in ramping at 20:30");

    // HTTP, client bundle, & HTML shell interface checks
    const app = createApp(restarted, { zigbeeUrl: "https://zigbee.homelab.xyz" });
    const homeRes = await app.request("/");
    assertEquals(homeRes.status, 200, "GET / returns 200");
    const homeHtml = await homeRes.text();
    assert(!homeHtml.includes("<style>"), "uses Tailwind utilities instead of custom CSS block");
    assert(homeHtml.includes('<div id="root"></div>'), "shell renders client mount root");
    assert(homeHtml.includes('<script type="module" src="/client.js"></script>'), "shell loads bundled hono/jsx/dom client");
    const initialMatch = /<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/.exec(homeHtml);
    assert(initialMatch !== null, "shell embeds initial-state JSON payload");
    const initialPayload = JSON.parse(initialMatch![1]!) as InitialPayload;
    assertEquals(initialPayload.zigbeeUrl, "https://zigbee.homelab.xyz", "embeds configured Zigbee2MQTT URL");
    assertEquals(initialPayload.snapshot.trajectories[0]?.stateLabel, "enabled.ramping", "embeds active trajectory state");
    assertEquals(initialPayload.snapshot.trajectories[0]?.enabled, true, "embeds trajectory enabled flag");
    assert(
      initialPayload.snapshot.devices.some((d) => d.friendlyName === "studio_switch"),
      "embeds read-only connected button device",
    );

    assertEquals((await app.request("/tailwind.js")).status, 200, "serves vendored Tailwind browser script");
    assertEquals((await app.request("/alpine.js")).status, 404, "no longer serves Alpine script");
    const clientJsRes = await app.request("/client.js");
    assertEquals(clientJsRes.status, 200, "serves bundled Ark UI client script");
    assert(
      clientJsRes.headers.get("content-type")?.includes("text/javascript") === true,
      "serves client.js with JavaScript content-type",
    );
    const clientJsBody = await clientJsRes.text();
    assert(clientJsBody.length > 1000 && clientJsBody.includes("/api/events"), "client.js contains bundled UI app");
    assert(!clientJsBody.includes("process.env"), "client.js bundle contains no Node process.env references");

    const apiRes = await app.request("/api/machines");
    assertEquals(apiRes.status, 200, "GET /api/machines returns 200");
    const apiBody = await apiRes.json() as LiveStateSnapshot;
    assertEquals(apiBody.trajectories.length, 1, "HTTP interface exposes trajectory");
    assertEquals(apiBody.brokerState, "connected", "HTTP interface exposes brokerState");

    const logsRes = await app.request("/api/logs");
    assertEquals(logsRes.status, 200, "GET /api/logs returns 200");
    const logsBody = await logsRes.json();
    assert(Array.isArray(logsBody) && logsBody.length > 0, "buffered console populates /api/logs");

    const badPut = await app.request("/api/machines/coupling/studio_light_floalt_state", {
      method: "PUT",
      headers: { "content-type": "text/yaml" },
      body: "foo: bar",
    });
    assertEquals(badPut.status, 400, "PUT invalid machine returns 400");

    const delRes = await app.request("/api/machines/coupling/studio_light_floalt_state", { method: "DELETE" });
    assertEquals(delRes.status, 200, "DELETE removes coupling");
    const delBody = await delRes.json() as { readonly deleted: string; readonly snapshot?: LiveStateSnapshot };
    assert(delBody.snapshot !== undefined && delBody.snapshot.seq > apiBody.seq, "DELETE returns updated snapshot");
    assert(
      restarted.listSuggestions().some((s) => s.id === "studio_light_floalt_state"),
      "deleted coupling returns to suggestions",
    );

    // Schema-driven trajectory context inputs: strict scalar parsing & dynamic CEL delays
    const pomoYaml = `id: test_pomodoro
description: Pomodoro with schema-driven context
"@exprLang": cel
meta:
  kind: trajectory
context:
  focusMinutes: 25
  breakMinutes: 5
  strictMode: false
  mode: work
schemas:
  context:
    type: object
    properties:
      focusMinutes:
        type: integer
        title: Focus (min)
        minimum: 1
        maximum: 120
      breakMinutes:
        type: integer
        title: Break (min)
        minimum: 1
        maximum: 60
      strictMode:
        type: boolean
        title: Strict mode
      mode:
        type: string
        title: Mode
        enum:
          - work
          - study
delays:
  focusDelay:
    duration:
      "@expr": context.focusMinutes * 60000
  breakDelay:
    duration:
      "@expr": context.breakMinutes * 60000
initial: disabled
states:
  disabled:
    on:
      ui:enable:
        target: enabled
      ui:set:
        - matches:
            key: focusMinutes
          context:
            focusMinutes:
              "@expr": event.value
        - matches:
            key: strictMode
          context:
            strictMode:
              "@expr": event.value
        - matches:
            key: mode
          context:
            mode:
              "@expr": event.value
  enabled:
    initial: focus
    on:
      ui:disable:
        target: disabled
    states:
      focus:
        after:
          focusDelay:
            target: break
      break:
        after:
          breakDelay:
            target: focus
`;
    const pomoSave = await restarted.saveMachineYaml("trajectory", "test_pomodoro", pomoYaml);
    assert(pomoSave.ok, "saves schema-driven pomodoro trajectory");
    if (!pomoSave.ok) return;
    assertEquals(pomoSave.value.context?.focusMinutes, 25, "exposes initial context on MachineView");
    assertEquals(
      extractContextSchema(pomoSave.value.definition).map((f) => `${f.key}:${f.type}`),
      ["focusMinutes:integer", "breakMinutes:integer", "strictMode:boolean", "mode:string"],
      "extracts JSON Schema context properties",
    );

    const badFloatRes = await app.request("/api/machines/trajectory/test_pomodoro/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ui:set", key: "focusMinutes", value: "12.5" }),
    });
    assertEquals(badFloatRes.status, 400, "rejects non-integer value for integer schema field");

    const badRangeRes = await app.request("/api/machines/trajectory/test_pomodoro/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ui:set", key: "focusMinutes", value: 0 }),
    });
    assertEquals(badRangeRes.status, 400, "rejects out-of-range value below schema minimum");

    const okIntRes = await app.request("/api/machines/trajectory/test_pomodoro/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ui:set", key: "focusMinutes", value: "15" }),
    });
    assertEquals(okIntRes.status, 200, "parses integer string into integer context value");
    assertEquals(restarted.getMachine("trajectory", "test_pomodoro")?.context?.focusMinutes, 15, "updates context.focusMinutes to number 15");

    const okBoolRes = await app.request("/api/machines/trajectory/test_pomodoro/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ui:set", key: "strictMode", value: "true" }),
    });
    assertEquals(okBoolRes.status, 200, "parses boolean string into boolean");
    assertEquals(restarted.getMachine("trajectory", "test_pomodoro")?.context?.strictMode, true, "updates context.strictMode to boolean true");

    const badEnumRes = await app.request("/api/machines/trajectory/test_pomodoro/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ui:set", key: "mode", value: "nap" }),
    });
    assertEquals(badEnumRes.status, 400, "rejects string outside enum");

    const enablePomoRes = restarted.sendEvent("trajectory", "test_pomodoro", { type: "ui:enable" });
    assert(enablePomoRes.ok && enablePomoRes.value.stateLabel === "enabled.focus", "enters enabled.focus using dynamic CEL delay");
    assert((await restarted.deleteMachine("trajectory", "test_pomodoro")).ok, "cleans up test_pomodoro");
  } finally {
    await Deno.remove(dataDir, { recursive: true });
  }
});

Deno.test("Engine reconciles rapid toggles, ZCL errors, OTA facts, timeouts, dedupe recovery, and SSE snapshots", async () => {
  const dataDir = await Deno.makeTempDir({ prefix: "smarthome-reconcile-test-" });
  const time = Evolu.testCreateTime({ startAt: Evolu.Millis.orThrow(Date.parse("2026-12-20T20:00:00+01:00")) });
  const { console: testConsole, getLogs } = createBufferedConsole({ time }, { native: false });
  const broker = createInMemoryBroker();

  try {
    using engine = createEngine({
      time,
      console: testConsole,
      getLogs,
      dataDir,
      confirmDelay: "60ms",
      revertDelay: "60ms",
      transport: broker.transport,
    });
    assert((await engine.start()).ok, "starts engine");
    await new Promise((r) => setTimeout(r, 10));
    broker.deliver("zigbee2mqtt/bridge/devices", FLOALT_DEVICES_JSON);

    for (const s of engine.listSuggestions()) {
      assert((await engine.saveMachineYaml("coupling", s.id, s.yaml)).ok, `saved ${s.id}`);
    }
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_effect")?.sync, undefined, "write-only effect has no sync");

    // 1. Toggle while device state is unknown accepts whichever real state (ON or OFF) lands
    const unknownToggle = engine.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" });
    assert(unknownToggle.ok && unknownToggle.value.sync?.state === "pending" && unknownToggle.value.sync?.pending === "TOGGLE", "unknown toggle tracks TOGGLE");
    broker.deliver("zigbee2mqtt/studio_light_floalt", {
      state: "OFF",
      color_temp: 454,
      linkquality: 78,
      update: { state: "available", installed_version: 304182642, latest_version: 587757105 },
    });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "synced", "unknown toggle confirms on OFF");

    // 2. Non-optimistic slider write + stale/partial MQTT echo + real confirmation
    const setRes = engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 300 });
    assert(setRes.ok && setRes.value.sync?.state === "pending" && setRes.value.sync?.pending === 300, "enters pending(300)");
    assertEquals(engine.getDeviceStates().studio_light_floalt?.color_temp, 454, "does NOT optimistically overwrite deviceStates");

    broker.deliver("zigbee2mqtt/studio_light_floalt", { linkquality: 80 });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "pending", "stays pending on partial MQTT");
    broker.deliver("zigbee2mqtt/studio_light_floalt", { color_temp: 454 });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "pending", "stays pending on stale value");
    broker.deliver("zigbee2mqtt/studio_light_floalt", { color_temp: 300 });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "synced", "confirms on matching MQTT");
    assertEquals(engine.getDeviceStates().studio_light_floalt?.color_temp, 300, "deviceStates holds confirmed value");

    // 3. Rapid UI toggles publish explicit idempotent ON/OFF and ignore intermediate replies
    const rapidOn = engine.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press", value: "ON" });
    assert(rapidOn.ok && rapidOn.value.sync?.pending === "ON", "explicit ON enters pending(ON)");
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(broker.published.at(-1)?.payload, { state: "ON" }, "publishes explicit ON");

    const rapidOff = engine.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press", value: "OFF" });
    assert(rapidOff.ok && rapidOff.value.sync?.pending === "OFF", "rapid OFF updates pending(OFF)");
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(broker.published.at(-1)?.payload, { state: "OFF" }, "publishes explicit OFF");

    broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "ON" });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "pending", "stale ON reply does not settle pending(OFF)");
    broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "OFF" });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "synced", "matching OFF confirms");

    // Bare TOGGLE twice before reply flips pending ON -> OFF
    const bare1 = engine.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" });
    assert(bare1.ok && bare1.value.sync?.pending === "ON", "first bare TOGGLE expects ON");
    const bare2 = engine.sendEvent("coupling", "studio_light_floalt_state", { type: "ui:press" });
    assert(bare2.ok && bare2.value.sync?.pending === "OFF", "second bare TOGGLE while pending flips to OFF");
    broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "ON" });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "pending", "first reply does not settle second bare TOGGLE");
    broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "OFF" });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_state")?.sync?.state, "synced", "second bare TOGGLE settles on OFF");

    // 4. Z2M bridge/logging ZCL error classifies failure, includes OTA/state facts, persists past revert, clears on dismiss
    engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 260 });
    broker.deliver("zigbee2mqtt/bridge/logging", { level: "info", message: "Publish 'set' to 'studio_light_floalt' failed" });
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "pending", "ignores non-error bridge logs");
    broker.deliver("zigbee2mqtt/bridge/logging", {
      level: "error",
      message: "z2m: Publish 'set' 'color_temp' to 'studio_light_floalt' failed: 'Error: ZCL command failed (Status 'UNSUPPORTED_ATTRIBUTE')'",
    });
    const errored = engine.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(errored.sync?.state, "reverted", "bridge error immediately transitions to reverted");
    assertEquals(errored.sync?.error?.code, "UNSUPPORTED_ATTRIBUTE", "classifies ZCL status code");
    assert(errored.sync?.error?.facts.includes("tried color_temp=260") === true, "includes attempted value");
    assert(errored.sync?.error?.facts.includes("state=OFF") === true, "includes device state");
    assert(errored.sync?.error?.facts.some((f) => f.includes("OTA available (304182642 -> 587757105)")) === true, "includes OTA update info");
    await new Promise((r) => setTimeout(r, 85));
    const persisted = engine.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(persisted.sync?.state, "synced", "reverted pill relaxes back to synced");
    assertEquals(persisted.sync?.error?.code, "UNSUPPORTED_ATTRIBUTE", "diagnosis persists until dismissed");
    const dismissed = engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "sync:dismiss" });
    assert(dismissed.ok && dismissed.value.sync?.error === undefined, "sync:dismiss clears diagnosis");

    // 5. Silent drop / hardware clamping reverts after confirmDelay with OFF-state hint
    engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 240 });
    broker.deliver("zigbee2mqtt/studio_light_floalt", { color_temp: 250 });
    await new Promise((r) => setTimeout(r, 85));
    const timedOut = engine.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(timedOut.sync?.state, "reverted", "times out into reverted");
    assertEquals(timedOut.sync?.error?.code, "NO_CONFIRMATION", "classifies timeout as NO_CONFIRMATION");
    assert(timedOut.sync?.error?.hint.includes("while OFF") === true, "includes OFF-state hint");
    assertEquals(engine.getDeviceStates().studio_light_floalt?.color_temp, 250, "reconciles to hardware-clamped value");
    await new Promise((r) => setTimeout(r, 85));
    engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "sync:dismiss" });

    // 6. Async broker publish failure immediately reverts
    broker.setFailPublish(true);
    engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "ui:set", value: 350 });
    await new Promise((r) => setTimeout(r, 15));
    const pubFailed = engine.getMachine("coupling", "studio_light_floalt_color_temp")!;
    assertEquals(pubFailed.sync?.state, "reverted", "publish error reverts coupling");
    assertEquals(pubFailed.sync?.error?.code, "MQTT_ERROR", "classifies as MQTT_ERROR");
    broker.setFailPublish(false);
    await new Promise((r) => setTimeout(r, 85));
    engine.sendEvent("coupling", "studio_light_floalt_color_temp", { type: "sync:dismiss" });

    // 7. Trajectories isolate UI coupling sync and recover onlyWhenOn dedupe after bridge errors
    broker.deliver("zigbee2mqtt/studio_light_floalt", { state: "ON" });
    assert((await engine.saveMachineYaml("trajectory", "studio_light_floalt_evening", STUDIO_EVENING_YAML)).ok, "saved trajectory");
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(engine.getMachine("coupling", "studio_light_floalt_color_temp")?.sync?.state, "synced", "trajectory does not mark coupling pending");
    const countBeforeDedup = broker.published.length;
    engine.tick();
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(broker.published.length, countBeforeDedup, "dedupes identical trajectory step");
    broker.deliver("zigbee2mqtt/bridge/logging", {
      level: "error",
      message: "z2m: Publish 'set' 'color_temp' to 'studio_light_floalt' failed: 'Error: TIMEOUT'",
    });
    engine.tick();
    await new Promise((r) => setTimeout(r, 5));
    assertEquals(broker.published.length, countBeforeDedup + 1, "retries trajectory step after bridge error clears dedupe");

    // 8. SSE /api/events + POST /event share monotonic seq and pre-computed deviceSummaries
    const app = createApp(engine, { zigbeeUrl: "https://zigbee.homelab.xyz" });
    const htmlPage = await (await app.request("/")).text();
    const initialMatch = /<script type="application\/json" id="initial-state">([\s\S]*?)<\/script>/.exec(htmlPage);
    assert(initialMatch !== null, "embeds initial-state JSON");
    const pageInitial = JSON.parse(initialMatch![1]!) as InitialPayload;
    assertEquals(
      pageInitial.snapshot.deviceSummaries.studio_light_floalt?.otaLabel,
      "OTA available (304182642 -> 587757105)",
      "embeds OTA badge in device summary",
    );

    const abort = new AbortController();
    const sseRes = await app.request("/api/events", { signal: abort.signal });
    assertEquals(sseRes.status, 200, "GET /api/events returns 200");
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const readEvent = async (): Promise<LiveStateSnapshot> => {
      let buf = "";
      while (!buf.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE stream closed unexpectedly");
        buf += decoder.decode(chunk.value, { stream: true });
      }
      const dataLine = buf.split("\n").find((l) => l.startsWith("data:"))!;
      return JSON.parse(dataLine.slice("data:".length).trim()) as LiveStateSnapshot;
    };

    const first = await readEvent();
    const postRes = await app.request("/api/machines/coupling/studio_light_floalt_color_temp/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "ui:set", value: 400 }),
    });
    const postBody = await postRes.json() as { readonly snapshot?: LiveStateSnapshot };
    assert(postBody.snapshot !== undefined && postBody.snapshot.seq > first.seq, "POST returns snapshot with higher seq");

    const second = await readEvent();
    const secondColorTemp = second.couplings.find((m) => m.id === "studio_light_floalt_color_temp");
    assertEquals(secondColorTemp?.sync?.state, "pending", "SSE pushes pending");
    assertEquals(secondColorTemp?.sync?.pending, 400, "SSE pushes pending value");

    broker.deliver("zigbee2mqtt/studio_light_floalt", { color_temp: 400 });
    const third = await readEvent();
    assertEquals(third.deviceStates.studio_light_floalt?.color_temp, 400, "SSE pushes confirmed device value");
    assert(third.seq > second.seq, "SSE seq strictly increases");

    abort.abort();
    await reader.cancel();
  } finally {
    await Deno.remove(dataDir, { recursive: true });
  }
});

Deno.test("Engine broker lifecycle enforces loading -> connecting -> subscribing -> connected and gates publishes", async () => {
  const dataDir = await Deno.makeTempDir({ prefix: "smarthome-broker-test-" });
  const time = Evolu.testCreateTime();
  const { console: testConsole, getLogs } = createBufferedConsole({ time }, { native: false });
  const broker = createInMemoryBroker({ autoConnect: true });
  broker.setHoldSubscribe(true);

  try {
    using engine = createEngine({
      time,
      console: testConsole,
      getLogs,
      dataDir,
      confirmDelay: "60ms",
      revertDelay: "60ms",
      transport: broker.transport,
    });

    // 1. Before start(): stays in loading and does not touch transport
    assertEquals(engine.getBrokerState(), "loading", "starts in loading");
    assertEquals(broker.getConnectCount(), 0, "does not connect before start()");

    // 2. start(): loads disk, connects (synchronous onConnect), enters subscribing while SUBACK pending
    assert((await engine.start()).ok, "start succeeds");
    assertEquals(broker.getConnectCount(), 1, "connects once after disk load");
    assertEquals(engine.getBrokerState(), "subscribing", "synchronous onConnect enters subscribing");

    // 3. Publish while subscribing fails fast and reverts coupling
    broker.deliver("zigbee2mqtt/bridge/devices", FLOALT_DEVICES_JSON);
    const stateSug = engine.listSuggestions().find((s) => s.id === "studio_light_floalt_state")!;
    assert((await engine.saveMachineYaml("coupling", stateSug.id, stateSug.yaml)).ok, "saved toggle coupling");
    engine.sendEvent("coupling", stateSug.id, { type: "ui:press", value: "ON" });
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(broker.published.length, 0, "gates publish before SUBACK");
    assertEquals(engine.getMachine("coupling", stateSug.id)?.sync?.state, "reverted", "reverts coupling when broker is subscribing");
    assertEquals(engine.getMachine("coupling", stateSug.id)?.sync?.error?.code, "MQTT_ERROR", "classifies pre-connected rejection as MQTT_ERROR");

    // 4. Release SUBACK -> connected -> subscribes all 3 Z2M topics and allows publish
    broker.releaseSub();
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(engine.getBrokerState(), "connected", "enters connected after SUBACK");
    assertEquals(
      broker.subscribed,
      ["zigbee2mqtt/bridge/devices", "zigbee2mqtt/bridge/logging", "zigbee2mqtt/+"],
      "subscribes all Z2M topics",
    );
    engine.sendEvent("coupling", stateSug.id, { type: "ui:press", value: "ON" });
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(broker.published.at(-1)?.payload, { state: "ON" }, "publishes once connected");

    // 5. Close -> disconnected; failed subscribe on reconnect stays disconnected; clean reconnect recovers
    broker.triggerClose();
    assertEquals(engine.getBrokerState(), "disconnected", "enters disconnected on close");
    broker.setHoldSubscribe(false);
    broker.setFailSubscribe(true);
    broker.triggerConnect();
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(engine.getBrokerState(), "disconnected", "subscribe failure keeps broker disconnected");

    broker.setFailSubscribe(false);
    broker.subscribed.length = 0;
    broker.triggerConnect();
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(engine.getBrokerState(), "connected", "clean reconnect re-subscribes and reaches connected");
    assertEquals(broker.subscribed.length, 3, "re-subscribes all 3 Z2M topics on reconnect");
  } finally {
    await Deno.remove(dataDir, { recursive: true });
  }
});

Deno.test("Engine hydrates retained device states after SUBACK and strips retained remote actions", async () => {
  const dataDir = await Deno.makeTempDir({ prefix: "smarthome-retained-test-" });
  // 23:15 Vienna (late night / evening) so the trajectory is immediately active on boot.
  const startMillis = Evolu.Millis.orThrow(Date.parse("2026-12-31T23:15:00+01:00"));
  const time = Evolu.testCreateTime({ startAt: startMillis });
  const { console: testConsole, getLogs } = createBufferedConsole({ time }, { native: false });

  await Deno.mkdir(`${dataDir}/trajectories`, { recursive: true });
  await Deno.mkdir(`${dataDir}/couplings`, { recursive: true });
  await Deno.writeTextFile(`${dataDir}/trajectories/studio_light_floalt_evening.yaml`, STUDIO_EVENING_YAML);
  await Deno.writeTextFile(
    `${dataDir}/couplings/remote_toggle.yaml`,
    `id: remote_toggle
meta:
  kind: coupling
initial: ready
states:
  ready:
    on:
      mqtt:studio_switch:
        matches:
          action: toggle
        actions:
          - type: publish
            params:
              device: studio_light_floalt
              payload:
                state: TOGGLE
`,
  );

  const broker = createInMemoryBroker({ autoConnect: true });
  broker.setHoldSubscribe(true);

  try {
    using engine = createEngine({
      time,
      console: testConsole,
      getLogs,
      dataDir,
      confirmDelay: "60ms",
      revertDelay: "60ms",
      transport: broker.transport,
    });

    assert((await engine.start()).ok, "starts engine with persisted trajectory and remote coupling");
    assertEquals(engine.getBrokerState(), "subscribing", "pauses in subscribing while SUBACK pending");

    // Simulate Mosquitto delivering retained states right as subscriptions are acknowledged.
    broker.deliver(
      "zigbee2mqtt/studio_light_floalt",
      { state: "ON", color_temp: 336, brightness: 254 },
      true,
    );
    broker.deliver(
      "zigbee2mqtt/studio_switch",
      { action: "toggle", action_duration: 0.4, battery: 40, linkquality: 61 },
      true,
    );

    // State cache is hydrated immediately, with transient action fields stripped, without publishing before connected.
    assertEquals(engine.getDeviceStates().studio_light_floalt?.state, "ON", "caches retained light state");
    assertEquals(engine.getDeviceStates().studio_switch?.battery, 40, "keeps persistent remote fields");
    assertEquals(engine.getDeviceStates().studio_switch?.action, undefined, "strips retained action");
    assertEquals(engine.getDeviceStates().studio_switch?.action_duration, undefined, "strips retained action_*");
    assertEquals(broker.published.length, 0, "defers machine publish until connected");

    // Once SUBACK completes, queued retained state flushes to trajectories without replaying the retained button action.
    broker.releaseSub();
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(engine.getBrokerState(), "connected", "reaches connected after SUBACK");
    assertEquals(
      broker.published,
      [{ topic: "zigbee2mqtt/studio_light_floalt/set", payload: { color_temp: 454, transition: 60 } }],
      "trajectory warms ON light from retained state without re-triggering retained remote toggle",
    );

    // A live (non-retained) button press still triggers the coupling normally.
    broker.deliver("zigbee2mqtt/studio_switch", { action: "toggle", battery: 40 }, false);
    await new Promise((r) => setTimeout(r, 15));
    assertEquals(
      broker.published.at(-1),
      { topic: "zigbee2mqtt/studio_light_floalt/set", payload: { state: "TOGGLE" } },
      "live non-retained remote action still dispatches normally",
    );
  } finally {
    await Deno.remove(dataDir, { recursive: true });
  }
});

Deno.test("Client controller enforces monotonic snapshots, control display, slider/select FSMs, and formatting", () => {
  const baseSnap: LiveStateSnapshot = {
    seq: 5,
    brokerState: "connected",
    brokerConnected: true,
    world: { minute: 1200, sunsetMinute: 960, time: "20:00", sunset: "16:00", timeZone: "Europe/Vienna" },
    devices: [],
    deviceStates: { lamp: { state: "OFF", color_temp: 454 } },
    deviceSummaries: {},
    couplings: [],
    trajectories: [],
    suggestions: [],
    logs: [],
  };

  assertEquals(applySnapshot(baseSnap, { ...baseSnap, seq: 4 }).seq, 5, "ignores stale snapshot seq");
  assertEquals(applySnapshot(baseSnap, { ...baseSnap, seq: 5 }).seq, 5, "ignores duplicate snapshot seq");
  assertEquals(applySnapshot(baseSnap, undefined).seq, 5, "ignores undefined snapshot");
  assertEquals(applySnapshot(baseSnap, { ...baseSnap, seq: 6 }).seq, 6, "accepts strictly newer snapshot seq");
  const bootedSnap: LiveStateSnapshot = { ...baseSnap, bootId: "boot-a", seq: 50 };
  assertEquals(
    applySnapshot(bootedSnap, { ...bootedSnap, bootId: "boot-a", seq: 1 }).seq,
    50,
    "ignores lower seq within same server boot",
  );
  assertEquals(
    applySnapshot(bootedSnap, { ...bootedSnap, bootId: "boot-b", seq: 1 }).seq,
    1,
    "accepts lower seq when server bootId changes after restart",
  );

  assertEquals(
    formatHeaderStatus(baseSnap, "live"),
    "Europe/Vienna 20:00 · sunset 16:00 · broker connected",
    "formats live header status without stream suffix",
  );
  assertEquals(
    formatHeaderStatus(baseSnap, "connecting"),
    "Europe/Vienna 20:00 · sunset 16:00 · broker connected · live updates connecting",
    "appends connecting state when not live",
  );
  assertEquals(
    formatHeaderStatus(baseSnap, "reconnecting"),
    "Europe/Vienna 20:00 · sunset 16:00 · broker connected · live updates reconnecting",
    "appends reconnecting state when degraded",
  );

  const toggleMachine: MachineView = {
    id: MachineId.orThrow("lamp_state"),
    kind: "coupling",
    description: "Toggle lamp",
    stateValue: "ready",
    stateLabel: "ready",
    context: undefined,
    sync: { state: "pending", pending: "ON", error: undefined },
    enabled: undefined,
    control: { type: "toggle", device: "lamp", property: "state", event: "ui:press", label: "Lamp state", stateful: true },
    definition: { id: "lamp_state", initial: "ready", states: { ready: { on: { "ui:press": { actions: [{ type: "publish" }] } } } } },
    yaml: "",
  };
  assertEquals(computeControlDisplay(toggleMachine, baseSnap.deviceStates.lamp), "ON", "prefers pending value while pending");
  assertEquals(formatCouplingBadge(toggleMachine), "pending", "omits ready prefix on coupling badge");
  assertEquals(
    formatCouplingBadge({ ...toggleMachine, stateLabel: "active" }),
    "active · pending",
    "combines non-ready stateLabel with sync state",
  );
  assertEquals(
    computeControlDisplay({ ...toggleMachine, sync: { state: "synced", pending: undefined, error: undefined } }, baseSnap.deviceStates.lamp),
    "OFF",
    "falls back to confirmed device state when synced",
  );
  assertEquals(computeToggleNext("ON"), "OFF", "toggle next from ON is OFF");
  assertEquals(computeToggleNext("OFF"), "ON", "toggle next from OFF is ON");
  assertEquals(computeToggleNext("TOGGLE"), undefined, "toggle next from unknown/TOGGLE is undefined");

  // XState client sliderMachine: idle -> dragging -> submitting -> idle, cancel only from dragging
  const sliderActor = createActor(sliderMachine).start();
  assertEquals(sliderActor.getSnapshot().value, "idle", "slider starts idle");
  sliderActor.send({ type: "input", value: 300 });
  assertEquals(sliderActor.getSnapshot().value, "dragging", "slider enters dragging on input");
  assertEquals(sliderActor.getSnapshot().context.draft, 300, "slider stores drag draft");
  sliderActor.send({ type: "commit", value: 320 });
  assertEquals(sliderActor.getSnapshot().value, "submitting", "slider enters submitting on commit");
  assertEquals(sliderActor.getSnapshot().context.draft, 320, "slider stores commit draft");
  sliderActor.send({ type: "cancel" });
  assertEquals(sliderActor.getSnapshot().value, "submitting", "cancel does not abort submitting");
  sliderActor.send({ type: "settled" });
  assertEquals(sliderActor.getSnapshot().value, "idle", "slider returns to idle when settled");
  sliderActor.send({ type: "input", value: 280 });
  sliderActor.send({ type: "cancel" });
  assertEquals(sliderActor.getSnapshot().value, "idle", "cancel from dragging returns to idle");
  sliderActor.stop();

  // XState client streamMachine: connecting -> live <-> reconnecting
  const streamActor = createActor(streamMachine).start();
  assertEquals(streamActor.getSnapshot().value, "connecting", "stream starts connecting");
  streamActor.send({ type: "stream:open" });
  assertEquals(streamActor.getSnapshot().value, "live", "stream enters live on open");
  streamActor.send({ type: "stream:error" });
  assertEquals(streamActor.getSnapshot().value, "reconnecting", "stream enters reconnecting on error");
  streamActor.send({ type: "stream:message" });
  assertEquals(streamActor.getSnapshot().value, "live", "stream recovers to live on message");
  streamActor.stop();

  // startEventStream: backoff on CLOSED/error, ping resets watchdog, wake reconnects stale mobile tabs
  interface FakeSource extends EventSourceLike {
    readyState: number;
    closed: boolean;
    emit: (type: string, data?: string) => void;
  }
  interface ScheduledTimer {
    readonly id: number;
    readonly ms: number;
    readonly fn: () => void;
    cancelled: boolean;
  }
  const sources: FakeSource[] = [];
  const timers: ScheduledTimer[] = [];
  const events: string[] = [];
  let fakeNow = 10_000;
  let nextTimerId = 1;

  const createFakeSource = (): FakeSource => {
    const listeners = new Map<string, Array<(ev: Event) => void>>();
    const src: FakeSource = {
      readyState: 0,
      closed: false,
      addEventListener: (type, listener) => {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      close: () => {
        src.closed = true;
        src.readyState = 2;
      },
      emit: (type, data) => {
        const ev = data !== undefined ? new MessageEvent(type, { data }) : new Event(type);
        for (const fn of listeners.get(type) ?? []) fn(ev);
      },
    };
    sources.push(src);
    return src;
  };

  const latestActiveTimer = (ms: number): ScheduledTimer | undefined =>
    [...timers].reverse().find((t) => !t.cancelled && t.ms === ms);

  const ctrl = startEventStream({
    url: "/api/events",
    createSource: createFakeSource,
    setTimer: (fn, ms) => {
      const entry: ScheduledTimer = { id: nextTimerId++, ms, fn, cancelled: false };
      timers.push(entry);
      return entry;
    },
    clearTimer: (handle) => {
      (handle as ScheduledTimer).cancelled = true;
    },
    now: () => fakeNow,
    retryBaseMs: 1_000,
    retryMaxMs: 4_000,
    staleMs: 45_000,
    wakeStaleMs: 35_000,
    onOpen: () => events.push("open"),
    onError: () => events.push("error"),
    onMessage: (data) => events.push(`msg:${data}`),
  });

  assertEquals(sources.length, 1, "opens initial EventSource immediately");
  sources[0]!.readyState = 2;
  sources[0]!.emit("error");
  assertEquals(sources[0]!.closed, true, "closes failed EventSource even if already CLOSED");
  assertEquals(events.at(-1), "error", "notifies onError");
  const retry1 = latestActiveTimer(1_000);
  assert(retry1 !== undefined, "schedules first retry at base backoff 1000ms");
  retry1!.fn();
  assertEquals(sources.length, 2, "opens second EventSource after first backoff");

  sources[1]!.emit("error");
  const retry2 = latestActiveTimer(2_000);
  assert(retry2 !== undefined, "doubles backoff on consecutive error (2000ms)");
  retry2!.fn();
  assertEquals(sources.length, 3, "opens third EventSource after second backoff");

  sources[2]!.readyState = 1;
  sources[2]!.emit("open");
  sources[2]!.emit("state", '{"seq":1}');
  assertEquals(events.slice(-2), ["open", "msg:{\"seq\":1}"], "delivers open and state events");

  // Wake while live and fresh is a no-op
  fakeNow += 10_000;
  ctrl.wake();
  assertEquals(sources.length, 3, "wake ignores fresh open stream");

  // Ping refreshes activity timestamp
  fakeNow += 20_000;
  sources[2]!.emit("ping");
  fakeNow += 20_000;
  ctrl.wake();
  assertEquals(sources.length, 3, "ping keeps stream fresh across wake");

  // Wake after long mobile background pause reconnects stale zombie socket immediately
  fakeNow += 40_000;
  ctrl.wake();
  assertEquals(sources.length, 4, "wake reconnects socket silent past wakeStaleMs");
  assertEquals(sources[2]!.closed, true, "closes zombie EventSource on wake reconnect");

  // Stale watchdog tears down silent socket and reconnects
  const watchdog = latestActiveTimer(45_000);
  assert(watchdog !== undefined, "arms stale watchdog timer");
  watchdog!.fn();
  assertEquals(sources.length, 5, "watchdog opens replacement EventSource");
  assertEquals(sources[3]!.closed, true, "watchdog closes stalled EventSource");

  // reconnectNow cancels pending backoff and opens immediately
  sources[4]!.emit("error");
  assert(latestActiveTimer(1_000) !== undefined, "backoff reset to 1000ms after prior open");
  ctrl.reconnectNow();
  assertEquals(sources.length, 6, "reconnectNow opens fresh EventSource immediately");

  // dispose cleans up and ignores late events
  const eventsBeforeDispose = events.length;
  ctrl.dispose();
  assertEquals(sources[5]!.closed, true, "dispose closes active EventSource");
  sources[5]!.emit("state", '{"seq":99}');
  assertEquals(events.length, eventsBeforeDispose, "ignores events after dispose");

  // XState client inspectorDialogMachine: closed -> viewing -> confirmingRemove -> removing -> closed
  const inspActor = createActor(inspectorDialogMachine).start();
  assertEquals(inspActor.getSnapshot().value, "closed", "inspector starts closed");
  inspActor.send({ type: "open" });
  assertEquals(inspActor.getSnapshot().value, "viewing", "inspector enters viewing");
  inspActor.send({ type: "remove:request" });
  assertEquals(inspActor.getSnapshot().value, "confirmingRemove", "enters inline remove confirmation");
  inspActor.send({ type: "remove:confirm" });
  assertEquals(inspActor.getSnapshot().value, "removing", "enters removing");
  inspActor.send({ type: "remove:fail", message: "disk busy" });
  assertEquals(inspActor.getSnapshot().value, "confirmingRemove", "returns to confirmingRemove on failure");
  assertEquals(inspActor.getSnapshot().context.removeError, "disk busy", "records remove error");
  inspActor.send({ type: "close" });
  assertEquals(inspActor.getSnapshot().value, "closed", "close resets dialog state");
  assertEquals(inspActor.getSnapshot().context.removeError, "", "close clears stale remove error");
  inspActor.stop();

  // XState client createDialogMachine: closed -> editing -> submitting -> closed
  const createActorInst = createActor(createDialogMachine).start();
  assertEquals(createActorInst.getSnapshot().value, "closed", "create dialog starts closed");
  createActorInst.send({ type: "open", kind: "coupling" });
  assertEquals(createActorInst.getSnapshot().value, "editing", "opens into editing");
  assertEquals(createActorInst.getSnapshot().context.kind, "coupling", "opens with requested kind");
  assertEquals(createActorInst.getSnapshot().context.id, "", "starts with empty id");
  createActorInst.send({ type: "editId", value: "my_machine" });
  createActorInst.send({ type: "setKind", kind: "trajectory" });
  assertEquals(createActorInst.getSnapshot().context.kind, "trajectory", "switches kind");
  assertEquals(createActorInst.getSnapshot().context.id, "my_machine", "preserves entered id across kind switch");
  createActorInst.send({ type: "submit" });
  assertEquals(createActorInst.getSnapshot().value, "submitting", "enters submitting");
  createActorInst.send({ type: "submit:fail", message: "bad yaml" });
  assertEquals(createActorInst.getSnapshot().value, "editing", "returns to editing on validation error");
  assertEquals(createActorInst.getSnapshot().context.error, "bad yaml", "surfaces validation error");
  createActorInst.send({ type: "submit" });
  createActorInst.send({ type: "submit:ok" });
  assertEquals(createActorInst.getSnapshot().value, "closed", "closes cleanly on submit:ok");
  createActorInst.send({ type: "open", kind: "trajectory" });
  assertEquals(createActorInst.getSnapshot().context.kind, "trajectory", "opens blank trajectory dialog directly");
  assertEquals(createActorInst.getSnapshot().context.id, "", "resets id on reopen");
  createActorInst.stop();

  // Enum control kind: <= 5 options use SegmentGroup, > 5 use Select
  assertEquals(selectEnumControlKind(["blink", "breathe", "okay"]), "segment", "short enum uses SegmentGroup");
  assertEquals(selectEnumControlKind(["a", "b", "c", "d", "e"]), "segment", "5 values use SegmentGroup");
  assertEquals(selectEnumControlKind(["a", "b", "c", "d", "e", "f"]), "select", "6+ values use Select");
  assertEquals(selectEnumControlKind([]), "select", "empty enum falls back to Select");

  // Toast notice diffing: emits once per new coupling error or broker state change, never duplicates
  const erroredMachine: MachineView = {
    ...toggleMachine,
    sync: {
      state: "reverted",
      pending: undefined,
      error: {
        code: "UNSUPPORTED_ATTRIBUTE",
        summary: "Attribute not supported by firmware",
        hint: "Check OTA updates",
        attempted: "ON",
        confirmed: "OFF",
        facts: ["tried state=ON"],
        raw: "ZCL error",
      },
    },
  };
  const snapWithErr: LiveStateSnapshot = { ...baseSnap, seq: 6, couplings: [erroredMachine] };
  const firstNotices = collectNewNotices(baseSnap, snapWithErr);
  assertEquals(firstNotices.length, 1, "emits toast notice on new coupling error");
  assertEquals(firstNotices[0]?.type, "error", "coupling error toast has error type");
  assertEquals(
    collectNewNotices(snapWithErr, { ...snapWithErr, seq: 7 }).length,
    0,
    "does not duplicate toast on subsequent SSE ticks with same error",
  );
  const disconnectedNotices = collectNewNotices(
    baseSnap,
    { ...baseSnap, seq: 6, brokerState: "disconnected", brokerConnected: false },
  );
  assertEquals(disconnectedNotices.length, 1, "emits toast notice on broker disconnect");
  assertEquals(disconnectedNotices[0]?.title, "MQTT broker disconnected", "broker disconnect toast title");

  assertEquals(
    summarizeTransitions(toggleMachine.definition.states!.ready!),
    ["ui:press -> (publish)"],
    "summarizes action-only transitions",
  );

  // Device grouping, preset deduplication, percentage brightness, boilerplate & quiet-status filtering
  const brightnessMachine: MachineView = {
    ...toggleMachine,
    id: MachineId.orThrow("studio_light_floalt_brightness"),
    description: "Control studio_light_floalt brightness",
    sync: { state: "synced", pending: undefined, error: undefined },
    control: { type: "slider", device: "studio_light_floalt", property: "brightness", event: "ui:set", label: "Studio Light Floalt brightness", min: 0, max: 254, stateful: true },
  };
  const colorTempMachine: MachineView = {
    ...toggleMachine,
    id: MachineId.orThrow("studio_light_floalt_color_temp"),
    description: "Control studio_light_floalt color_temp",
    sync: { state: "synced", pending: undefined, error: undefined },
    control: { type: "slider", device: "studio_light_floalt", property: "color_temp", event: "ui:set", label: "Studio Light Floalt color temp", min: 250, max: 454, unit: "mired", stateful: true },
  };
  const effectMachine: MachineView = {
    ...toggleMachine,
    id: MachineId.orThrow("studio_light_floalt_effect"),
    description: "Control studio_light_floalt effect",
    sync: undefined,
    control: { type: "select", device: "studio_light_floalt", property: "effect", event: "ui:set", label: "Studio Light Floalt effect", values: ["blink", "breathe", "okay"], stateful: false },
  };
  const stateMachine: MachineView = {
    ...toggleMachine,
    id: MachineId.orThrow("studio_light_floalt_state"),
    description: "Toggle studio_light_floalt state",
    sync: { state: "synced", pending: undefined, error: undefined },
    control: { type: "toggle", device: "studio_light_floalt", property: "state", event: "ui:press", label: "Studio Light Floalt state", stateful: true },
  };
  const customUngrouped: MachineView = { ...toggleMachine, id: MachineId.orThrow("custom_raw"), control: undefined };

  const grouped = groupCouplingsByDevice([effectMachine, colorTempMachine, stateMachine, brightnessMachine, customUngrouped]);
  assertEquals(grouped.groups.length, 1, "groups 4 device couplings into 1 device card");
  assertEquals(grouped.groups[0]?.title, "Studio Light Floalt", "humanizes device title");
  assertEquals(grouped.groups[0]?.power?.id, "studio_light_floalt_state", "promotes state toggle to device header");
  assertEquals(
    grouped.groups[0]?.primary.map((m) => m.control?.property),
    ["brightness", "color_temp"],
    "orders primary controls brightness then color_temp",
  );
  assertEquals(grouped.groups[0]?.secondary.map((m) => m.control?.property), ["effect"], "separates write-only commands into secondary");
  assertEquals(grouped.ungrouped.map((m) => m.id), ["custom_raw"], "preserves ungrouped custom couplings");

  assertEquals(
    dedupePresets([
      { name: "coolest", value: 250 },
      { name: "cool", value: 250 },
      { name: "neutral", value: 370 },
      { name: "warm", value: 454 },
      { name: "warmest", value: 454 },
    ]),
    [
      { name: "cool", value: 250 },
      { name: "neutral", value: 370 },
      { name: "warm", value: 454 },
    ],
    "dedupes colliding preset values keeping shorter name",
  );
  assertEquals(formatSliderValue(brightnessMachine.control!, 0), "0%", "formats brightness 0 as 0%");
  assertEquals(formatSliderValue(brightnessMachine.control!, 127), "50%", "formats brightness 127 as 50%");
  assertEquals(formatSliderValue(brightnessMachine.control!, 254), "100%", "formats brightness 254 as 100%");
  assertEquals(formatSliderValue(colorTempMachine.control!, 454), "454 mired", "formats non-brightness slider with unit");
  assertEquals(formatControlShortLabel(colorTempMachine.control!), "Color temp", "strips repeated device prefix from control label");
  assertEquals(isBoilerplateDescription(brightnessMachine), true, "detects auto-generated Control description");
  assertEquals(isBoilerplateDescription(stateMachine), true, "detects auto-generated Toggle description");
  assertEquals(isBoilerplateDescription({ ...brightnessMachine, description: "Desk lamp dimmer" }), false, "preserves custom description");
  assertEquals(shouldShowSyncBadge(brightnessMachine), false, "hides synced badge in steady state");
  assertEquals(shouldShowSyncBadge(effectMachine), false, "hides ready badge in steady state");
  assertEquals(shouldShowSyncBadge(toggleMachine), true, "shows pending badge");
  assertEquals(shouldShowSyncBadge(erroredMachine), true, "shows reverted badge");
  assertEquals(
    buildZigbeeDeviceUrl("https://zigbee.homelab.xyz/", "0x804b50fffef513b2", "exposes"),
    "https://zigbee.homelab.xyz/#/device/0/0x804b50fffef513b2/exposes",
    "builds Windfront device exposes deep link",
  );
  assertEquals(
    buildZigbeeDeviceUrl("https://zigbee.homelab.xyz", "0x804b50fffef513b2", "info"),
    "https://zigbee.homelab.xyz/#/device/0/0x804b50fffef513b2/info",
    "builds Windfront device info deep link",
  );
  assertEquals(
    buildZigbeeDeviceUrl("https://zigbee.homelab.xyz/", undefined, "info"),
    "https://zigbee.homelab.xyz",
    "falls back to Z2M root when ieeeAddress is absent",
  );
  assertEquals(buildZigbeeDeviceUrl("", "0x804b50fffef513b2"), "", "returns empty string when ZIGBEE_URL unset");

  // Tokenization and flat token filtering
  assertEquals(
    tokenizeName("Studio-Remote_Desk to 0xccccccfffe8a7d5f 1"),
    ["studio", "remote", "desk"],
    "splits underscores/hyphens/spaces, lowercases, drops connectors, digits, and hex IEEE addresses",
  );
  assertEquals(
    collectFilterTokens([
      "studio_light_floalt",
      "studio_remote_desk",
      "studio_remote_door",
      "bedroom_light_lamp",
    ]),
    ["studio", "light", "remote", "bedroom", "desk", "door", "floalt", "lamp"],
    "ranks shared room/role tokens by frequency then alphabetically",
  );
  assertEquals(
    matchesTokenFilter("studio_remote_desk", "TRADFRI remote control", "", ["studio", "remote"]),
    true,
    "ANDs selected token chips against name tokens",
  );
  assertEquals(
    matchesTokenFilter("studio_light_floalt", "FLOALT light panel", "", ["studio", "remote"]),
    false,
    "rejects item missing any selected token chip",
  );
  assertEquals(
    matchesTokenFilter("studio_remote_desk", "TRADFRI remote control", "tradfri de", ["studio"]),
    true,
    "combines chip AND with substring query across name and description",
  );
  assertEquals(
    matchesTokenFilter("0xccccccfffe8a7d5f", "TRADFRI remote control", "0xccc", []),
    true,
    "allows free-text search on raw IEEE addresses",
  );

  // Client schema extraction, ui:set detection, and scalar parsing
  const schemaDef = {
    id: "pomo",
    initial: "disabled",
    schemas: {
      context: {
        type: "object",
        properties: {
          focusMinutes: { type: "integer", title: "Focus (min)", minimum: 1, maximum: 120 },
          gain: { type: "number", minimum: 0, maximum: 1 },
          strict: { type: "boolean" },
          mode: { type: "string", enum: ["work", "study"] },
        },
      },
    },
    states: {
      disabled: { on: { "ui:set": { context: {} } } },
    },
  };
  const clientFields = extractMachineContextFields(schemaDef);
  assertEquals(clientFields.map((f) => f.key), ["focusMinutes", "gain", "strict", "mode"], "extracts schema fields on client");
  assertEquals(machineAcceptsEvent(schemaDef, "ui:set"), true, "detects ui:set handler in nested states");
  assertEquals(machineAcceptsEvent(toggleMachine.definition, "ui:set"), false, "returns false when ui:set absent");
  assertEquals(parseContextFieldInput(clientFields[0]!, "30"), { ok: true, value: 30 }, "parses integer input");
  assertEquals(parseContextFieldInput(clientFields[0]!, "30.5").ok, false, "rejects float for integer input");
  assertEquals(parseContextFieldInput(clientFields[1]!, "0.75"), { ok: true, value: 0.75 }, "parses float number input");
  assertEquals(parseContextFieldInput(clientFields[2]!, true), { ok: true, value: true }, "parses boolean input");
  assertEquals(parseContextFieldInput(clientFields[3]!, "study"), { ok: true, value: "study" }, "parses enum string input");
  assertEquals(parseContextFieldInput(clientFields[3]!, "invalid").ok, false, "rejects invalid enum string");
  assertEquals(parseContextScalar(clientFields[0]!, "45"), { ok: true, value: 45 }, "server parseContextScalar parses integer string");

  const eventSchemaDef = {
    id: "remote",
    initial: "both",
    schemas: {
      events: {
        "ui:toggle": { title: "Toggle" },
        "ui:focus": { title: "Focus" },
        "ui:relax": {},
        "ui:set": { title: "Ignored reserved" },
        "ui:unhandled": { title: "Ignored unhandled" },
        "mqtt:remote": { title: "Ignored non-ui" },
      },
    },
    states: {
      both: {
        on: {
          "ui:toggle": { actions: [] },
          "ui:focus": { actions: [] },
          "ui:relax": { actions: [] },
          "ui:set": { context: {} },
        },
      },
    },
  };
  assertEquals(
    extractMachineEventActions(eventSchemaDef),
    [
      { type: "ui:toggle", label: "Toggle" },
      { type: "ui:focus", label: "Focus" },
      { type: "ui:relax", label: "Relax" },
    ],
    "extracts handled non-reserved ui:* events from schemas.events with title fallback",
  );

  // Trajectory readability summaries (devices, phases, time guards, dynamic delays, publish effects, plumbing filter)
  const testWorld = { minute: 1000, sunsetMinute: 972, time: "16:40", sunset: "16:12", timeZone: "Europe/Vienna" };
  assertEquals(
    formatTrajectoryStateBadge({ enabled: true, stateLabel: "enabled.ramping" }),
    "ramping",
    "strips enabled. prefix for active trajectory badge",
  );
  assertEquals(
    formatTrajectoryStateBadge({ enabled: false, stateLabel: "disabled" }),
    "disabled",
    "keeps disabled badge when trajectory is off",
  );

  const eveningSummary = summarizeTrajectory(
    {
      id: "apartment_evening",
      initial: "enabled",
      states: {
        disabled: { on: { "ui:enable": { target: "enabled" } } },
        enabled: {
          initial: "deciding",
          on: { "ui:disable": { target: "disabled" }, "ui:set": { context: {} } },
          states: {
            deciding: {
              always: [
                { guard: { "@expr": "world.minute >= world.sunsetMinute && world.minute < 1320" }, target: "ramping" },
                { guard: { "@expr": "world.minute >= 1380 || world.minute < 420" }, target: "late_night" },
                { target: "day" },
              ],
            },
            day: {
              on: {
                "world:tick": { guard: { "@expr": "event.minute >= event.sunsetMinute && event.minute < 1320" }, target: "ramping" },
              },
            },
            ramping: {
              entry: [
                {
                  type: "publish",
                  params: {
                    device: "studio_light_ceiling",
                    onlyWhenOn: true,
                    property: "color_temp",
                    value: { "@expr": "ramp(250, 454, world.sunsetMinute, 1320)" },
                  },
                },
                {
                  type: "publish",
                  params: {
                    device: "main_light_ceiling_east",
                    onlyWhenOn: true,
                    property: "color_temp",
                    value: { "@expr": "ramp(250, 454, world.sunsetMinute, 1320)" },
                  },
                },
              ],
            },
            late_night: {
              entry: [
                {
                  type: "publish",
                  params: {
                    device: "studio_light_ceiling",
                    onlyWhenOn: true,
                    payload: {
                      color_temp: 454,
                      brightness: {
                        "@expr":
                          '("studio_light_ceiling" in devices && devices.studio_light_ceiling.brightness < context.lateNightMaxBrightness) ? devices.studio_light_ceiling.brightness : context.lateNightMaxBrightness',
                      },
                      transition: 15,
                    },
                  },
                },
              ],
              on: {
                "world:tick": { guard: { "@expr": "event.minute >= 420 && event.minute < event.sunsetMinute" }, target: "day" },
              },
            },
          },
        },
      },
    },
    { enabled: "ramping" },
    { lateNightMaxBrightness: 50 },
    testWorld,
  );
  assertEquals(
    eveningSummary.devices,
    ["studio_light_ceiling", "main_light_ceiling_east"],
    "collects unique publish target devices",
  );
  assertEquals(
    eveningSummary.phases,
    [
      { name: "day", active: false, window: "07:00–sunset (16:12)", effects: [] },
      { name: "ramping", active: true, window: "sunset (16:12)–22:00", effects: ["color_temp 250 -> 454 (when on)"] },
      { name: "late_night", active: false, window: "23:00–07:00", effects: ["color_temp 454 · brightness <= 50 (when on)"] },
    ],
    "hides deciding router, deduplicates identical device effects, formats time windows and cap expressions",
  );
  assertEquals(
    eveningSummary.visual,
    {
      kind: "timeline24h",
      segments: [
        { phase: "late_night", active: false, startMinute: 0, endMinute: 420 },
        { phase: "day", active: false, startMinute: 420, endMinute: 972 },
        { phase: "ramping", active: true, startMinute: 972, endMinute: 1320 },
        { phase: "late_night", active: false, startMinute: 1380, endMinute: 1440 },
      ],
      nowMinute: 1000,
      sunsetMinute: 972,
      sunsetLabel: "16:12",
    },
    "derives 24h timeline bar with split overnight wrap segments and sunset/now markers",
  );

  const sunsetSummary = summarizeTrajectory(
    {
      id: "main_ceiling_sunset_effect",
      initial: "enabled",
      states: {
        disabled: { on: { "ui:enable": { target: "enabled" } } },
        enabled: {
          initial: "deciding",
          states: {
            deciding: {
              always: [
                { guard: { "@expr": "world.minute < world.sunsetMinute" }, target: "before_sunset" },
                { target: "after_sunset" },
              ],
            },
            before_sunset: {
              on: {
                "world:tick": {
                  guard: { "@expr": "event.minute >= event.sunsetMinute" },
                  target: "after_sunset",
                  actions: [
                    { type: "publish", params: { device: "main_light_ceiling_east", payload: { state: "ON" } } },
                    { type: "publish", params: { device: "main_light_ceiling_east", property: "effect", value: { "@expr": "context.effect" } } },
                  ],
                },
              },
            },
            after_sunset: {
              on: {
                "world:tick": { guard: { "@expr": "event.minute < world.sunsetMinute" }, target: "before_sunset" },
              },
            },
          },
        },
      },
    },
    { enabled: "before_sunset" },
    { effect: "breathe" },
    testWorld,
  );
  assertEquals(
    sunsetSummary.phases,
    [
      { name: "before_sunset", active: true, window: "before sunset (16:12)", effects: ["at sunset (16:12): state ON · effect breathe"] },
      { name: "after_sunset", active: false, window: "from sunset (16:12)", effects: [] },
    ],
    "summarizes sunset transition actions and guards",
  );
  assertEquals(
    sunsetSummary.visual,
    {
      kind: "timeline24h",
      segments: [
        { phase: "before_sunset", active: true, startMinute: 0, endMinute: 972 },
        { phase: "after_sunset", active: false, startMinute: 972, endMinute: 1440 },
      ],
      nowMinute: 1000,
      sunsetMinute: 972,
      sunsetLabel: "16:12",
    },
    "derives 24h timeline bar for single-threshold sunset trajectory",
  );

  const pomoSummary = summarizeTrajectory(
    {
      id: "main_ceiling_pomodoro",
      delays: {
        focusDelay: { duration: { "@expr": "context.focusMinutes * 60000" } },
        breakDelay: { duration: { "@expr": "context.breakMinutes * 60000" } },
      },
      initial: "disabled",
      states: {
        disabled: { on: { "ui:enable": { target: "enabled" } } },
        enabled: {
          initial: "focus",
          states: {
            focus: {
              entry: [{ type: "publish", params: { device: "main_light_ceiling_east", payload: { state: "ON", color_temp: 250 } } }],
              after: { focusDelay: { target: "break" } },
            },
            break: {
              entry: [{ type: "publish", params: { device: "main_light_ceiling_east", payload: { state: "ON", color_temp: 454 } } }],
              after: { breakDelay: { target: "focus" } },
            },
          },
        },
      },
    },
    "disabled",
    { focusMinutes: 25, breakMinutes: 5 },
    testWorld,
  );
  assertEquals(
    pomoSummary.phases,
    [
      { name: "focus", active: false, window: "25m -> break", effects: ["state ON · color_temp 250"] },
      { name: "break", active: false, window: "5m -> focus", effects: ["state ON · color_temp 454"] },
    ],
    "resolves dynamic delay durations from context",
  );
  assertEquals(
    pomoSummary.visual,
    {
      kind: "cycle",
      segments: [
        { phase: "focus", active: false, durationMs: 1_500_000, label: "25m" },
        { phase: "break", active: false, durationMs: 300_000, label: "5m" },
      ],
      totalMs: 1_800_000,
    },
    "derives proportional cycle bar from dynamic after delays",
  );

  const sensorSummary = summarizeTrajectory(
    {
      id: "motion_light",
      initial: "enabled",
      states: {
        disabled: { on: { "ui:enable": { target: "enabled" } } },
        enabled: {
          initial: "idle",
          states: {
            idle: { on: { "mqtt:motion": { target: "lit" } } },
            lit: { on: { "mqtt:motion": { target: "idle" } } },
          },
        },
      },
    },
    { enabled: "idle" },
    undefined,
    testWorld,
  );
  assertEquals(sensorSummary.visual, undefined, "omits timeline/cycle bar for event-driven trajectories");

  assertEquals(
    summarizeTransitions(
      {
        on: {
          "ui:disable": { target: "disabled" },
          "ui:set": { context: {} },
          "world:tick": { target: "evening" },
        },
      },
      { hideUiPlumbing: true },
    ),
    ["world:tick -> evening"],
    "filters ui:* plumbing transitions when hideUiPlumbing is enabled",
  );
});
