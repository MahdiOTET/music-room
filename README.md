# Music Room

Listen together on your local network. One computer hosts, the others join.

## Install with one command
Needs Node.js 22 or newer. Run it from this folder.

| System | Command |
|---|---|
| Windows | double-click `install-windows.bat` |
| macOS | `bash install-macos.command` |
| Linux (Ubuntu, Debian) | `bash install-linux.sh` |

## Run it
1. Install Node.js 22 or newer.
2. In this folder: `npm install`, then `npm start`.

## Build an installer
Run `npm run dist` on the system you are building for. The result is in `dist/`.
To build all three at once, push this folder to GitHub and run the "Build and release" workflow, or push a tag such as `v0.1.0`. It publishes a release with the apps attached.

## Use it
- **Host:** enter a room name and press Create room. Add songs (button or drag and drop), or choose PC sound.
- **Listen:** open the app on the same network and press Join. If the room is not listed, type the address shown on the host's screen.
- **Who can add songs:** only the host, listeners suggest, or everyone.
- **Speaker sync:** raise or lower it until the host's speakers line up with the others (playlist only). The default already matches the listeners' audio buffer.

## Per system
- **Windows:** allow the app on *private networks* when the firewall asks. An unsigned app shows a SmartScreen warning.
- **macOS:** PC sound needs macOS 14.2 or later and the "System Audio Recording" permission. An app that is not notarized must be allowed in System Settings > Privacy & Security.
- **Linux:** PC sound needs `parec` (package `pulseaudio-utils`); it works with PulseAudio and PipeWire.
- **Firewall:** the app uses UDP 41234 (finding rooms) and TCP 41235 (rooms, audio and uploads).

## Good to know
- Audio is encoded once on the host as Opus (128 kbps, stereo) and sent to every listener, so more listeners do not add encoders. Listeners buffer about 50 ms of audio; the buffer grows briefly after a stall and settles back down.
- The sound bars draw at most 30 frames per second and stop while playback is paused, on the start screen, or while the window is minimised.
- In PC sound mode the host hears the original immediately and listeners hear it a moment later.
- There is no password and the traffic for joining and uploads is not encrypted. Use it on networks you trust.
- Uploaded songs are deleted when the room closes.
