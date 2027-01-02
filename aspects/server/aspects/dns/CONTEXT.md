# CoreDNS (homelab)

Runs CoreDNS in Docker on the Pi's Tailscale interface. It provides private
records for `homelab.xyz` and forwards all other DNS queries to Cloudflare.

The records use the homelab Pi's Tailscale IPv4 address configured in
`mise.toml`:

```text
homelab.xyz         → 100.121.171.33
anki.homelab.xyz    → 100.121.171.33
budget.homelab.xyz  → 100.121.171.33
sync.homelab.xyz    → 100.121.171.33
health.homelab.xyz  → 100.121.171.33
anki.homelab.xyz   → 100.121.171.33
budget.homelab.xyz → 100.121.171.33
sync.homelab.xyz   → 100.121.171.33
nogon.homelab.xyz        → 100.121.171.33
silverbullet.homelab.xyz → 100.121.171.33
beszel.homelab.xyz       → 100.121.171.33
paseo.homelab.xyz        → 100.121.171.33
zigbee.homelab.xyz       → 100.121.171.33
opencloud.homelab.xyz    → 100.121.171.33
git.homelab.xyz          → 100.121.171.33
changedetection.homelab.xyz → 100.121.171.33
```

## Deploy

```bash
cd aspects/server
mise run converge
```

The Pi must already be joined to Tailscale before convergence and
`DNS_SERVER_IP` must match its Tailscale IPv4 address.

## Tailscale DNS

In the Tailscale admin console, add the Pi's Tailscale IPv4 as a restricted
nameserver for `homelab.xyz`. Clients must accept Tailscale DNS settings:

```bash
tailscale set --accept-dns=true
```

The DNS server does not create Tailscale DNS settings automatically. The
restricted nameserver and route are configured in the Tailscale admin console.

CoreDNS reloads the `Corefile` after convergence. The Compose project mounts the
whole `$XDG_CONFIG_HOME/coredns` directory so atomically replaced files remain
visible inside the running container; a container restart is not required for
DNS record changes.

Aspects can also drop extra CoreDNS server-block snippets (such as `template` rules) into `$XDG_CONFIG_HOME/coredns/conf.d/*.conf`, which `Corefile` imports and `reload` tracks automatically.

## Verify

```bash
ssh root@$SERVER 'docker ps --filter name=coredns'
ssh root@$SERVER 'docker logs coredns --tail 50'
getent hosts anki.homelab.xyz
getent hosts budget.homelab.xyz
getent hosts sync.homelab.xyz
getent hosts health.homelab.xyz
getent hosts nogon.homelab.xyz
getent hosts silverbullet.homelab.xyz
getent hosts beszel.homelab.xyz
getent hosts paseo.homelab.xyz
getent hosts zigbee.homelab.xyz
getent hosts opencloud.homelab.xyz
getent hosts git.homelab.xyz
getent hosts changedetection.homelab.xyz
```

Each `getent hosts` command should return the Pi's Tailscale IPv4 address after
the restricted nameserver is configured.
