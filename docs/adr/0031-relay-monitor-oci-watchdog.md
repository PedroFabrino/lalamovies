# ADR-0031: Out-of-Band OCI Watchdog for Jellyfin Relay (`@mdm/relay-monitor`)

- **Status**: Accepted
- **Date**: 2026-11-11

## Context

Under [ADR-0026](./0026-oracle-vps-wireguard-relay-for-jellyfin.md), public Jellyfin traffic (`watch.lalamovies.stream`) terminates TLS at Caddy on an Oracle Cloud Always Free `VM.Standard.E2.1.Micro` instance (`167.126.3.136`) and proxies across a WireGuard tunnel to home.

In production, the micro VM experienced recurring userspace hangs where kernel-level WireGuard (`wg0`), ICMP `ping`, and TCP handshakes on ports `22`/`80`/`443` continued responding, while both `caddy` and `sshd` stopped sending any data. Because `sshd` itself hangs during this failure mode, an in-band SSH watchdog over the WireGuard tunnel (`ssh ... sudo reboot`) fails on the exact outage it is meant to heal.

## Decision

Introduce a dedicated, isolated watchdog service (`apps/relay-monitor`, `@mdm/relay-monitor`) in `docker/docker-compose.yml` that:

1. **Probes the End-to-End Public Path**: Polls `GET https://watch.lalamovies.stream/System/Info/Public` every `30s` and treats 5 consecutive failures (~2.5 minutes) as down only while local Jellyfin (`http://jellyfin:8096/health`) is healthy.
2. **Reboots Out-of-Band via OCI Compute API**: Signs `InstanceAction` (`SOFTRESET`, escalating to hard `RESET` after 5m) requests directly against Oracle Cloud's control plane using a dedicated IAM user restricted by policy to the single relay instance OCID, with the private PEM key mounted read-only from gitignored `docker/config/oci/`.
3. **Applies Safety Guards & Lifecycle Alerts**: Requires outbound home internet connectivity before acting, enforces a 10m post-reboot cooldown and a sliding cap of 3 resets per 6h, and sends Discord + Telegram alerts for down, reboot, recovery, and cap-reached states.

## Consequences

**Good**:
- Recovers the relay automatically even when `sshd` and Caddy are completely wedged in userspace.
- Least-privilege OCI policy confines blast radius to resetting a single instance OCID, with private keys outside git and `.env`.
- Isolated from `mdm-api` so API restarts or errors never disable relay monitoring.

**Trade-offs**:
- Requires a one-time OCI IAM/key setup via `scripts/oci-relay-wizard.sh` (runs cleanly in alert-only mode beforehand).
- Monitors availability without checking active Jellyfin playback sessions, assuming 2.5 minutes of failed public probes already indicates stalled playback.
