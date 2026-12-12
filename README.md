# SyncPlay – Listen Together 🎧

A private "listen together" music room. The host creates a room and shares a secure invite link. Friends ask to join, and the host approves or rejects each request. After that, every phone and laptop in the room plays the same song at the same moment.

**Stack:** Node.js + Express (backend, room management), Socket.IO (real-time sync), YouTube IFrame Player API (music source), plain HTML/CSS/JS frontend (no build step).

---

## Features

| | |
|---|---|
| 🔒 Private rooms | Room IDs and invite codes are random tokens from `crypto.randomBytes` (48–144 bits). Invite codes sit in the URL `#fragment`, so they never reach server logs. |
| ✅ Host approval | Join requests show up live on the host's screen. Only the host can approve or reject. Credentials are compared in constant time. |
| 🔁 Rotate invite | "New link" turns off the old invite. Members already inside stay connected. |
| 🎛️ Host-only control | Play, pause, seek, next/previous, queue add/remove/reorder, kick members, close room. The server enforces all of these; hiding buttons alone wouldn't be enough. |
| ⏱️ Real sync | The server stores `{isPlaying, position, updatedAt}`. Each device measures its clock offset to the server (NTP-style ping, lowest round trip wins) and corrects any drift over 0.6 s. |
| 🕒 Late joiners | Someone who joins mid-song starts at the exact current position. |
| 🔌 Reconnects | Members and the host are remembered on their device. Refreshing or losing signal rejoins them automatically. |
| 👋 Leave anytime | Members can leave. The host can remove people or close the room for everyone. |
| 📱 Mobile-first | Works on Android Chrome, iPhone Safari and desktop. Shows lock-screen song info (Media Session) and supports install-to-home-screen. |

### About the music source
SyncPlay uses the **official YouTube embedded player**. Embedded playback is licensed: YouTube allows it for any video whose owner enabled embedding, and ads/royalties go to the rights holders. The host pastes any **YouTube or YouTube Music** link. Songs that block embedding are detected and skipped automatically.

YouTube's terms say the player must stay visible and can't be covered or hidden, so the video appears inside the artwork card. Everyone's playback is driven only by SyncPlay's synced controls.

Why not Spotify or Apple Music? Their SDKs require every listener to have a **Premium account** and log in. They also don't allow one person to stream to others. YouTube works for everyone, with no account needed.

---

## Run locally

```bash
npm install
npm start          # http://localhost:3000
```

**Test with phones on the same Wi-Fi:** find your PC's IP (`ipconfig` on Windows) and open `http://<your-ip>:3000` on the phones.

**Get an instant public link from your own PC** (good for a quick test with friends anywhere):
```bash
npx cloudflared tunnel --url http://localhost:3000
```
It prints an `https://….trycloudflare.com` link. Share it. The link works for as long as your PC and that command keep running.

---

## Deploy (permanent public link) – Render, free

1. Create a new GitHub repository (e.g. `syncplay`) and upload all the files in this folder (not `node_modules`).
   *GitHub website: **Add file → Upload files**, drag the folder contents in, then **Commit**.*
2. Go to **https://render.com**, sign up with GitHub, then **New + → Blueprint**.
3. Pick your `syncplay` repo. Render reads `render.yaml`, so click **Apply**.
4. Wait about 2 minutes. Your app is live at `https://syncplay-xxxx.onrender.com`. That's your shareable link.

Notes for the free plan:
- The service sleeps after 15 minutes with nobody connected. The first visit after that takes about 30–50 s to wake it up. An active room keeps it awake.
- Rooms are kept in memory, so restarting or redeploying ends any open rooms (create a new one). Upgrade to a paid instance if you want it always on.

### Other hosts
- **Railway:** New Project → Deploy from GitHub repo. It detects Node automatically. Then Settings → Networking → Generate Domain.
- **Fly.io / any Docker host:** a `Dockerfile` is included. `fly launch` → `fly deploy`.
- **A VPS:** `npm install --omit=dev && PORT=80 node server.js` (or run it under pm2), behind Nginx with WebSocket upgrade headers enabled.

Any host works as long as it supports **WebSockets** and runs **one instance**. Rooms live in memory. To run several instances you'd add the Socket.IO Redis adapter and a Redis room store.

---

## How to use

1. **Host:** open the site → enter your name → **Create private room** → tap **Start listening** → **Invite** → Copy/Share the link (WhatsApp etc.).
2. **Friend:** opens the link → enters a name → **Request to join** → waits.
3. **Host:** **Requests** tab → ✓ approve or ✕ reject.
4. **Friend:** taps **Tap to start listening** once (phones only play sound after a tap). From then on, playback follows the host automatically.
5. **Host:** paste YouTube links in **Queue** → play, pause, seek, skip. Every device follows within a fraction of a second.

---

## Project structure

```
server.js            Express + Socket.IO: rooms, approvals, playback state, security checks
public/index.html    App shell (all views) + icons
public/styles.css    Dark premium theme, animations, responsive layout
public/app.js        Client: routing, join flow, real-time UI, YouTube player sync engine
render.yaml          One-click Render deployment
Dockerfile           Container deployment
```

### Socket events (for developers)
`host:auth`, `member:auth`, `join:request`, `join:decide`, `join:cancel`, `member:leave`, `host:kick`, `host:rotate-invite`, `host:close`, `ctl:play|pause|seek|load|next|prev|add|remove|move`, `track:ended`, `track:error`, `track:meta`, `time:ping` → server pushes `state`, `members`, `pending`, `notify`, `join:approved`, `join:rejected`, `kicked`, `room:closed`.
