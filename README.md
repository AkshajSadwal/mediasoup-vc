# Rauma — Real-Time Video Conferencing

Rauma is a browser-based video conferencing application built with **WebRTC and MediaSoup SFU**. It combines real-time audio/video communication with meeting scheduling, public and private room access, participant moderation, and account profiles.

> **Status:** Active development. Local development and container/Kubernetes configuration are included. Production requires HTTPS, a protected single-writer data volume, reachable WebRTC ports, and target validation.

## Features

- **Real-time audio/video:** WebRTC media transport using MediaSoup's Selective Forwarding Unit (SFU) architecture.
- **Meeting lifecycle:** Create instant meetings, schedule meetings, and join through a meeting link or room code.
- **Private meetings:** Require participants to request access; the host or a moderator can approve or deny requests.
- **Participant roles:** Host and moderator controls for participant moderation, with protections preventing moderators from removing the host or other moderators.
- **Authentication:** Username/password sign-in and optional Google OAuth through NextAuth.
- **Account profiles:** Editable display names and PNG/JPEG profile pictures.
- **Meeting experience:** Participant list, chat, camera/microphone controls, meeting settings, waiting-room flow, and responsive interface.
- **Collaboration:** Whiteboards, polls, accepted file offers, opt-in captions, local recording, backgrounds, and timed breakouts. [Meeting behavior and limitations](docs/live-meeting.md)
- **Deployment assets:** Dockerfiles, Nginx reverse-proxy configuration, and Kubernetes manifests.

## Architecture

```text
                          Browser clients
                         /               \
        HTTPS / Socket.IO signaling       WebRTC media (UDP/TCP)
                       /                     \
                      v                       v
              Nginx reverse proxy        MediaSoup SFU
                 /          \             Worker / Router
                v            v            Transports
          Next.js UI     Express API      Producers / Consumers
                             |
                       Authentication
                       Meeting metadata
```

HTTP requests and Socket.IO carry application traffic and WebRTC signaling. Audio/video packets use separate WebRTC transports to reach the MediaSoup SFU; they do not travel through Nginx's normal HTTP proxy route.

### Technology stack

| Layer | Technologies |
|---|---|
| Frontend | Next.js 16, React 19, Tailwind CSS |
| Authentication | NextAuth, credentials provider, Google OAuth |
| Backend | Node.js, Express |
| Signaling | Socket.IO |
| Real-time media | WebRTC, MediaSoup, mediasoup-client |
| Reverse proxy | Nginx |
| Deployment | Docker, Kubernetes manifests |

## Repository structure

```text
.
├── backend/
│   ├── src/
│   │   ├── auth/              # Authentication and user profile store
│   │   ├── http/              # Authentication and meeting API routes
│   │   ├── mediasoup/         # Workers, rooms, peers, transports, producers/consumers
│   │   ├── meetings/          # Meeting persistence and access rules
│   │   └── socket/            # Socket.IO signaling and room events
│   ├── .env.example
│   └── package.json
├── frontend/
│   ├── app/                   # Next.js routes and pages
│   ├── components/            # Home, account, and meeting UI
│   ├── Dockerfile
│   └── package.json
├── nginx/
│   ├── Dockerfile
│   └── nginx.conf
├── k8s/                       # Kubernetes deployment/service manifests
└── SECURITY_AUDIT.md
```

## Run locally

### Prerequisites

- Node.js 24 (the Dockerfiles use Node 24)
- npm
- A modern browser with camera and microphone access
- For tests across devices: a network-reachable MediaSoup address and open RTC ports

### 1. Configure and start the backend

```bash
cd backend
npm ci
```

Copy the example environment file:

**Linux/macOS**
```bash
cp .env.example .env
```

**Windows PowerShell**
```powershell
Copy-Item .env.example .env
```

Set the values in `backend/.env`:

| Variable | Purpose |
|---|---|
| `PORT` | Backend HTTP and Socket.IO port; defaults to `4000` |
| `FRONTEND_URL` | Browser-facing frontend origin allowed by CORS |
| `AUTH_SECRET` | Random backend token-signing secret; at least 32 characters |
| `AUTH_BRIDGE_SECRET` | Shared server-only secret for NextAuth sign-in, renewal and revocation, at least 32 characters |
| `TRUSTED_PROXY_IPS` | Optional comma-separated verified proxy addresses. Unset ignores forwarded addresses. |
| `MEDIASOUP_LISTEN_IP` | Local interface on which MediaSoup listens |
| `MEDIASOUP_ANNOUNCED_IP` | Reachable public/LAN IP advertised to remote WebRTC clients |
| `MEDIASOUP_RTC_MIN_PORT` | First port in the MediaSoup RTC range |
| `MEDIASOUP_RTC_MAX_PORT` | Last port in the MediaSoup RTC range |

Generate separate random secrets:

```bash
openssl rand -hex 32
openssl rand -hex 32
```

For localhost-only testing, the example loopback configuration can be used. For LAN or internet participants, configure a reachable announced IP and allow the configured RTC port range through the host firewall and cloud network security rules.

Start the backend:

```bash
npm start
```

The backend health endpoint is `http://localhost:4000/api/health`.

### 2. Configure and start the frontend

Open a second terminal:

```bash
cd frontend
npm ci
```

