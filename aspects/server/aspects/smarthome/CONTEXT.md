# Smarthome (homelab)

Runs [Zigbee2MQTT](https://www.zigbee2mqtt.io/) and [Eclipse Mosquitto](https://mosquitto.org/) in Docker for managing Zigbee devices. Host data lives under **`$XDG_DATA_HOME/smarthome/zigbee2mqtt`** (configuration, paired device database, state) and **`$XDG_DATA_HOME/smarthome/mosquitto/data`** (retained MQTT state). Caddy serves the Zigbee2MQTT web UI at **`https://zigbee.homelab.xyz/`** and binds that site to `DNS_SERVER_IP`. Zigbee2MQTT listens locally on `127.0.0.1:8092` (container port `8080`); Mosquitto listens on `127.0.0.1:1883` and `${DNS_SERVER_IP}:1883` for tailnet MQTT clients (anonymous access, tailnet-only).

Gatus probes **`https://zigbee.homelab.xyz/`** and **`tcp://${DNS_SERVER_IP}:1883`** via the drop-in at `$XDG_CONFIG_HOME/health/config/smarthome.yaml` (source `health.yaml` in this aspect).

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
