# Ollama (homelab)

Runs [Ollama](https://ollama.com/) in Docker as a CPU-capped local inference service for homelab workloads (Nogon semantic search embeddings, nightly image naming).

## Runtime and boundaries

- **Network:** Published only on host loopback **`127.0.0.1:11434`** and attached to the shared Docker bridge network **`ollama`** (`http://ollama:11434` for sibling containers such as Nogon). Never exposed via Caddy, Tailscale, or LAN because Ollama has no built-in authentication.
- **Model cache:** Stored under **`$XDG_CACHE_HOME/ollama`** (mounted at `/root/.ollama`) so `backup.timer` (which backs up `$XDG_DATA_HOME` and `$XDG_CONFIG_HOME`) does not upload multi-gigabyte re-downloadable weights to Synology.
- **Resource bounds:** Capped at `cpus: 2.5` and `cpu_shares: 512` to leave CPU headroom on the 4-core Pi for OpenCloud, Caddy, Pocket ID, Nogon, and SSH. `OLLAMA_MAX_LOADED_MODELS=2`, `OLLAMA_NUM_PARALLEL=1`, and `OLLAMA_KEEP_ALIVE=15m` keep RAM use predictable.

## Deploy and models

```bash
cd aspects/server
mise run converge
ssh root@homelab 'docker exec ollama ollama pull nomic-embed-text'
ssh root@homelab 'docker exec ollama ollama pull gemma3:4b'
```

The image version is pinned in `mise.toml` (`OLLAMA_VERSION`). Pulling models is a Day 1 / on-demand step so `converge` stays fast and self-contained. Check installed or loaded models with `docker exec ollama ollama list` / `docker exec ollama ollama ps`.
