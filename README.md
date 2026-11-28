# Sendie - Private P2P Collaboration Rooms

Private, browser-based rooms for peer-to-peer file transfer, voice, camera,
screen sharing, chat, and synced local-media watch parties using WebRTC.

## Features

### File transfer
- 🔒 **End-to-end encrypted** — WebRTC DTLS between browsers, with bound SAS-code identity verification (compare 4 words out of band) that defends against an active man-in-the-middle attack on the encrypted channel itself
- 👥 **Multi-peer mesh** — up to 10 people in a session, full peer-to-peer mesh, no relay
- 🚀 **No server-imposed size limit** — practical limits depend on browser storage support, free disk space, memory, and connection continuity. Large incoming files use direct-to-disk or OPFS-backed receive paths when available
- ⚡ **Direct P2P** — files never touch a server
- 📋 **File queue** — queue files before peers join; auto-send on connect
- 📡 **Retained files** — keep selected queued files available to offer to people who join later
- ✅ **Per-file consent** — recipients explicitly accept incoming files by default; automatic acceptance is an opt-in convenience
- 👑 **Host controls** — lock the session, kick peers, restrict sending to host only

### Voice, camera, screen share
- 🎙️ **Voice chat** — push-to-talk or always-on, with mute toggles and per-peer audio meters
- 📷 **Camera** — share video with the room; per-peer mute and live previews
- 🖥️ **Screen share** — share an entire screen, a window, or a browser tab. Tab/system audio capture supported on Chromium-family browsers; encoder cap of 4 receivers to prevent thermal throttling

### Synced media playback (watch party)
- 🎬 **Watch together** — pick a video file as the host, Sendie sends the bytes to every peer over the existing data channel, then the room watches together with synced play, pause, seek, and playback rate
- ⏪⏩ **Skip 10s** — host buttons that propagate to every viewer
- 💾 **Resume position** — leave and return; "Resume at 47:18?" prompt
- 👋 **Late-joiner rewind** — host gets a "rewind for everyone?" toast when a late peer finishes receiving
- 📁 **Local-file mode** — alternative for rooms that already have the file on disk; skips the transfer

### Identity & access
- 🔐 **Allow-listed session creation** — only approved Discord accounts can host sessions
- 👤 **No account required to join** — recipients just need the session link
- 🔐 **Bound SAS verification** — the automatic handshake binds the code to the encrypted channel; comparing the 4 words out of band confirms the person on the other end

> **Note on Privacy vs Anonymity:** Sendie is privacy-focused (we can't see your files, voice, or video) but not anonymous (peers see each other's IPs because P2P requires it). Use a VPN with WebRTC leak protection if you need to hide your IP. Tor Browser won't work; it disables WebRTC. See [docs/what-is-sendie.md](docs/what-is-sendie.md) for the full picture.

## Quick Start

### Prerequisites

