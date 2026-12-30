# Music Room

**Listen together on your local network — straight from a browser.**

One person starts a small server; everyone else joins with a link or QR code. Songs stay on the device of the person who added them: the room only relays encoded audio, so there are no uploads, no accounts and no cloud.

[![Release](https://img.shields.io/github/v/release/MahdiOTET/music-room)](https://github.com/MahdiOTET/music-room/releases/latest)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-3c873a)
![Platforms](https://img.shields.io/badge/Windows%20%7C%20macOS%20%7C%20Linux-lightgrey)

![Music Room room view](docs/screenshots/room.png)

---

## What it ships

Music Room is a complete shared-listening experience for a LAN party, home, office or dorm room:

### Rooms & hosting
- **Create, join and browse rooms** from the lobby. Every room has its own link (`/r/<id>`) and QR code.
- **Menu without leaving** — browse other rooms while staying connected; playback keeps going and one **Return to room** card brings you back.
- **Host controls** — add-song mode (host only / members suggest with host approval / everyone), play, pause, skip, seek, remove songs, stop PC sound, and hand over the room.
- **Host recovery** — a private recovery link can be copied from Settings; anyone opening it becomes host. If the host is gone for 30 minutes, a member can **Claim host**.
- **Rename** — the host can rename the room; anyone can rename themselves from the Members tab.
- **Multi-room** — one server can host several rooms at once, each with its own roles, playlist and playback.
- **Persistence & cleanup** — rooms, playlists, roles and settings survive a server restart. Songs from owners away for 30 minutes are removed; a room deletes itself one hour after the last person leaves.

### Queue & playback
- **Local-first music** — add songs from your own device. Only title, artist, duration and a small cover image go to the server; the audio file stays on your computer and is streamed when the song plays.
- **One encode, everyone listens** — the song's owner encodes it once as Opus (128 kbps stereo); the server relays the same packets to everyone, including the owner.
- **Synced player** — shared timeline, seek, and a small adaptive jitter buffer (~50 ms, up to 150 ms) so every browser plays the same stream.
- **Queue tools** — search by song, artist or person; **Shuffle**; **Repeat** (off / all / one); drag-and-drop reorder with a left grip handle (or ↑/↓ keyboard reorder); **Remove my songs**; merged **Clear** menu for *Clear unavailable* and *Clear playlist* with confirmation dialogs.
- **Unavailable songs** — if an owner disconnects, their songs fade to unavailable and are skipped; a short grace period lets a quick refresh resume the current song.
- **Dynamic cover art** — the current cover's colours tint the room background, ambient glow and panel highlights. In playlist mode the 1.5× cover sits in front of a spinning record that peeks out on its right. PC sound swaps in a live waveform visualizer.
- **Confirmations & undo-friendly actions** — destructive actions (clear playlist, clear unavailable, remove my songs, leave room, stop PC sound) ask first in an accessible dialog.

### PC sound sharing
- Any member can share their computer's sound; the host approves the switch from playlist to PC sound.
- If someone is already streaming, a member can send a **handover request** directly to that streamer (only they need to accept; the host can still stop any stream at any time).
- Requests expire after 5 minutes and the requester is told.
- Playlist playback pauses in place and resumes automatically when PC sound ends.
- The streamer's tab mutes the room playback locally so the stream does not echo back into the system capture; a near-ultrasonic pilot tone keeps a silent/background tab from being throttled by Chrome or Edge.

### Members, sharing & mobile
- **Queue / Members tabs** inside the right panel; Members lists everyone with Host / You / Sharing PC badges and lets you rename yourself from your row.
- **Share popover** with copyable room links (every LAN address) and a room QR code; on phones it also offers the native share sheet. The lobby shows server addresses and a server QR code.
- **Phone-ready** — single-column room and lobby, compact header with Leave on the title row, sticky Queue/Members tabs, grip-handle drag reorder with page auto-scroll, safe-area insets, larger touch targets and no horizontal overflow from 320px up. Add songs opens the phone's file picker and plays on the host phone; audio unlocks from the "Click to turn on sound" button and resumes when you return to the tab. PC sound is a desktop feature and the phone UI explains that when tapped.

---

## Gallery

| Room with cover-art theme | Dynamic palette follows the new song |
|---|---|
| ![Room](docs/screenshots/room.png) | ![Ocean palette](docs/screenshots/room-ocean.png) |

| Members tab | Settings popover (copy-only recovery link) |
|---|---|
| ![Members](docs/screenshots/members.png) | ![Settings](docs/screenshots/settings.png) |

| Menu without leaving the room | Phone room |
|---|---|
| ![Menu](docs/screenshots/menu.png) | <img src="docs/screenshots/phone-room.png" width="320" alt="Phone room"> |

<p align="center">
  <img src="docs/screenshots/phone-menu.png" width="320" alt="Phone menu">
</p>

---

## Quick start

Needs **Node.js 22 or newer** and a computer that stays on while the room is in use.

| System | Command |
|---|---|
| Windows | double-click `install-windows.bat` |
| macOS | `bash install-macos.command` |
| Linux (desktop) | `bash install-linux.sh` |

Or manually, in this folder:

```bash
npm install
npm start
```

The console prints addresses like `https://localhost:41235` and `https://192.168.1.20:41235`. Install scripts open the browser for you.

1. **Start the server** on the machine that will host the room.
2. **Share the LAN address** (or click **Share** inside a room for its link and QR code). Others on the same network open it in a browser.
3. **Create a room** — you become its host. Everyone else joins from the lobby or room link.

### First-time browser warning

The first time a browser opens the `https://` address it shows a certificate warning. This is expected: the server makes its own certificate because browsers only allow audio sharing and music capture on secure pages. Choose **Advanced → Proceed** once per browser and device. No domain, account or external service is needed.

### Firewall

If Windows Firewall asks, allow Node.js on private networks. If other devices still cannot connect, allow **TCP port 41235** in an administrator terminal:

```powershell
New-NetFirewallRule -DisplayName "Music Room (TCP 41235)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 41235 -Profile Private
```

Only TCP port 41235 is used (HTTPS, WebSocket and audio — no UDP discovery, no uploads).

---

## Built on what

Music Room is deliberately small and self-contained: **no frontend framework, no bundler step for the app, no database, no cloud services**.

| Layer | What it uses | Why |
|---|---|---|
| **UI** | Vanilla HTML, CSS and JavaScript | Fast to load, zero build pipeline, works for years |
| **Audio capture & playback** | Web Audio API, AudioWorklet (PCM tap), WebCodecs `AudioDecoder` / `AudioEncoder` | Browser-native Opus encode/decode with low latency; no native app needed |
| **Transport** | HTTPS + WebSocket (`ws`) over one TCP port | Works through LAN firewalls and proxies, one connection for state and audio |
| **Server** | Node.js 22+, built-in `https`, `ws` WebSocket server | Single lightweight process, no external runtime |
| **TLS** | `selfsigned` generated per LAN IP | Secure context for WebCodecs without user setup |
| **Media metadata** | `music-metadata` (bundled into `public/vendor/` with esbuild) | Reads title, artist, duration and embedded cover locally in the browser |
| **QR codes** | `qrcode` on the server | Share room and server addresses from phones |
| **Storage** | JSON files in `data/rooms/<id>.json` | Room state survives restarts with no database to install |
| **Design** | System font stack, inline SVG icons, CSS gradients and custom properties | No external assets or font CDN; cover colours drive the theme |

### How audio flows

```mermaid
flowchart LR
    File["Song file on the owner's device"] --> Enc["Owner's tab<br/>AudioEncoder · Opus 128 kbps"]
    Enc -->|"WebSocket binary packets"| Srv["Music Room server<br/>Node.js · HTTPS + WSS relay"]
    Srv -->|"same packets"| A["Owner's tab<br/>AudioDecoder · jitter buffer"]
    Srv -->|"same packets"| B["Listener tabs<br/>AudioDecoder · jitter buffer"]
    Srv -.->|"room state JSON"| All["Rooms · roles · queue · PC sound"]
```

- The owner's browser encodes the file **once**; the server never decodes or stores audio.
- Listeners play the relayed stream with a small adaptive jitter buffer (~50 ms base, up to 150 ms) so every tab stays in sync.
- PC sound works the same way: the streamer captures system audio with `getDisplayMedia`, encodes Opus once and relays it; the video track is never read or sent.

### Design basis

- **Local-first ownership** — music stays on the machine that added it; the server only carries metadata and relayed audio.
- **Link-only joining** — no installs, no sign-up; a browser token is the identity and the recovery link is the host key.
- **Hosted like a LAN appliance** — run one small server, share one URL. Everything is scoped to the local network.
- **Secure by default without setup** — self-signed HTTPS unlocks browser audio APIs on a LAN without requiring a domain or certificate authority.
- **Previously an Electron app** — v0.1.0 was a desktop Electron build. Since **v0.2.0** Music Room is the browser/server app in this repository; v0.1.0 is not compatible.

---

## Browser support

| Browser | Listen | Add songs | Share PC sound | Files survive a refresh |
|---|---|---|---|---|
| Chrome, Edge (desktop) | yes | yes | yes — system or tab audio | yes — pick files with *Add songs* and allow access again when asked |
| Firefox (recent desktop) | yes | yes | tab audio only | no |
| Safari 26+ (macOS 26+) | yes | yes | no | no |
| Chrome on Android | yes | yes | no — needs a computer | no |
| Safari 26+ (iOS 26+), best effort | yes | yes | no | no |

WebCodecs and PC-sound capture need an up-to-date browser on an `https://` page. Firefox and Safari cannot restore local files after a refresh — the app warns you; **use Chrome or Edge on a computer if you want your songs to survive a refresh**. On phones the layout adapts to a single column with larger touch targets; add songs opens the phone's file picker and the Share popover offers the native share sheet. Locking the phone or leaving the browser usually stops its audio, and system-sound sharing stays a computer feature — tapping *Share PC sound* on a phone explains why.

---

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `41235` | HTTPS port (falls back to a free port if busy) |
| `MUSIC_ROOM_DATA` | `./data` | Where room JSON and the self-signed certificate are kept |
| `MUSIC_ROOM_OPEN` | unset | Set to `1` to open the local address in the browser after starting |

## Data and privacy

- Audio is never stored on the server and music files are never uploaded.
- `data/rooms/<roomId>.json` holds each room's name, mode, playlist metadata, small covers and host code. A room's files are deleted when the room closes.
- `data/cert.pem`, `data/key.pem` and `data/cert-info.json` are the server's self-signed certificate; it is remade automatically when the machine's network addresses change.
- There are no user accounts. Identity is a browser token and the host recovery link. Use it on networks you trust.

## Known limits

- **PC sound** needs Chrome or Edge on a computer (system audio capture); mobile browsers cannot share system sound, and Firefox/Safari can usually share a tab's audio only.
- Phones are best-effort listeners and can add songs from local files, but the browser cannot restore those files after a refresh; screen lock or backgrounding can stop audio.
- The recovery link copied from Settings is a bearer key — keep it private. The raw URL is never displayed in the UI.
- This is a LAN tool, not an internet service: do not port-forward the server to the public internet.

---

## Development

```bash
npm test              # server protocol tests (rooms, roles, playback, PC sound, cleanup, persistence)
npm run build:vendor  # rebuild public/vendor/music-metadata.js when music-metadata changes
```

Folders: `server/` (HTTPS + WebSocket hub in `index.js`, rooms in `hub.js`, certificate in `tls.js`, storage in `store.js`), `public/` (web UI, audio engine and PCM tap worklet), `test/`, `scripts/`, `docs/screenshots/`.

See the [releases page](https://github.com/MahdiOTET/music-room/releases) for downloadable zips (latest: **v0.4.1**).
