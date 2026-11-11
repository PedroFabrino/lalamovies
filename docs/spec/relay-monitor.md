# Oracle VPS Relay Monitor & Auto-Reboot Watchdog — Spec

## Problem Statement

The Jellyfin media server (`watch.lalamovies.stream`) is exposed via an Oracle Cloud Always Free `VM.Standard.E2.1.Micro` VPS (`167.126.3.136`) running Caddy and WireGuard (see [ADR-0026](../adr/0026-oracle-vps-wireguard-relay-for-jellyfin.md) and [oracle-vps-wireguard-relay.md](./oracle-vps-wireguard-relay.md)).

On two occasions within a week, the micro VPS wedged in userspace: kernel-level WireGuard (`wg0`) and ICMP `ping` continued responding, and ports `80`/`443`/`22` completed TCP handshakes, while `caddy` and `sshd` stopped sending any bytes. Clients hung indefinitely instead of recovering, and SSH-based remediation through the tunnel (`sudo reboot`) would hang identically because `sshd` is unresponsive during the failure mode.

---

## Solution

Introduce an isolated watchdog service (`apps/relay-monitor`, `@mdm/relay-monitor`) running in the home Docker stack that:

1. **Probes the Full Public Path**:
   - Every `30s` (configurable), executes `GET https://watch.lalamovies.stream/System/Info/Public` (expecting HTTP `200`).
   - Requires **5 consecutive failures** (~2.5 minutes) before classifying the relay as down.
   - Verifies local Jellyfin (`http://jellyfin:8096/health`) is healthy so local Jellyfin restarts/outages do not trigger VPS reboots.
2. **Applies Safety Guards Before Rebooting**:
   - **Home-Internet Guard**: Verifies home outbound internet connectivity (reaching `1.1.1.1` / OCI API endpoint) before acting; if home internet is offline, takes no reboot action.
   - **Reboot Cooldown**: Enforces a `10m` post-reboot grace period while the VM restarts and stabilizes.
   - **Reboot Cap**: Limits automated resets to **max 3 resets per 6 hours** (sliding window). Once exhausted, stops rebooting and sends a "gave up" alert.
   - **SOFTRESET → RESET Escalation**: Issues an OCI `SOFTRESET` first; if the relay remains unreachable after `~5m`, escalates to a hard OCI `RESET`.
3. **Reboots Out-of-Band via OCI Compute API**:
   - Calls the Oracle Cloud Infrastructure (OCI) Compute `InstanceAction` API (`POST /20160918/instances/{instanceId}?action=SOFTRESET|RESET`) signed with HTTP Signature (RSA-SHA256) using a dedicated, least-privilege OCI IAM user and policy scoped strictly to the relay instance OCID.
   - Private key and OCI config live in a gitignored directory (`docker/config/oci/`) mounted read-only (`:ro`) into the container — never committed to git or stored inline in `.env`.
   - Includes an interactive setup wizard (`scripts/oci-relay-wizard.sh` or `apps/relay-monitor` setup script) to guide creating the OCI IAM group, instance-scoped policy, user, and API key from scratch.
4. **Sends Operational Alerts**:
   - Dispatches notifications to **Discord** (`DISCORD_WEBHOOK_URL` or dedicated `RELAY_ALERT_DISCORD_WEBHOOK_URL`) and **Telegram** (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_ADMIN_CHAT_ID`) on four lifecycle events:
     1. Relay down detected (threshold reached)
     2. Reboot triggered (`SOFTRESET` and escalated `RESET`)
     3. Relay recovered
     4. Reboot cap reached (gave up — manual intervention required)

---

## Implementation Decisions

### 1. Package & Architecture (`apps/relay-monitor`)
- Standalone workspace package `@mdm/relay-monitor` in `apps/relay-monitor/` with its own `Dockerfile`, `package.json`, `tsconfig.json`, and `vitest` suite.
- Respects `no-monoliths.md` limits (all source files well under 400 lines; tests under 500 lines) with clear module seams:
  - `src/probe.ts` — HTTP health prober (`IProbeClient`: public relay probe, local Jellyfin health check, home-internet reachability check).
  - `src/watchdog.ts` — Pure/injectable state machine & failure counter (healthy → failing → rebooting/cooldown → escalating → capped/gave-up → recovered).
  - `src/guards.ts` — Sliding-window reboot cap, cooldown timer, and internet/local-health preconditions.
  - `src/notifier.ts` — Discord webhook + Telegram Bot API alerter.
  - `src/ociClient.ts` — Zero-heavy-SDK (native `node:crypto` + `fetch`) OCI REST `InstanceAction` signer (`rsa-sha256` HTTP Signature) implementing `IOciInstanceClient`.
  - `src/index.ts` — Entrypoint wiring config, interval loop, graceful shutdown (`SIGINT`/`SIGTERM`), and startup log.

### 2. Testing Strategy
- All automated tests use injected fake `IProbeClient`, fake `IOciInstanceClient`, fake `INotifier`, and fake clocks (`vi.useFakeTimers()` or injectable `now()`).
- Zero live OCI API calls or real VM reboots occur in CI/unit tests.

### 3. Security & Credential Storage
- OCI IAM policy restricted to the single relay instance:
  `Allow group relay-monitor to use instances in compartment <compartment> where target.instance.id = '<instance_ocid>'`
- Private PEM key (`oci_api_key.pem`) stored under gitignored `docker/config/oci/` and mounted read-only (`/oci:ro`) in `docker/docker-compose.yml`.

### 4. Documentation & Governance
- Interactive onboarding wizard for OCI IAM user/group/policy/key generation (`wizard` skill style bash script).
- Architecture Decision Record (`docs/adr/0031-relay-monitor-oci-watchdog.md`) documenting why out-of-band OCI `InstanceAction` is used instead of in-band SSH over WireGuard.

---

## Out of Scope
- Migrating Caddy off the Oracle VPS or provisioning an Ampere A1 VM (covered as future alternatives if needed).
- Checking active Jellyfin user playback sessions before rebooting (the 5-failure / 2.5m outage window already implies playback is stalled).
- Storing reboot history in SQLite (in-memory sliding window is sufficient and restarts cleanly).

---

## Vertical Slice Breakdown

1. **Ticket 1**: `@mdm/relay-monitor` core service — probe, failure counter state machine, and unit tests
2. **Ticket 2**: Watchdog guards (internet check, cooldown, 3/6h cap, SOFTRESET→RESET escalation) and Discord/Telegram alerts
3. **Ticket 3**: OCI `InstanceAction` HTTP-signature REST client & interactive OCI IAM/key setup wizard
4. **Ticket 4**: Docker Compose service integration, `.env.example`, README docs, and ADR-0031
