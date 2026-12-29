# Music Room

Listen together on your local network from a browser. One person runs a small server; everyone else opens a link — no app to install. Music stays on the computer of the person who added it: only the encoded audio is sent to the room.

## Start the server

Needs Node.js 22 or newer and a computer that stays on while the room is in use.

| System | Command |
|---|---|
| Windows | double-click `install-windows.bat` |
| macOS | `bash install-macos.command` |
| Linux (desktop) | `bash install-linux.sh` |

Or manually, in this folder:

```
npm install
npm start
```

The console shows addresses like `https://localhost:41235` and `https://192.168.1.20:41235`. The install scripts open the browser for you.

**The first time a browser opens the `https://` address it shows a certificate warning.** That is expected — the server makes its own certificate, and browsers only allow audio sharing on secure pages. Choose **Advanced → Proceed** once per browser and device. (Using HTTPS keeps the LAN traffic private. There is no domain or account to set up.)

If the firewall asks, allow Node.js on private networks. If other devices still cannot connect, allow TCP port 41235 in Windows Firewall (run in an administrator terminal):

```
New-NetFirewallRule -DisplayName "Music Room (TCP 41235)" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 41235 -Profile Private
```

Only TCP port 41235 is used (HTTPS, WebSocket and audio — no UDP discovery or uploads).

## How it works

- **Lobby:** the first page lists open rooms and lets you create one. Each room has its own link (`/r/<id>`) and QR code; scan the QR from a phone or copy the link.
- **Menu without leaving:** press **Menu** in the room (or the browser Back button) to browse open rooms while staying connected. Playback and your songs keep going, and a **Return to room** card takes you back. Creating or opening another room asks before leaving the current one.
- **Rename:** the host can rename the room with the pencil button next to its name. Anyone can rename themselves from the **Members** tab by clicking their own row.
- **Host:** whoever creates a room is its host. The **Settings** button in the header (next to Share and Menu) opens the room settings: who can add songs (only the host / members suggest and host approves / everyone), a **Copy recovery link** button (the link itself is never displayed), and *Claim host* after 30 minutes. The host controls play, pause, skip and the timeline, can remove any song, stops PC sound streams, and can hand over the host role with the private recovery link.
- **Queue and Members tabs:** the right panel switches between the **Queue** and the **Members** list (everyone in the room with Host / You / Sharing PC badges).
- **Playlist controls:** the queue has a search box that filters by song, artist or person. The host can shuffle, cycle repeat (off / all songs / one song), reorder songs by dragging the handle at the left of a row (or focusing it and using ↑/↓), clear unavailable songs, clear the whole playlist, and remove their own songs. Bulk clear actions, removing your songs, stopping PC sound and leaving ask for confirmation first. Shuffle and repeat are saved with the room.
- **Adding songs:** choose songs from your own device. Only their title, artist, duration and a small cover image are sent to the server. The audio file stays on your computer and is streamed when your song plays.
- **Playing:** the host plays a song and the browser that owns it encodes it once as Opus (128 kbps stereo). The server relays the packets to everyone, including the owner, so every browser plays the same stream with a small (~50 ms) jitter buffer. Nothing is uploaded. In playlist mode the larger cover art sits in front of a spinning record that peeks out on its right, and the cover's colours tint the room background and ambient glow (the bar visualizer is used only for PC sound).
- **Owner away:** if the owner disconnects, their songs turn gray and are skipped. If their song was playing, the room pauses briefly (so a quick refresh can resume it), then moves on. A song removed because it was skipped stays in the list until the owner restores it.
- **30-minute cleanup:** an owner who stays away for 30 minutes loses the songs they added; everyone is told.
- **Rooms clean themselves up:** one hour after the last person leaves, the room and its saved settings/playlist are deleted. Joining before then cancels the timer. Playlists, host status and settings survive a server restart; playback resumes paused and owners reconnect to make their songs available again.
- **Host absence:** if the host is gone for 30 minutes, any member still in the room can press *Claim host*.

### PC sound

Any member can share their computer's sound; the host must approve it to switch the room from the playlist to PC sound. If someone is already streaming, asking to share sends a **handover request** to that person instead (only they need to accept; the host can still stop any stream at any time). Requests expire after 5 minutes without an answer and the requester is told. If the host is away, a streamer who ignores a request can be cut off by the host when they return.

During PC sound the playlist is paused in place and resumes automatically when the stream ends (the streamer stops, the host stops it, or the streamer disconnects). Only audio is shared. Browsers require a screen or tab to be selected in their own picker to capture system sound — choose **Entire screen** and turn on **Share system audio** (Chrome/Edge on Windows), or share a tab with its audio. The video track is never read or sent.

If you set the Volume slider to 0 on a tab that is sending a song or PC sound, the app keeps a near-ultrasonic pilot tone on that tab's local output so Chrome/Edge does not throttle the stream in the background. Muting the whole browser tab itself may still let the browser slow background playback, so use the in-app Volume slider for silence when the tab owns the current song.

While someone is sharing PC sound, that tab mutes the room's playback locally so its system-audio capture does not loop back into the stream and echo forever. You still hear your PC as usual, but don't open the room in another tab or browser on the same PC as the shared sound while sharing.

### Browsers

| Browser | Listen | Add songs / share PC sound | Files survive a refresh |
|---|---|---|---|
| Chrome, Edge (desktop) | yes | yes | yes — pick files with *Add songs* and allow access again when asked |
| Firefox (recent desktop) | yes | yes | no |
| Safari 26+ (macOS 26+) | yes | yes | no |
| Phones | best effort — recent Chrome on Android, Safari 26+ on iOS 26+ | same, PC sound not available | no |

WebCodecs and PC-sound capture need an up-to-date browser on an `https://` page. In Firefox and Safari the app warns you: local files cannot be restored after a refresh there. **Use Chrome or Edge if you want your songs to survive a refresh**; otherwise re-add the files. The layout adapts to phone screens (single column, larger touch targets), but locking a phone or leaving the browser usually stops its audio.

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

## Development

```
npm test              # server protocol tests (rooms, roles, playback, PC sound, cleanup, persistence)
npm run build:vendor  # rebuild public/vendor/music-metadata.js if music-metadata changes
```

Folders: `server/` (HTTPS + WebSocket hub in `index.js`, rooms in `hub.js`, certificate in `tls.js`, storage in `store.js`), `public/` (web UI, audio engine and the PCM tap worklet), `test/`, `scripts/`.

Version 0.2.0 replaces the old Electron app. The Electron release (v0.1.0) is not compatible with this server.
