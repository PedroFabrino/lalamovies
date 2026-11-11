# Media Download Manager (MDM)

A self-hosted media download and automation platform designed for small, trusted groups of friends. Users submit magnet links via a web dashboard, the backend downloads torrents with qBittorrent, enriches metadata from TMDB and AniList, automatically hardlinks files to Jellyfin-compliant directory structures, and serves media through Jellyfin. Storage is automatically reclaimed using a play-history-aware least-recently-used (LRU) cleanup policy with 24-hour advance Discord warnings.

---

## System Architecture

```
[Vue 3 + Vite SPA (Vercel)]
          ↕ HTTPS (REST + WebSocket)
  [Cloudflare Tunnel]                       ← API traffic only
          ↕
[Fastify API + SQLite (Docker)]  ↔  [qBittorrent (Docker)]
          ↕                                  ↕
   [Jellyfin API]               [/media_data/downloads/staging]
          ↕                                  ↕ hardlink upon completion
          └──────── /media_data/media/movies|shows|anime ────────┘
          ↕
        [Caddy]                               ← Jellyfin video streaming only
          ↕ HTTPS (TLS terminated, port 443)
  [TV / Jellyfin Client]        ← direct to home IP, bypasses Cloudflare proxy
```

- **Storage Separation**: Media storage (`/media_data/downloads/staging`, `/media_data/media`) resides on a shared volume (`media_data`) ensuring atomic filesystem hardlinks without data duplication, while the SQLite database resides on a dedicated SSD volume (`app_db`).
- **Identity Provider**: Jellyfin serves as the single source of truth for authentication.
- **Cleanup**: Proactive disk space checks (< 15% reject threshold, < 20% nightly warning threshold) and play-history LRU cleanup with admin keep-flag immunity.
- **Split Egress**: The Fastify API is exposed via Cloudflare Tunnel (lightweight JSON/WebSocket traffic, compliant with Cloudflare ToS). Jellyfin is exposed via Caddy on a dedicated subdomain with DNS-only Cloudflare routing, so video traffic never passes through Cloudflare's proxy network.

---

## Prerequisites

Before starting, ensure you have the following installed and set up:

