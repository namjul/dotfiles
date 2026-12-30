# Smarthome (homelab)

Runs [Zigbee2MQTT](https://www.zigbee2mqtt.io/) and [Eclipse Mosquitto](https://mosquitto.org/) in Docker for managing Zigbee devices. Host data lives under **`$XDG_DATA_HOME/smarthome/zigbee2mqtt`** (configuration, paired device database, state) and **`$XDG_DATA_HOME/smarthome/mosquitto/data`** (retained MQTT state). Caddy serves the Zigbee2MQTT web UI at **`https://zigbee.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. Zigbee2MQTT listens locally on `127.0.0.1:8092` (container port `8080`); Mosquitto listens on `127.0.0.1:1883` and `${DNS_SERVER_IP}:1883` for tailnet MQTT clients (anonymous access, tailnet-only).

Gatus probes **`https://zigbee.homelab.xyz/`**, **`https://smarthome.homelab.xyz/`** and **`tcp://${DNS_SERVER_IP}:1883`** via the drop-in at `$XDG_CONFIG_HOME/health/config/smarthome.yaml` (source `health.yaml` in this aspect).

## Web app

`server.ts` is a single-file Deno/Hono/MQTT runtime built on `@evolu/common` primitives (`Result`, `Type` codecs, `Time`, `Console` with `createConsoleStoreOutput`, `Deps`, `Symbol.dispose`), XState v6 (`npm:xstate@6.0.0-beta.13`), CEL (`@marcbachmann/cel-js` with a `ramp(from, to, start, end)` helper), `suncalc`, and YAML (`jsr:@std/yaml`). It subscribes to `zigbee2mqtt/bridge/devices` and `zigbee2mqtt/+` so every paired device's capabilities and live state stay cached in memory without waiting on the broker. It runs as the `smarthome-web` systemd unit on the host, listening on `127.0.0.1:8093` and reachable at **`https://smarthome.homelab.xyz/`**.

All active automations are explicit XState v6 `MachineJSON` YAML files persisted in Pi runtime state under **`$XDG_DATA_HOME/smarthome/couplings/`** (direct virtual/physical input-to-device ties) and **`$XDG_DATA_HOME/smarthome/trajectories/`** (time/sun-coupled dynamics such as an evening color-temperature ramp, with top-level `enabled`/`disabled` on/off states). All YAML actions route through a single `publish` action (supporting `onlyWhenOn`, `payload` or `property`+`value`, and `transition`), with CEL expressions computing dynamic values and guards. These directories are intentionally unowned by bootstrap so user-adopted YAML persists across `mise run converge` and is backed up nightly by `backup.timer`. Connected devices from `zigbee2mqtt/bridge/devices` are listed in full (including read-only buttons/sensors) and populate a 1-parameter-to-1-control coupling suggestion catalogue (`toggle`, `slider`, `select`) that can be created in one click via `PUT /api/machines/coupling/:id`; trajectories are always authored explicitly because device metadata does not encode the context of the living space.

Each active machine shows its live state, YAML editor (validated via `machineFromJSON` before touching disk or the running actor), and YAML/JSON copy export for `https://sketch.stately.ai/`. State transitions log to stdout (`journalctl -u smarthome-web`). Agents and tools inspect the exact same state via the typed Hono API (`ApiType`): `GET /api/machines`, `GET /api/machines/:kind/:id.{yaml,json}`, `POST /api/machines/:kind/:id/event`, `PUT /api/machines/:kind/:id`, and `DELETE /api/machines/:kind/:id`. The root route serves a minimal HTML shell with embedded `#initial-state`, vendored Tailwind CSS (`@tailwindcss/browser` at `/tailwind.js`), and `client.tsx` (Ark UI + React + XState) bundled once in memory at `/client.js` via `Deno.bundle` — no custom CSS files and no external frontend build step.

The unit runs the source rather than a compiled binary: `bootstrap.files` puts `server.ts`, `client.tsx`, `deno.json`, and `deno.lock` in `/root/.config/smarthome/web/`. `ExecStartPre` pre-caches `server.ts` and `client.tsx`, and `ExecStart` runs `server.ts` locked to loopback `--allow-net=127.0.0.1:8093,127.0.0.1:1883`, scoped `--allow-read`, and `--allow-write={{ vars.XDG_DATA_HOME }}/smarthome`. `aspects/server/mise.homelab.toml` pins deno on the host through `/root/.config/mise/conf.d/server.toml`, which is what `mise exec deno` resolves. `GET /version` reports the SHA-256 of `server.ts`, the deno version, `DATA_DIR`, and current world-clock/sunset state.

The unit restarts on any exit and logs to journald (`journalctl -u smarthome-web`). Run `deno test --allow-read --allow-write=/tmp --allow-env server_test.ts` inside this aspect directory to verify the runtime locally.

## USB coordinator

With `ZIGBEE_DEVICE = "auto"` (default in `mise.toml`), converge selects the first symlink in `/dev/serial/by-id/` (falling back to `/dev/ttyACM0` or `/dev/ttyUSB0`) and maps it into the container at `/dev/ttyACM0`. If the Pi has multiple USB serial devices, inspect `/dev/serial/by-id/` on the Pi and pin the exact path in `mise.toml`:

```bash
ssh root@$SERVER 'ls -l /dev/serial/by-id/'
```

Then set `ZIGBEE_DEVICE = "/dev/serial/by-id/..."` in `aspects/server/aspects/smarthome/mise.toml`.

## Deploy

Plug the Zigbee USB coordinator into the Pi before converging, then run:

```bash
cd aspects/server
mise run converge
```

Image versions are pinned in `mise.toml` (`ZIGBEE2MQTT_VERSION` and `MOSQUITTO_VERSION`). Bump them and run `mise run converge` to upgrade.

Zigbee2MQTT's runtime `configuration.yaml` lives in `$XDG_DATA_HOME/smarthome/zigbee2mqtt/` and is not overwritten by bootstrap, so paired devices and settings persist across converges.

## First-run setup

1. Open `https://zigbee.homelab.xyz/` to launch the Zigbee2MQTT onboarding wizard.
2. Confirm the MQTT server (`mqtt://mosquitto:1883`) and serial port (`/dev/ttyACM0`). The adapter driver is declared by `ZIGBEE_ADAPTER` in `mise.toml` and overrides whatever the wizard writes (for example `ember` for EFR32 dongles such as Sonoff ZBDongle-E or ZBT-1, `zstack` for CC2652 dongles such as Sonoff ZBDongle-P, `deconz` for ConBee).
3. Submit to generate `configuration.yaml` and a Zigbee network key, then enable **Permit join** in the UI to pair devices.

Onboarding redirects the browser to the container-internal URL after submission, which does not resolve from the host; `Z2M_ONBOARD_NO_REDIRECT` suppresses it. To run onboarding again, for a driver change or after a lost `configuration.yaml`, start the container once with `Z2M_ONBOARD_FORCE_RUN=1`. Do not pin that variable in `compose.yaml`, or every start re-enters onboarding.

The internal Caddy CA must be trusted on the client, as described in `../caddy/CONTEXT.md`.

## Verify

```bash
mise run health
ssh root@$SERVER 'docker ps --filter name=mosquitto --filter name=zigbee2mqtt'
ssh root@$SERVER 'docker logs zigbee2mqtt --tail 50'
```
