# GitForMinecraft

One shared Minecraft Java (Fabric) world for a group of friends. **Anyone in the room can
host it, wherever they are** — the world always follows the newest copy.

Built so anyone can use it: no accounts, no Git, no port forwarding, no cost.

1. Install the app → type your Minecraft name → **Create room** (you get a code like `moss-kite-ruby-42`)
2. Friends install it → **Join a room** with that code
3. Whoever wants to play presses **Start**. Everyone else sees the world in Minecraft's
   **Multiplayer → LAN** list, even from another house.

Download page: https://freeminecrafthosting.adiloravingal.com (`site/`, published with GitHub Pages). Not an official Minecraft product.

![A friend hosting from another house — their world shows up in your LAN list](docs/screenshots/remote.png)

| You're hosting | Starting up |
|---|---|
| ![Hosting](docs/screenshots/hosting.png) | ![Loading screen](docs/screenshots/loading.png) |

## How it works

```
             ┌──────────── room on the free Cloudflare backend (cloud/) ────────────┐
             │  latest-version pointer · hosting lock · world backup · who's online │
             │  relay for networks that block peer-to-peer                          │
             └───────────────▲──────────────────────────────▲───────────────────────┘
                             │ live updates (WebSocket)     │
   ┌─────────────────────────┴──────┐  encrypted mesh  ┌────┴───────────────────────────┐
   │ Host's app                     │◀────────────────▶│ Friend's app                   │
   │  runs the Fabric server        │  (Hyperswarm,    │  local port → host's server    │
   │  autosaves every 2 min         │   hole punching) │  announces it in the LAN list  │
   │  serves each autosave          │                  │  keeps a copy of every autosave│
   └────────────────────────────────┘                  └────────────────────────────────┘
```

- **The world is a local git repo** on every computer (the app ships its own git).
  Every save is a snapshot; only changed chunks ever travel.
- **Hosting lock:** claiming it is atomic on the room server, so two people can never host at once.
  Heartbeats keep it alive; ~7 min of silence (and no sign of the host on the mesh) frees it.
- **While hosting:** each autosave goes to friends over the mesh immediately. The cloud gets
  the full world every 10 min when a friend already holds the latest copy, otherwise every autosave.
- **Taking over after a crash:** the new host asks the cloud *and every online friend* for the
  newest autosave of the session and starts from that. If the newest copy is only on an offline
  laptop, at most ~2 minutes are lost.
- **No history piles up:** the cloud keeps the latest 3 versions; each host keeps the last
  5 sessions as local backups (*Backups → Restore*).
- **Joining from anywhere:** the friend's app opens a local port, tunnels it through the mesh to the
  host's server, and announces it like "Open to LAN". Same Wi-Fi is detected and used directly.

## Code map

| Path | What |
|---|---|
| `src/core/host.js` | the brain: lock, sync, hosting, takeover, settings, backups |
| `src/core/cloud.js` | room remote (talks to `cloud/`), live updates |
| `src/core/mesh.js` | peer-to-peer mesh + relay fallback + TCP tunnels |
| `src/core/lanshare.js` | read-only snapshot server (git smart-HTTP), speed-capped |
| `src/core/runtime.js` | downloads Java (Adoptium) and Minecraft/Fabric with resume + progress |
| `src/core/gitbin.js` | bundled git (dugite), system git for GitHub mode |
| `ui/` | the app UI; `ui/scene.js` draws all artwork (no third-party images) |
| `cloud/` | Cloudflare Worker + Durable Object backend ([cloud/README.md](cloud/README.md)) |
| `site/` | download, install help, privacy and FAQ page |

## Develop

```bash
npm install
npm start                 # desktop app
npm run headless          # same app in your browser
cd cloud && npm run dev   # local room server; run the app with GFM_CLOUD_URL=http://127.0.0.1:8787
```

## Release

```bash
npm version minor         # bumps package.json and tags vX.Y.Z
git push --follow-tags    # GitHub Actions builds Mac (Apple + Intel), Windows, Linux → GitHub Release
```

Windows and Linux update themselves; Mac shows a "New version · Download" button
(automatic Mac updates need a paid Apple Developer ID).

Builds are unsigned (free), so the first launch shows an "unknown developer" warning —
`site/` has a picture guide. Mac builds are ad-hoc signed, so macOS offers **Open Anyway**
rather than calling the app damaged.

## Advanced: GitHub repository instead of a room

Still supported (Setup → *Advanced*). Needs a GitHub account (13+), Git with SSH keys or a token.
The repo's `main` branch is replaced on every save, so don't protect it against force pushes.

## License

MIT — see [LICENSE](LICENSE).

## Limits of the free setup

- Cloud backup up to 250 MB per room (5 GB across all rooms); unused rooms are deleted after 90 days.
- ~100k requests/day on the free Cloudflare plan — plenty for dozens of active rooms.
- The relay (for networks that block peer-to-peer) counts against that budget; direct links don't.