- [.NET 10 SDK](https://dotnet.microsoft.com/download/dotnet/10.0)
- [Node.js 24+](https://nodejs.org/)

### Setup

```bash
# Install all dependencies
# From VS Code: Run Task > setup

# Or manually:
cd server/Sendie.Server && dotnet restore
cd client && npm install
```

### Running Locally

**Option 1: VS Code Tasks**
1. Press `Ctrl+Shift+P` (or `Cmd+Shift+P` on Mac)
2. Type "Tasks: Run Task"
3. Select "run-all"

**Option 2: VS Code Debug**
1. Go to Run and Debug (Ctrl+Shift+D)
2. Select "Launch Full Stack" from the dropdown
3. Press F5

**Option 3: Manual**

Terminal 1 (Server):
```bash
cd server/Sendie.Server
dotnet run
```

Terminal 2 (Client):
```bash
cd client
npm run dev
```

Open http://localhost:5173 in your browser.

## How It Works

1. **Create a Session** - Sign in with Discord (must be on the allow-list) and click "Create New Session"
2. **Queue Files (Optional)** - Drop files before anyone joins—they'll auto-send when someone connects
3. **Share the Link** - Send the session link to anyone you want to share files with
4. **Connect** - Recipients open the link and join instantly—no login required
5. **Transfer** - Files send automatically if queued, or drag and drop to send more

> **Tip:** Enable **Broadcast Mode** to automatically send your files to everyone who joins the session.

> **Note:** Creating a session requires an allow-listed Discord account, but joining a session only requires the link. Recipients don't need to log in or have a Discord account.

### Architecture

```
┌─────────────┐         ┌─────────────┐         ┌─────────────┐
│  Browser A  │◄───────►│  Browser B  │◄───────►│  Browser C  │
│   (Peer)    │         │   (Peer)    │         │   (Peer)    │
└──────┬──────┘         └─────────────┘         └──────┬──────┘
       │                       ▲                       │
       │    WebRTC DataChannel │ (Full Mesh)           │
       └───────────────────────┼───────────────────────┘
                               │
                     ┌─────────┴─────────┐
                     │  Signaling Server │
                     │  (C# / .NET 10)   │
                     └───────────────────┘
```

- **Server**: Only handles signaling (session setup, ICE candidates) and Discord OAuth
- **File data, voice, video, screen, watch-party**: All flow peer-to-peer over WebRTC; never touches the server
- **Encryption**: DTLS is automatic with WebRTC; bound SAS verification protects the channel itself
- **Connectivity**: The included deployment currently provides STUN-assisted direct connections only. Configure TURN before promising support for restrictive NATs or firewalls
- **Topology**: Full mesh (each peer connects to all others). Practical max ~10 peers; live camera and screen sharing cap lower depending on host hardware

## Deployment

Production needs HTTPS, WebSockets, persistent storage for `DataDirectory` (the allow-list, admin roles, and the Data
Protection key ring that keeps sign-ins valid across restarts), and a Discord application whose OAuth2 redirect is
`https://<your-host>/signin-discord`. Run a single instance: rooms and the allow-list live in memory.

### Azure App Service

[deploy/azure-app-service](deploy/azure-app-service) runs Sendie as one Linux App Service app that serves the API, the
SignalR hub and the built client. A hosting startup assembly adds the client hosting, with the same security headers
as `client/nginx.conf`, so `Sendie.Server` itself is unchanged. The template creates the plan (B1 by default), the app
with a managed identity, and a Key Vault that holds the Discord client secret as a Key Vault reference.

```bash
az group create -n <resource-group> -l <region>
# Prompts for discordClientSecret without echoing it.
az deployment group create -g <resource-group> -f deploy/azure-app-service/main.bicep \
  -p appName=<globally-unique-name> discordClientId=<discord-client-id>
bash deploy/azure-app-service/package.sh sendie.zip
az webapp deploy -g <resource-group> -n <app-name> --src-path sendie.zip --type zip
curl -fsS https://<app-name>.azurewebsites.net/health
```

For a custom domain, add a CNAME from it to `<app-name>.azurewebsites.net` and a TXT record `asuid.<subdomain>` with
the template's `customDomainVerificationId` output. Then bind it with a free managed certificate:

```bash
az webapp config hostname add -g <resource-group> --webapp-name <app-name> --hostname <your-host>
thumbprint=$(az webapp config ssl create -g <resource-group> -n <app-name> --hostname <your-host> --query thumbprint -o tsv)
az webapp config ssl bind -g <resource-group> -n <app-name> --certificate-thumbprint "$thumbprint" --ssl-type SNI
```

Redeploy the template with `customDomain=<your-host>` so the default `*.azurewebsites.net` name serves only `/health`
and sign-in stays on one host. A release is another `package.sh` and `az webapp deploy`; to roll back, deploy the
previous ZIP. Back up `/home/data/sendie` before upgrades.

### Containers and Kubernetes

`client/Dockerfile` (nginx with the security headers) and `server/Sendie.Server/Dockerfile` build the two images.
`deploy.sh` pushes them to Azure Container Registry and applies `k8s/` to the current kubectl context: copy
`.env.template` to `.env`, set your hostname in `k8s/ingress.yaml`, and create `k8s/secrets.yaml` from its template
first. Any orchestrator works if it gives the server persistent `/app/data`, routes `/api`, `/hubs`, `/signin-discord`
and `/health` to the server on the client's hostname, and supports WebSockets.

Check either deployment with `scripts/smoke.sh https://<your-host>`.

## Project Structure

```
sendie/
├── server/                 # C# Backend
│   └── Sendie.Server/
│       ├── Program.cs      # Entry point & API endpoints
│       ├── Hubs/           # SignalR hubs
│       ├── Services/       # Business logic
│       └── Models/         # Data models
├── client/                 # TypeScript Frontend
│   ├── src/
│   │   ├── components/     # React components
│   │   ├── services/       # WebRTC, Signaling, Crypto
│   │   ├── stores/         # Zustand state management
│   │   ├── pages/          # Route pages
│   │   └── types/          # TypeScript types
│   └── vite.config.ts
├── docs/                   # Documentation
└── .vscode/                # VS Code configuration
    ├── launch.json         # Debug configurations
    └── tasks.json          # Build/run tasks
```

## Technology Stack

### Backend (C#)
- .NET 10
- ASP.NET Core Minimal API
- SignalR for WebSocket communication

### Frontend (TypeScript)
- React 18
- Vite
- Tailwind CSS
- Zustand (state management)
- Web Crypto API

## Security

- **Transport Encryption**: WebRTC DataChannels use DTLS 1.2/1.3
- **Identity Verification**: ECDSA key exchange with SAS code comparison
- **No Data Storage**: Files never touch the server
- **Session Isolation**: Each session is independent and ephemeral

## License

MIT
