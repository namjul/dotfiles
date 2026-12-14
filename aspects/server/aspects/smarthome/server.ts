import { Hono } from "hono";
import { html } from "hono/html";
import { connectAsync, type MqttClient } from "mqtt";
import alpineScript from "alpinejs/dist/cdn.min.js" with { type: "text" };

const BROKER_URL = Deno.env.get("MQTT_URL") ?? "mqtt://127.0.0.1:1883";
const LIGHT_TOPIC = Deno.env.get("LIGHT_TOPIC") ?? "zigbee2mqtt/studio_light_floalt";
const PORT = Number(Deno.env.get("PORT") ?? "8093");
const TIMEOUT_MS = 3000;

export interface LightState {
  readonly reachable: boolean;
  readonly state: "ON" | "OFF" | undefined;
  readonly brightness: number | undefined;
  readonly colorTemp: number | undefined;
}

const unreachable: LightState = {
  reachable: false,
  state: undefined,
  brightness: undefined,
  colorTemp: undefined,
};

const ignoreError = (): void => {
  undefined;
};

const tryConnect = async (): Promise<MqttClient | undefined> => {
  try {
    const client = await connectAsync(BROKER_URL, {
      connectTimeout: TIMEOUT_MS,
      reconnectPeriod: 0,
    });

    client.on("error", ignoreError);
    return client;
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const toLightState = (payload: Uint8Array | undefined): LightState => {
  if (payload === undefined) {
    return unreachable;
  }

  const parsed: unknown = JSON.parse(new TextDecoder().decode(payload));
  if (!isRecord(parsed)) {
    return { reachable: true, state: undefined, brightness: undefined, colorTemp: undefined };
  }

  const { state, brightness, color_temp: colorTemp } = parsed;

  return {
    reachable: true,
    state: state === "ON" || state === "OFF" ? state : undefined,
    brightness: typeof brightness === "number" ? brightness : undefined,
    colorTemp: typeof colorTemp === "number" ? colorTemp : undefined,
  };
};

const waitForMessage = async (client: MqttClient): Promise<Uint8Array | undefined> =>
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      resolve(undefined);
    }, TIMEOUT_MS);

    client.once("message", (_topic: string, message: Uint8Array) => {
      clearTimeout(timer);
      resolve(message);
    });
  });

const readLight = async (): Promise<LightState> => {
  const client = await tryConnect();
  console.log(client);
  if (client === undefined) {
    return unreachable;
  }

  try {
    await client.subscribeAsync(LIGHT_TOPIC);
    const pending = waitForMessage(client);
    await client.publishAsync(`${LIGHT_TOPIC}/get`, JSON.stringify({ state: "" }));
    return toLightState(await pending);
  } finally {
    await client.endAsync();
  }
};

const setLight = async (patch: Readonly<Record<string, string | number>>): Promise<void> => {
  const client = await tryConnect();
  if (client === undefined) {
    return;
  }

  try {
    await client.publishAsync(`${LIGHT_TOPIC}/set`, JSON.stringify(patch));
  } finally {
    await client.endAsync();
  }
};

const applyForm = async (form: FormData): Promise<void> => {
  const state = form.get("state");
  const brightness = form.get("brightness");
  const patch: Record<string, string | number> = {};

  if (state === "ON" || state === "OFF") {
    patch.state = state;
  }

  if (typeof brightness === "string" && brightness !== "") {
    patch.brightness = Number(brightness);
  }

  if (Object.keys(patch).length === 0) {
    return;
  }

  await setLight(patch);
};

const show = (value: string | number | undefined): string => (value === undefined ? "unknown" : String(value));

export interface RenderMeta {
  readonly hash: string;
  readonly deno: string;
}

let cachedHash: string | undefined;

const sourceHash = async (): Promise<string> => {
  if (cachedHash !== undefined) {
    return cachedHash;
  }

  cachedHash = await (async (): Promise<string> => {
    try {
      const bytes = await Deno.readFile(new URL(import.meta.url));
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return Array.from(new Uint8Array(digest))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
    } catch {
      return "unhashed";
    }
  })();

  return cachedHash;
};

export const renderPage = (light: LightState, meta: RenderMeta): string => {
  return String(html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>smarthome</title>
<style>
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; padding: 2rem; }
main { max-width: 32rem; margin: 0 auto; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 0.25rem 1rem; }
dt { font-weight: 600; }
dd { margin: 0; }
form { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; margin-top: 1.5rem; }
button { padding: 0.4rem 0.8rem; }
input[type="number"] { width: 5rem; margin-left: 0.5rem; }
footer { margin-top: 2rem; font-size: 0.75rem; opacity: 0.6; word-break: break-all; }
</style>
</head>
<body>
<main x-data="{
  pending: false,
  async send(form, submitter) {
    this.pending = true;
    try {
      await fetch('/light', { method: 'POST', body: new FormData(form, submitter) });
      window.location.reload();
    } catch {
      this.pending = false;
    }
  }
}">
<h1>Studio light</h1>
<dl>
<dt>Reachable</dt><dd>${light.reachable ? "yes" : "no"}</dd>
<dt>State</dt><dd>${show(light.state)}</dd>
<dt>Brightness</dt><dd>${show(light.brightness)}</dd>
<dt>Colour temperature</dt><dd>${show(light.colorTemp)}</dd>
</dl>
<form method="post" action="/light" x-on:submit.prevent="send($event.target, $event.submitter)">
<button name="state" value="ON" x-bind:disabled="pending">Turn on</button>
<button name="state" value="OFF" x-bind:disabled="pending">Turn off</button>
<label>Brightness <input type="number" name="brightness" min="1" max="254" step="1"></label>
<button name="state" value="" x-bind:disabled="pending">Set brightness</button>
</form>
<footer>${meta.hash} · deno ${meta.deno}</footer>
</main>
<script src="/alpine.js" defer></script>
</body>
</html>`);
};

const page = async (): Promise<string> =>
  renderPage(await readLight(), { hash: await sourceHash(), deno: Deno.version.deno });

export const app = new Hono();

app.post("/light", async (c) => {
  await applyForm(await c.req.formData());
  return c.redirect("/", 303);
});

app.get("/alpine.js", (c) =>
  c.body(alpineScript, 200, {
    "content-type": "text/javascript; charset=utf-8",
    "cache-control": "public, max-age=86400",
  }),
);

app.get("/version", async (c) =>
  c.json({ hash: await sourceHash(), deno: Deno.version.deno, topic: LIGHT_TOPIC }),
);

app.get("/", async (c) => c.html(await page()));

if (import.meta.main) {
  Deno.serve({ hostname: "127.0.0.1", port: PORT }, app.fetch);
}