1. **Docker Engine & Docker Compose** (v20.10+ / Compose v2+)
2. **Node.js & pnpm** (Node v20+, pnpm v9+)
3. **Cloudflare Account** (Free tier) — for exposing the backend API securely via Cloudflare Tunnel
4. **TMDB API Key** (Free) — create an account at [themoviedb.org](https://www.themoviedb.org/) and generate an API key under Settings > API
5. **Discord Server** — with an incoming webhook URL for download and cleanup notifications
6. **OpenSubtitles API Key** (Free, Optional) — register an account at [OpenSubtitles.com](https://www.opensubtitles.com/) and create a consumer app at [opensubtitles.com/en/consumers](https://www.opensubtitles.com/en/consumers) to enable automatic and manual `pt-BR` subtitle downloads

---

## Quick Start

### 1. Clone and Configure Environment

```bash
git clone <repo-url>
cd Plex-auto-download
cp .env.example .env
```

Edit `.env` and fill in your secrets and API keys:

```ini
# Core Secrets
JWT_SECRET=generate-a-strong-random-secret-here
TMDB_API_KEY=your_tmdb_api_key
DISCORD_WEBHOOK_URL=https://discord.com/api/webhooks/...

# Cloudflare Tunnel
CLOUDFLARE_TUNNEL_TOKEN=your_cloudflare_tunnel_token
```

### 2. Launch Local Docker Stack

Start the backend API (`mdm-api`), waitlist background worker (`mdm-watcher`), qBittorrent, and Jellyfin services:

```bash
docker compose --env-file .env -f docker/docker-compose.yml up -d
```

Check running containers:

```bash
docker compose --env-file .env -f docker/docker-compose.yml ps
```

---

## First-Run Setup Guide

Follow these numbered steps to configure your instance on first boot:

### Step 1: Jellyfin Initial Wizard & Library Setup
1. Open your browser and navigate to **`http://localhost:8096`**.
2. Follow the on-screen Jellyfin setup wizard to create your primary administrator account (e.g., username `admin`).
3. Add three media libraries mapped to the shared container paths:
   - **Movies**: Content type `Movies` → Folder path `/media_data/media/movies`
   - **Shows**: Content type `Shows` → Folder path `/media_data/media/shows`
   - **Anime**: Content type `Shows` or `Mixed` → Folder path `/media_data/media/anime`
4. Complete the wizard and log into the Jellyfin dashboard.

### Step 2: Generate Jellyfin API Key
1. In Jellyfin, click the hamburger menu (top left) → **Dashboard** → **API Keys** (under *Advanced*).
2. Click the **+** button to create a new key named `Media Download Manager`.
3. Copy the generated token into your `.env` file:
   ```ini
   JELLYFIN_API_KEY=your_copied_api_key_here
   ```
4. Restart the API container to pick up the key:
   ```bash
   docker compose -f docker/docker-compose.yml restart api
   ```

### Step 3: Verify Backend Health
Confirm the Fastify backend is up and running by visiting:
```bash
curl http://localhost:3000/health
# Response: {"status":"ok","timestamp":"...","uptime":...}
```

### Step 4: First Admin Login
1. Start the web frontend locally or deploy to Vercel (see [Frontend Deployment](#frontend-deployment)).
2. Navigate to the login page (`/login`).
3. Log in using your **Jellyfin administrator username and password**.
4. The system detects this is the first user in the database and automatically promotes you to **Admin** role!

---

## Cloudflare Tunnel Setup

To allow the frontend on Vercel to communicate with your self-hosted backend without opening public router ports:

1. Log into the [Cloudflare Zero Trust Dashboard](https://one.dash.cloudflare.com/).
2. Navigate to **Networks** → **Tunnels** → **Create a Tunnel**.
3. Choose **Cloudflared** and name your tunnel (e.g., `mdm-tunnel`).
4. Under **Install and run a connector**, select **Docker** and copy the tunnel token (the string after `--token`).
5. Paste this token into `.env`:
   ```ini
   CLOUDFLARE_TUNNEL_TOKEN=your_token_value_here
   ```
6. In the Cloudflare Tunnel configuration, add a **Public Hostname**:
   - **Subdomain / Domain**: e.g., `api.yourdomain.com`
   - **Type**: `HTTP`
   - **URL**: `api:3000` (resolves internally via Docker network)
7. Start or restart the `cloudflared` container:
   ```bash
   docker compose -f docker/docker-compose.yml up -d cloudflared
   ```


---

## Jellyfin Remote Streaming (Caddy)

> **Why not Cloudflare Tunnel for Jellyfin?**
> The Cloudflare Tunnel is used for the Fastify API (lightweight JSON and WebSocket traffic), which is fully compliant with Cloudflare's terms. Routing Jellyfin **video streaming** through Cloudflare's proxy violates their Terms of Service (free accounts may not proxy large volumes of non-HTML media) and risks account suspension. Caddy is used instead: it terminates HTTPS directly at your home, so video data travels from your server straight to your TV without passing through any third-party proxy.

This setup gives friends a clean HTTPS address (`https://watch.yourdomain.com`) to enter in their TV's Jellyfin app, with full streaming speeds and no Cloudflare involvement in the video path.

### Prerequisites

- A domain managed in Cloudflare DNS (the same or a different domain from your API tunnel).
- Ports **80** and **443** forwarded on your home router to the host machine running Docker.

### Step 1: Create a DNS Record in Cloudflare

1. In the [Cloudflare Dashboard](https://dash.cloudflare.com/), select your domain and go to **DNS** → **Records**.
2. Click **Add record**:
   - **Type**: `A`
   - **Name**: `watch` (resulting in `watch.yourdomain.com`)
   - **IPv4 address**: Your home public IP address (find it at [whatismyip.com](https://www.whatismyip.com/))
   - **Proxy status**: **DNS only** (Grey Cloud — the toggle must be grey, NOT orange)
3. Save the record.

> **Why DNS Only (Grey Cloud)?** When the cloud is orange, Cloudflare proxies all traffic through their edge servers. That would route your video data through Cloudflare, violating their ToS. With the grey cloud, Cloudflare acts only as a DNS phonebook — your TV connects directly to your home IP, and Cloudflare is not involved in the stream at all.

### Step 2: Configure Environment Variables

In your `.env` file, set:

```ini
# The domain Caddy will obtain a TLS certificate for and serve Jellyfin on.
JELLYFIN_DOMAIN=watch.yourdomain.com

# Tell Jellyfin its public address so clients receive correct playback URLs.
JELLYFIN_PublishedServerUrl=https://watch.yourdomain.com
```

### Step 3: Forward Ports on Your Router

Log into your home router admin panel and create two port forwarding rules pointing to the IP address of the host machine running Docker:

| External Port | Internal Port | Protocol | Purpose |
| :--- | :--- | :--- | :--- |
| `80` | `80` | TCP | Let's Encrypt HTTP challenge (certificate issuance) |
| `443` | `443` | TCP+UDP | HTTPS video streaming |

The exact steps vary by router brand, but the setting is usually under **Advanced** → **Port Forwarding** or **NAT**.

### Step 4: Start the Caddy Container

Restart the stack to bring up the Caddy service:

```bash
docker compose -f docker/docker-compose.yml up -d
```

Caddy will automatically contact Let's Encrypt, obtain a free TLS certificate for `JELLYFIN_DOMAIN`, and begin serving Jellyfin over HTTPS. No manual certificate management is needed — renewal is automatic.

Verify Caddy is running and the certificate was issued:

```bash
docker compose -f docker/docker-compose.yml logs caddy
# Look for: certificate obtained successfully
```

### Step 5: Connect Your TV

1. Install the **Jellyfin** client app on your TV (available on Android TV, Google TV, Fire TV, Roku, Apple TV, LG, and Samsung).
2. Open the app and choose **Add Server** (or **Connect to Server**).
3. Enter the server address:
   ```
   https://watch.yourdomain.com
   ```
4. Log in using your Jellyfin username and password.

Friends who accepted an invite link will use the same credentials they created during sign-up — no extra accounts or admin access needed.

### Oracle VPS Relay Monitor (Auto-Reboot Watchdog)

When exposing Jellyfin through an Oracle Cloud Always Free micro VPS (`watch.lalamovies.stream` via Caddy + WireGuard), `mdm-relay-monitor` monitors the public endpoint (`GET https://watch.lalamovies.stream/System/Info/Public` every `30s`) while checking that local Jellyfin and home outbound internet are healthy. After 5 consecutive failures, it triggers an out-of-band `SOFTRESET` (escalating to `RESET` after 5m, capped at 3 resets per 6h) via the OCI Compute API and sends alerts to Discord and Telegram.

Run the interactive setup wizard once to create the least-privilege OCI IAM user, policy, and API key in the gitignored `docker/config/oci/` directory:

```bash
./scripts/oci-relay-wizard.sh
docker compose up -d relay-monitor
```

Set `TELEGRAM_ADMIN_CHAT_ID` (with `TELEGRAM_BOT_TOKEN`) and/or `RELAY_ALERT_DISCORD_WEBHOOK_URL` (defaults to `DISCORD_WEBHOOK_URL`) in `.env` to enable alerts. If OCI credentials are not provisioned yet, `mdm-relay-monitor` still starts cleanly in alert-only mode.

---

## Frontend Deployment (Vercel)


The web frontend is a Vue 3 + Vite SPA located in `apps/web`.

### Deploying via Vercel CLI

```bash
# 1. Enter web workspace
cd apps/web

# 2. Install dependencies & build
pnpm install
pnpm build

# 3. Deploy with Vercel
vercel
```

### Environment Variables on Vercel

In your Vercel Project Settings under **Environment Variables**, set:

| Variable | Description | Example |
| :--- | :--- | :--- |
| `VITE_API_URL` | Public HTTPS URL of your Cloudflare Tunnel | `https://api.yourdomain.com` |

Vercel automatically handles client-side SPA routing via `apps/web/vercel.json`.

---

## Inviting Friends

The application includes an invite system that provisionally links new users directly to Jellyfin without requiring you to share Jellyfin admin credentials:

1. Log in to the dashboard as an Admin.
2. Navigate to **Admin** (`/admin`) in the top navigation bar.
3. On the **Users & Invites** tab, click **Invite Friend**.
4. Select the user role (**User** for standard access, or **Trusted** for private media privileges).
5. Choose the invite expiration window (24h, 48h, or 7 days).
6. Click **Create Invite Link** and click **Copy Link**.
7. Send the generated link (`https://your-domain.vercel.app/invite/<token>`) to your friend.
8. When your friend opens the link, they choose their username and password. The backend atomically creates their account on Jellyfin, configures their library access permissions, and registers them in the app database!

---

## Private Library Setup

The system supports a `private` media type and a `trusted` user role for sensitive content that is completely isolated and invisible to standard users across both the web app and Jellyfin.

### Activation Steps

1. **Create Library in Jellyfin**:
   - In Jellyfin's admin dashboard, navigate to **Administration** → **Dashboard** → **Libraries** → **Add Media Library**.
   - Content type: `Movies` or `Mixed Content`.
   - Display name: Name it anything you prefer (e.g. `Private`).
   - Folders: Add folder path `/media/private` (or `/media_data/media/private`).
   - Click **OK** to save.

2. **Auto-Discovery at Startup**:
   - Restart the API container (`docker compose restart api`).
   - On startup, the backend automatically scans Jellyfin's virtual folders, locates the library mapped to `/media/private`, and caches the library ID in `system_config`.
   - *Note*: The startup log warning `Private Library not found in Jellyfin — create a library pointing at /media/private to enable access control` is expected and harmless until this step is completed.

3. **User Access Configuration**:
   - **New Users**: Generate an invite with the **Trusted** role under **Admin** → **Users & Invites**. Jellyfin library access policies are automatically configured on acceptance.
   - **Existing Users**: Existing accounts can be promoted to (or demoted from) the `trusted` role at any time via the role selector in the **Admin** → **Registered Users** table. Role changes synchronize instantly with Jellyfin. Standard `user` accounts have zero visibility or access to private content.

---

## OpenSubtitles Subtitle Setup

MDM automatically fetches `pt-BR` subtitles upon download completion and provides a manual subtitle picker modal across both the Dashboard and Media Library (`/library`).

### Configuration Steps

1. Create a free account at [OpenSubtitles.com](https://www.opensubtitles.com/) (note: this uses the new `opensubtitles.com` REST API v1, not legacy `opensubtitles.org`).
2. Navigate to [Consumer API Applications](https://www.opensubtitles.com/en/consumers) and register a new consumer application to generate an API key.
3. Add your key to `.env`:
   ```ini
   OPENSUBTITLES_API_KEY=your_consumer_api_key_here
   ```
4. Restart the API container (`docker compose restart api`).

*Note*: If `OPENSUBTITLES_API_KEY` is not provided, automatic subtitle fetching silently skips without error, and manual subtitle endpoints return a clean `503 Service Unavailable` status with helpful UI guidance.

---

## Environment Variable Reference

| Variable | Required | Default | Description |
| :--- | :---: | :--- | :--- |
| `PORT` | No | `3000` | Port for the Fastify backend HTTP/WS server |
| `HOST` | No | `0.0.0.0` | Bind address for Fastify |
| `NODE_ENV` | No | `development` | Application environment (`development` / `production`) |
| `JWT_SECRET` | **Yes** | — | Cryptographic secret for signing session JWT tokens |
| `DATABASE_PATH` | No | `/data/app.db` | File path to the SQLite database file |
| `STAGING_PATH` | No | `/media_data/downloads/staging` | Staging Area directory where torrents download |
| `MEDIA_PATH` | No | `/media_data/media` | Root directory for hardlinked Jellyfin media libraries |
| `JELLYFIN_URL` | **Yes** | `http://jellyfin:8096` | Internal HTTP address of the Jellyfin server |
| `JELLYFIN_API_KEY` | **Yes** | — | Admin API key generated in Jellyfin Dashboard |
| `QBITTORRENT_URL` | No | `http://qbittorrent:8080` | Internal HTTP address of the qBittorrent Web UI |
| `QBITTORRENT_USER` | No | `admin` | qBittorrent Web UI username |
| `QBITTORRENT_PASSWORD`| No | `adminadmin` | qBittorrent Web UI password |
| `TMDB_API_KEY` | **Yes** | — | Developer API Key from The Movie Database (v3 auth) |
| `OPENSUBTITLES_API_KEY` | No | — | Consumer API Key from OpenSubtitles.com for pt-BR subtitle fetching |
| `DISCORD_WEBHOOK_URL`| No | — | Discord Webhook URL for download and cleanup alerts |
| `RESEND_API_KEY` | No | — | Resend API key (stubbed for future email notifications) |
| `SERVICE_API_KEY` | **Yes** | — | Shared cryptographic secret between Main API and Watcher |
| `WATCHER_DB_PATH` | No | `/data/watcher.db` | File path to Watcher SQLite database file |
| `WATCHER_PORT` | No | `3001` | Port for the Watcher HTTP microservice |
| `WATCHER_URL` | No | `http://mdm-watcher:3001` | Internal HTTP address of the Watcher service |
| `WAITLIST_DISCORD_WEBHOOK_URL` | No | — | Dedicated Discord webhook for Waitlist release and cancellation alerts (falls back to `DISCORD_WEBHOOK_URL`) |
| `MAGIC_LINK_SECRET` | **Yes** | — | Cryptographic HMAC secret for signing 1-click rejection tokens |
| `CLOUDFLARE_TUNNEL_TOKEN` | No | — | Connector token from Cloudflare Zero Trust dashboard (API only — do not proxy Jellyfin through this) |
| `JELLYFIN_DOMAIN` | No | — | Public domain for Jellyfin HTTPS streaming via Caddy (e.g. `watch.yourdomain.com`). Must use DNS-only Cloudflare routing |
| `JELLYFIN_PublishedServerUrl` | No | `http://localhost:8096` | Public URL Jellyfin advertises to clients. Set to `https://watch.yourdomain.com` when Caddy is enabled |
| `VITE_API_URL` | **Yes** | `http://localhost:3000` | Public backend URL configured in the frontend SPA |

---

## Development & Testing

Run commands from the monorepo root:

```bash
# Install dependencies
pnpm install

# Run database migrations
pnpm --filter @mdm/api db:migrate

# Run all backend unit & integration tests
pnpm --filter @mdm/api test

# Typecheck backend and frontend
pnpm typecheck

# Lint all packages
pnpm lint

# Build frontend for production
pnpm --filter @mdm/web build
```

---

## License

MIT
