# GitForMinecraft

> **Rooms (default):** create a room, share the code (`moss-kite-ruby-42`), and anyone in
> the room can host the world. No accounts needed. The world is backed up on a free
> Cloudflare backend you deploy once (see [`cloud/README.md`](cloud/README.md)).
> **GitHub repositories** are still supported as an advanced option (GitHub requires users to be 13+).

Turn a GitHub repository into an "almost always online" Minecraft Java (Fabric) server.
Whoever opens the app can host. The world syncs through GitHub, so the next person
always continues where the last one stopped.

Works on **macOS, Windows and Linux**.

## How it works

```
 GitHub repo (only the LATEST world, no history)     Your app
 ├── mcsync.json        shared settings           ◀── version / RAM / autosave
 ├── .mcsync/lock.json  who is hosting + heartbeat ◀── checked before anyone can start
 └── server/            world, configs, mods/
```

1. **Open the app.** It shows either *"Alice is hosting, join at 192.168.1.20"* or **Start server**.
2. **Start.** Get the newest world (from GitHub, or from a newer Wi-Fi copy on your laptop), claim the lock on GitHub (if someone beat you to it, you join them instead), launch Fabric.
3. **While hosting, every autosave (default 2 min):**
   - `save-off` → `save-all flush` → local snapshot → `save-on`
   - Friends' apps on the same Wi-Fi **pull the changes straight from the host** (speed-capped, one at a time, low priority, so the game isn't affected).
   - GitHub gets the **full world every 10 min** if at least one friend already has the latest copy, otherwise **every autosave**. In between, only a tiny heartbeat is uploaded.
4. **Stop or quit.** Stop the server, upload the final world, release the lock, and keep a local backup.
5. **Host's laptop died?** After about 7 minutes the lock counts as dead (sooner if friends can see over Wi-Fi that the host is gone). Anyone can **Take over**, automatically using **the newest copy**: their own Wi-Fi copy or GitHub's. The crashed host's un-uploaded work is never deleted. If it conflicts with the newer world, it goes to a `backup/<name>-<time>` branch.

**GitHub never builds up history.** Every upload *replaces* the previous one, so the repo stays about the size of the world. A friend who hasn't opened the app for months downloads at most the current world. Rollback comes from the **local backups** (the last 5 sessions on whoever hosted, via *Backups → Restore*).

The server also announces itself on your network the way "Open to LAN" does, so it shows up automatically in everyone's **Multiplayer** list.

**Keep the app open while you play**, even if you're not hosting. Closing the window keeps it running in the menu bar / system tray. That gives everyone an up-to-date Wi-Fi copy and near-instant handovers.

## Setup (once)

1. Create a **private repo** on GitHub.
2. **Add your friends:** repo → *Settings → Collaborators → Add people* → their GitHub username.
   They accept the invite from their email (or github.com/notifications). Collaborators get push access, which is required to host.
3. Everyone installs **[Git](https://git-scm.com/downloads)**. Java and the Minecraft/Fabric server are downloaded automatically.
4. Each person connects GitHub **one** of these ways:
   - **SSH (recommended):** add their SSH key on GitHub (*Settings → SSH and GPG keys*), then paste the SSH URL `git@github.com:owner/repo.git` in the app.
   - **HTTPS + token:** paste `https://github.com/owner/repo` and a fine-grained token (*Contents: Read and write* on that repo). Stored only on that computer.
5. The first person picks the Minecraft version, RAM and all server settings (difficulty, game mode, seed, whitelist…) and clicks **Create world**. You can also import an existing singleplayer world.

## Settings

The **Settings** tab edits everything later:
- **Server:** every `server.properties` option, with explanations. Unknown or mod-specific keys appear under *Advanced*.
- **Players:** whitelist and operators work even when nobody is hosting (looked up via Mojang). Kick and ban work while hosting.
- **Version & performance:** Minecraft/Fabric version, RAM, autosave interval.
- **This computer:** repo URL, your name, token, join address.

Settings can be changed when nobody is hosting, or by the current host (then press **Restart**).

## Mods

Use **Open mods folder**, drop in Fabric server mods (`.jar`), then either:
- add them while you're hosting (they upload with the next autosave; restart the server to load them), or
- press **Push my changes** while nobody is hosting.

Fabric uses mods, not Bukkit/Paper plugins. Anything client-side, each player installs in their own Minecraft.

## Running it

```bash
npm install
npm start            # desktop app (Electron)
npm run headless     # same app, UI in your browser (good for a Linux box)
npm run dist         # build an installer for this OS → dist/
```

Push a tag like `v1.0.0` (or run the workflow manually) and GitHub Actions builds
installers for macOS (`.dmg`), Windows (`.exe`) and Linux (`.AppImage`, `.deb`).
The builds aren't code-signed, so macOS needs right-click → Open the first time and
Windows SmartScreen needs "More info → Run anyway".

## Good to know

- **Firewall:** the first time someone hosts, allow **Java** and **GitForMinecraft** through the firewall on *private networks* (macOS/Windows will ask). Java is for players; the app is for Wi-Fi sync (port 25580).
- **Wi-Fi that blocks devices from seeing each other** (common on campus/hostel Wi-Fi): then neither joining nor Wi-Fi sync works. Test with a phone hotspot. Sync still works through GitHub.
- **Branch protection:** the app replaces `main` on every upload, so don't enable "block force pushes" on `main`.
- **Don't edit files in the repo while someone else hosts.** Use *Push my changes* when nobody is hosting.
- Local data lives in `~/.gitformc/` (world copy, downloaded Java/Fabric, settings, backups).
