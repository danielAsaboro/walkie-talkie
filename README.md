# Walkie Talkie

[![ci](https://github.com/danielAsaboro/walkie-talkie/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/danielAsaboro/walkie-talkie/actions/workflows/ci.yml?query=branch%3Amain)

Push-to-talk for teams on bad networks. When peers are connected you hear each other live. When the link drops, every voice note is kept in a Hypercore and reaches the others the next time any two members meet, even if the person who recorded it is gone by then.

Built on the official [hello-pear-electron](https://github.com/holepunchto/hello-pear-electron) template: Electron for the window, a Bare worker for everything peer-to-peer.

## What this demonstrates

**The problem.** A field team on Nigerian mobile data, observers on election day or volunteers after a flood, loses signal all the time. A call drops and whatever was said is gone. Here every voice note is kept in its speaker's Hypercore, plays live when people are connected, and reaches the others the next time any two members meet, even if the speaker has gone offline. A courier can carry a channel's notes between groups without being able to hear them.

**How it uses the stack.**

- **Hypercore** gives each member an encrypted voice log; every member downloads every log so anyone can pass on anyone's notes.
- **Hyperbee** is a local index of notes, members, read cursors and meta, split with `sub()`.
- **Corestore** derives each channel's storage namespace from the invite.
- **Protomux** gossips voice log keys on a channel beside replication, since Corestore never says which cores exist.
- **Hyperswarm** finds the crew on a topic derived from the invite, and dials members it has met directly with `joinPeer`. While alone it looks the topic up without re-announcing.
- **HyperDHT** runs locally on the LAN in no-internet mode, beaconed to the other devices.

**Runs on** macOS as an Electron app built on hello-pear-electron (UI in Preact, P2P in a Bare worker), and on iPad as an Expo app with the same backend in a Bare worklet.

**State.** Both apps share one Zustand model (`renderer/store.js`, copied to the iPad by `npm run sync` in `mobile/`): a mirror store for backend snapshots, a ui store for sheets, playback and the talk key, and event actions. Screens read it through named hooks (`renderer/state.js`, `mobile/src/state.ts`); `test/store.test.js` covers it in Node against a fake and the mock backend.

**Live calls.** On the Mac, any member can call another member in reach: two-way audio over WebRTC, signalled over the channel's own Hyperswarm connection with no server. See [Live calls](#live-calls).

**Tests.** 47 tests, 224 asserts, all passing; the P2P ones run on a local DHT testnet. `npm run e2e:p2p` runs four real app instances over Hyperswarm, `npm run e2e:call` two of them in a live call.

```bash
npm run install:mac
npm test
npm start
```

**Lessons applied** from my Holepunch video scripts:

- [`cff3289`](https://github.com/danielAsaboro/walkie-talkie/commit/cff32892d478bae6eb973e44ab05b2210a5ea038) Retry with a plain lookup, leave announcing to Hyperswarm (Hyperswarm script, 16:13)
- [`a7eedb1`](https://github.com/danielAsaboro/walkie-talkie/commit/a7eedb1b39c27891b9c9098f2ef8507c616d8e12) Close a channel by destroying its own discovery sessions, not `swarm.leave` (Hyperswarm script, 17:16)

## Design phase

`npm start` runs the real P2P backend. `npm run start:mock` runs the interface on `renderer/mock.js` instead, which fakes peers and can jump to any state. Press Cmd+Shift+D in the app to jump between states, or open one directly:

```sh
WT_SCENARIO=channel-live npm start
WT_CAPTURE=design/screens npm start -- --storage /tmp/walkie-talkie/capture   # screenshot every state
```

Direction, references, icon and screenshots live in `design/`.

## Tests

```sh
npm test         # Room on a local DHT testnet: live, relay, names, presence, delivery, encryption
npm run e2e      # clicks through every screen of the desktop app (mock backend)
npm run e2e:p2p  # three real app instances over Hyperswarm: Ada creates a channel and talks,
                 # Bayo joins and replies, Ada quits, Chidi joins and still gets Ada's note via Bayo
npm run e2e:call # two instances, fake microphones: Ada calls Bayo, both connect and receive audio,
                 # Ada mutes (levels drop to 0), hangs up, then push-to-talk works again
```

The call e2e opens two real windows; it doesn't run headless.

### Mac and iPad

The iPad app is in `mobile/` (Expo + react-native-bare-kit) and runs the same `workers/lib` backend in a Bare worklet.

```sh
cd mobile && npm run bundle            # worklet bundle + native addons
cd ios && xcodebuild -workspace WalkieTalkie.xcworkspace -scheme WalkieTalkie \
  -configuration Release -sdk iphonesimulator -derivedDataPath build IPHONEOS_DEPLOYMENT_TARGET=15.1 build
```

Then start the Mac side with `WT_E2E_ROLE=mac` (see `renderer/e2e-p2p.js`), join its invite on the iPad and talk. Every device records AAC so every device can play every note.

## Run it

```sh
npm run install:mac   # once
npm start             # first window
npm run start:b       # second window, separate storage, same Mac
npm test              # store-and-forward tests on a local DHT testnet
```

In the first window pick a name and press **New channel**, then **Copy invite**. In the second, paste the invite and **Join**. Hold the button (or Space) to talk.

To see store-and-forward: talk in window A, quit A, start a third instance with `npm start -- --no-updates --storage /tmp/walkie-talkie/c` and join. B hands over A's note.

## How it works

```
renderer (Preact + htm, no build)        workers/main.js (Bare)
  MediaRecorder, 250ms opus slices  ──▶   Room
  MediaSource live playback        ◀──     ├─ voice log: Hypercore, one per member, encrypted
                                           ├─ index: local Hyperbee (notes, members, read cursors)
                                           └─ members channel: Protomux message on each connection
                                         Hyperswarm topic = hash(invite)
```

| Piece             | Where                     | What it teaches                                                                                                                             |
| ----------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Invite            | `Room.create()`           | A random 32-byte key. Topic, encryption key and storage namespace are all derived from it with `crypto.namespace`                           |
| Voice log         | `room.local`              | Single-writer Hypercore. Blocks are `PROFILE`, `CHUNK` (~250ms audio) and `END`, encoded with compact-encoding in `workers/lib/messages.js` |
| Encryption        | `_voiceLog()`             | Hypercore 11 block encryption, `encryption: { key }`. A peer without the invite relays ciphertext                                           |
| Key exchange      | `_attach()` / `_onkeys()` | Corestore never announces which cores exist, so peers gossip voice log keys over a Protomux channel next to Hypercore's own                 |
| Store-and-forward | `_read()`                 | Every member `download({ start: 0, end: -1 })`s every log, so anyone can serve anyone's notes                                               |
| Live vs missed    | `_apply()`                | A note is live only when its first chunk arrives while we're caught up with that log; a backlog sync is a missed note                       |
| Local view        | `index` Hyperbee          | Notes, heard flags and per-log cursors, so restarts don't replay everything                                                                 |

## Live calls

A member in reach can be called from channel info (the phone button beside them). The other side accepts or declines; a call is two-way audio until either hangs up.

```
 Mac A                                                        Mac B
 renderer                                                     renderer
  call.js (state machine) ── ui store: call, callStats          call.js
  rtc.js  RTCPeerConnection ◀═══════ SRTP audio (UDP, ICE) ═════▶ RTCPeerConnection
     │ call-signal (JSON over IPC)                                  ▲
     ▼                                                              │
 Bare worker: Room.signal() ─── Protomux message on the ─────▶ Room._onsignal()
              signed with A's      channel's members channel,     checks to, from, signature,
              voice log key        Hyperswarm connection (Noise)   then emits to B's window
```

**Signalling.** Offer, answer, ICE candidates and call control (`ring`, `accept`, `decline`, `busy`, `hangup`, `restart`) are messages on the members channel that each channel already opens on every connection (`workers/lib/room.js`). Each names a call id and goes to one member, on the connection that member introduced itself on. The sender signs it with its voice log's key pair over the channel topic, sender, recipient and payload. The receiver drops it unless it is addressed to its own log, comes from the member that connection belongs to, and that member's key signed it for this channel. Couriers can't call. When the member isn't connected, the worker answers `unreachable`.

```
caller                                   callee
mic on, ring          ───────────▶       "Calling you"
                      ◀───────────       accept (mic on, peer connection ready)
offer                 ───────────▶       answer
candidate             ◀──────────▶       candidate        (trickled, queued until a remote description)
connected; on ICE disconnected (after 2 s) or failed:
restartIce + new offer ◀─ restart        (the callee asks, the caller offers)
hangup                ◀──────────▶       hangup | decline | busy
```

The caller makes every offer, ICE restarts included, so the two sides never offer at once. If both call each other at the same moment, the higher member id's call goes ahead and the other side takes it as answered. Ringing ends after 30 s, a call that doesn't connect after 20 s, and one that stays reconnecting for 15 s.

**Why WebRTC needs its own ICE.** Hyperswarm has already holepunched a UDP path between the two devices, but that path belongs to HyperDHT's UDX sockets inside the Bare worker; the renderer's WebRTC stack can't send RTP over it. WebRTC gathers its own candidates on its own sockets, so it has to find a path again. Host candidates come first (same LAN, or same machine in the e2e); one STUN server (`stun.l.google.com:19302` by default) adds the public address. Settings → Calls switches to LAN only (no request to a STUN server), and `WT_STUN=off` or `WT_STUN=stun:host:port` overrides the setting for a run. There is no TURN server, so two devices behind NATs that won't map a port for each other (symmetric or carrier-grade NAT on both ends) can talk on the channel but can't call. A relay over the existing Hyperswarm connection would close that gap.

**State.** The call is the ui store's `call` slice, built by `reduceCall` from events: `callRequested`, `callAccepted`, `callConnected`, `callReconnecting`, `callEnded`, `callCleared`, `muteToggled`, `deviceChanged`. The peer connection, streams and timers stay in `call.js`'s closure. `getStats()` runs every 2 s into `callStats` (RTT, loss, bitrate and audio levels), which only the stats line reads, so a tick redraws nothing else. Screens use `useCall`, `useCallStats`, `useCallDevices` (`renderer/state.js`).

**Media.** The microphone opens with echo cancellation, noise suppression and AGC. Mute disables the track (silence goes out). Changing the microphone mid-call swaps the sender's track with `replaceTrack`, no renegotiation. The speaker can be chosen with `setSinkId`.

**Push-to-talk and calls.** A live call has the microphone. While a call is up the talk key is off ("On a call"), playback stops and notes aren't played aloud; they wait in the channel as missed notes. Starting or answering a call stops a held talk key first. After hang up the key works again (the e2e checks it).

**Limits.** No TURN (above). Audio only; screen share isn't built. 1:1 only, one call at a time (a second caller gets `busy`). Desktop only: the iPad shares the store and state machine but passes no `rtc`, so it has no calls until it has `react-native-webrtc`. Verified on one Mac with two instances; not yet across two machines or real NATs.

**Prior art.** No code was copied. From the [W3C/MDN perfect negotiation pattern](https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Perfect_negotiation): a deterministic tie-break between peers, here on member ids, and settled before any SDP exists. From [simple-peer](https://github.com/feross/simple-peer) (MIT): one opaque signal channel for SDP and trickled candidates, and candidates queued until the remote description is set. Simple-peer destroys a failed connection; this restarts ICE instead. From [Quibble](https://codeberg.org/LTC-GT/Quibble/pulls/48): WebRTC signals over a Protomux channel on Hyperswarm connections, addressed to one peer. This adds signatures and channel binding. [hyperswarm-web](https://github.com/RangerMauve/hyperswarm-web) and discovery-swarm-webrtc use a signalling server, which this avoids.

## Known limits

- Anyone holding the invite can join and read; there is no removal. Rotating means making a new channel.
- Live detection also checks the sender's clock (5s window), so badly skewed clocks show live notes as missed.
- Every member stores every note forever. Pruning old audio (`core.clear`) is the next step.
- `npm start` runs with updates off. `npm run package` and `make` need a real key in `package.json#upgrade` from `pear touch`.

## Next steps

1. Blind peer seeding so notes survive when every member is offline at once (`blind-peering`).
2. Pairing new members with `blind-pairing` instead of passing around the raw invite.
3. Autobase for shared channel state (renames, kicks) with multiple writers.
4. Calls on the iPad with `react-native-webrtc` (the shared store and `call.js` are ready for an `rtc` adapter), and a media relay over Hyperswarm for peers WebRTC can't connect.