Create `frontend/.env.local`:

```env
NEXT_PUBLIC_BACKEND_URL=http://localhost:4000
BACKEND_URL=http://localhost:4000
NEXTAUTH_URL=http://localhost:3000
NEXTAUTH_SECRET=<a-separate-random-secret>
AUTH_BRIDGE_SECRET=<same-value-as-backend>
GOOGLE_CLIENT_ID=<optional-google-oauth-client-id>
GOOGLE_CLIENT_SECRET=<optional-google-oauth-client-secret>
```

Google OAuth is optional for local username/password testing. To enable it, create OAuth credentials and configure the exact callback URL in Google Cloud Console.

Start Next.js:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### 3. Verify a meeting

1. Create an account and sign in.
2. Start an instant meeting or schedule one.
3. Join from a second browser profile or another device.
4. Grant camera and microphone permissions.
5. Test public and private admission, join-request approval, moderator controls, and chat.

A successful page load does not prove WebRTC connectivity. For remote devices, the backend must advertise an address reachable by those devices and the configured RTC ports must be reachable. Production browser camera/microphone access requires HTTPS.

## Docker and Kubernetes

Build the versioned images from the repository root:

```sh
docker build -t mediasoup-backend:0.1.0-remediation.1 backend
docker build -t mediasoup-frontend:0.1.0-remediation.1 --build-arg BACKEND_URL=http://backend:4000 frontend
docker build -t mediasoup-nginx:0.1.0-remediation.1 nginx
```

These tags match the local Kubernetes examples. Treat release tags as immutable and pin reviewed deployment images
by digest. The frontend build embeds its public client variables and HTTP rewrite target. The backend image includes
a Python environment for optional ASR. Mount the English model read-only and set `CAPTIONS_MODEL_PATH`.
[Caption setup and resource requirements](docs/live-meeting.md#optional-english-asr)

Before using the templates, verify TLS, allowed origins, secret references, the persistent volume and owner, and
the browser-reachable announced IP and UDP/TCP RTC range. Keep public HTTP ingress at the reverse proxy.
The shared Oracle VM uses a separate host deployment runbook.

## Persistence

Rauma uses JSON accounts and meeting metadata plus local profile images under `data/` (`/data` in the backend image).
Use one backend process on a private durable volume. The server locks the data directory, atomically replaces each
JSON file and keeps a last-known-good copy. Invalid files fail closed. Live media and collaboration remain in memory.
[Backup and recovery](deploy/oracle/README.md#data-backup-and-recovery)

## Oracle Cloud deployment guidance

See [`deploy/oracle/README.md`](deploy/oracle/README.md) for the HTTPS, DNS, Certbot, reverse-proxy, and networking runbook. See [`deploy/oracle/DATA_STORAGE_PLAN.md`](deploy/oracle/DATA_STORAGE_PLAN.md) for the MongoDB Atlas + OCI Object Storage design and migration sequence.


For the specified `VM.Standard.E2.1.Micro`:

- This is a resource-constrained VM profile. Verify the region-specific RAM, CPU and networking quotas with Oracle before deployment.
- Run only the application processes needed: Nginx, Next.js, Express/Socket.IO, and one MediaSoup worker.
- Expose web traffic through TCP 80/443 and expose only the configured MediaSoup RTC UDP/TCP range. Do not expose the backend API port directly to the public internet.
- Configure `MEDIASOUP_ANNOUNCED_IP` to the VM's public IP and validate ICE connectivity from an external network.
- Use HTTPS, backups, logs, monitoring, secret management, and a restart policy.

This VM is suitable for a constrained demo or low-volume experiment, not a high-concurrency video-conferencing deployment. A MediaSoup SFU forwards media for participants, so network egress and CPU load grow with the number of streams and viewers. If considering an ARM-based alternative, verify the current Oracle quotas and validate native dependency compatibility before choosing the deployment architecture.

## Security and privacy

The backend enforces signed authentication tokens, meeting admission decisions and room-scoped media ownership. A private meeting's detailed metadata is withheld from accounts that have not been admitted, although meeting existence and access-request status can still be checked by a user who has its link. Profile images are public to anyone who has their URL; old local images are deleted when replaced or removed.

NextAuth keeps the long-lived backend session credential in its encrypted HTTP-only cookie. The browser receives a
five-minute API/socket credential. Sign-out attempts to revoke that session immediately. Existing tokens are honored
through their recorded expiry unless revoked. Google sign-in uses the verified provider subject. An email match
cannot transfer account ownership. Account deletion requires a password or verified Google reauthentication.

WebRTC encrypts transport to the SFU, where the operator can access media. Server captions require each speaker's
consent. The separate browser caption option can involve the browser’s speech provider. People in a meeting can
capture media independently of Rauma. [Media privacy and controls](docs/live-meeting.md)

## License

No `LICENSE` file is currently present. Add an appropriate license before inviting others to reuse, modify, or distribute this project.

## Acknowledgements

- [MediaSoup](https://mediasoup.org/)
- [WebRTC](https://webrtc.org/)
- [Next.js](https://nextjs.org/)
- [Socket.IO](https://socket.io/)

## Live meeting architecture and local verification

See [Live meeting implementation](docs/live-meeting.md) for the event and permission contracts, browser requirements, and verification commands.
