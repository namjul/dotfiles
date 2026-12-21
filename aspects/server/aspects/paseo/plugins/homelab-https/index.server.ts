import { createConnection } from "node:net";
import {
  type PluginServerContext,
  type TunnelProviderStatus,
} from "@getpaseo/plugin/server";

const BASE_HOST = "paseo.{{ vars.DNS_DOMAIN }}";
const TAILSCALE_IP = "{{ vars.DNS_SERVER_IP }}";
const MIN_PORT = 1000;
const MAX_PORT = 65535;
const PROBE_TIMEOUT_MS = 1_000;

const probePort = (
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }

    const socket = createConnection({ host, port });

    const cleanup = (): void => {
      socket.removeAllListeners();
      signal.removeEventListener("abort", onAbort);
    };

    const onAbort = (): void => {
      cleanup();
      socket.destroy();
      reject(new Error("aborted"));
    };

    socket.setTimeout(PROBE_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });

    socket.once("connect", () => {
      cleanup();
      socket.destroy();
      resolve();
    });

    socket.once("timeout", () => {
      cleanup();
      socket.destroy();
      reject(new Error(`Timed out connecting to ${host}:${port}`));
    });

    socket.once("error", (error) => {
      cleanup();
      socket.destroy();
      reject(error);
    });
  });

const waitForAbort = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

const contribute = (server: PluginServerContext): (() => void) =>
  server.registerTunnelProvider({
    id: "homelab-https",
    label: "Homelab HTTPS",
    description: `Expose dev servers at https://<port>.${BASE_HOST} over Tailscale.`,

    async status(): Promise<TunnelProviderStatus> {
      return {
        status: "available",
        detail: `https://<port>.${BASE_HOST}`,
      };
    },

    async open(target, { report, signal }): Promise<void> {
      if (target.port < MIN_PORT || target.port > MAX_PORT) {
        throw new Error(
          `Port ${target.port} is outside the proxied range (${MIN_PORT}-${MAX_PORT}).`,
        );
      }

      const publicUrl = `https://${target.port}.${BASE_HOST}`;
      report({ type: "connecting" });

      try {
        await probePort(TAILSCALE_IP, target.port, signal);
      } catch (error) {
        if (signal.aborted) {
          report({ type: "closed", reason: "aborted" });
          return;
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `Port ${target.port} is not reachable on ${TAILSCALE_IP} (${detail}). Bind the dev server to 0.0.0.0 so Caddy can proxy ${publicUrl}.`,
        );
      }

      if (signal.aborted) {
        report({ type: "closed", reason: "aborted" });
        return;
      }

      report({ type: "ready", url: publicUrl, stability: "stable" });
      await waitForAbort(signal);
      report({ type: "closed", reason: "aborted" });
    },
  });

export default contribute;
