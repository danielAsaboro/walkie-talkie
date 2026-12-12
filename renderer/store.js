// App state in two small Zustand stores, shared by the Mac and the iPad
// (mobile's `npm run sync` copies this file to mobile/src/store.js):
//
// - mirror: what the backend (p2p.js, mock.js or mobile/src/backend.ts)
//   pushes: channels, notes, peers, the profile, the open channel, the mic.
// - ui: what this window owns: the open sheet, the toast, the note playing
//   and the talk key. A level meter tick only touches this one.
//
// Actions are one stable object outside both stores, so selecting state never
// hands a component a function to compare. Handles that can't be serialized
// (the recorder, the playing audio, timers) live in this closure, never in
// state. No DOM, Preact or React imports: test/store.test.js runs this in Node
// against a fake backend, and each app binds its own hooks (renderer/state.js,
// mobile/src/state.ts).
//
// No devtools middleware: it needs the Redux DevTools extension, which neither
// Electron (it would have to be loaded from electron/main.js) nor the iPad app
// has. No persist: the backend already keeps the open channel and the mic.

import { createStore, subscribeWithSelector } from './zustand.js'
import { createCalls, isCallActive } from './call.js'

export { CALL_TIMING, isCallActive, readStats, reduceCall } from './call.js'

// A hold shorter than this sends nothing
export const SHORTEST = 400
const TOAST_MS = 2600
const SHORT_MS = 1400

const idle = { phase: 'idle', level: 0, elapsed: 0 }

// Every snapshot is laid over these, so a key the backend drops (the mock's
// `demo`) doesn't linger from the last one
const MIRRORED = {
  booting: true,
  crashed: false,
  update: null,
  profile: null,
  mic: 'unknown',
  network: null,
  channels: [],
  activeId: null,
  scene: undefined,
  demo: undefined
}

export function mirrorState() {
  // `loaded` turns true with the backend's first snapshot
  return { ...MIRRORED, loaded: false }
}

// `call` is the live call, if any (see call.js); `callStats` its stats line,
// on its own key so a tick redraws only that line; `callDevices` the
// microphones and speakers to pick from during a call
export function uiState() {
  return {
    sheet: null,
    toast: null,
    playing: null,
    recording: idle,
    call: null,
    callStats: null,
    callDevices: null
  }
}

// The audio pieces and the clock are passed in so tests run without a browser.
// `rtc` (renderer/rtc.js) turns on live calls where the backend can signal
// them (`backend.call`); the iPad passes none.
export function createApp({ backend, playNote, recorder, now = Date.now, rtc = null, timing }) {
  const mirror = createStore()(subscribeWithSelector(mirrorState))
  const ui = createStore()(subscribeWithSelector(uiState))

  // One rule for the microphone: a live call has it. While a call is up the
  // talk key is off and notes aren't played aloud; they wait in the channel.
  const onCall = () => isCallActive(ui.getState().call)
  const calls =
    rtc && backend.call
      ? createCalls({
          ui,
          mirror,
          signaling: backend.call,
          rtc,
          now,
          timing,
          say: (text) => actions.say(text),
          hooks: {
            async before() {
              actions.stopPlayback()
              backend.call.hold?.(true)
              await actions.stopTalking()
            },
            after() {
              backend.call.hold?.(false)
            }
          }
        })
      : null

  let queue = []
  let handle = null
  let current = null
  let toastTimer = null
  let toastSeq = 0
  let shortTimer = null
  let talk = null

  function next() {
    const item = queue.shift()
    if (!item) {
      handle = null
      current = null
      ui.setState({ playing: null })
      return
    }
    const id = item.note.id
    const load = backend.loadAudio ? () => backend.loadAudio(item.channelId, item.note) : null
    // Progress can be reported before playNote returns, and after the next
    // note took over; only this note's turn may write it
    const turn = {}
    current = turn
    const mine = playNote(
      item.note,
      (progress) => {
        if (current === turn) ui.setState({ playing: { id, progress } })
      },
      load
    )
    handle = mine
    ui.setState({ playing: { id, progress: 0 } })
    mine.done.then(() => {
      backend.markHeard(item.channelId, id)
      next()
    })
  }

  // Slices go out live once the key has been held long enough to count as a
  // note; a quick tap sends nothing
  function flush(t) {
    if (!t.started && t.held.length) {
      t.started = true
      backend.talk.start(t.channelId, t.mime)
    }
    for (const bytes of t.held.splice(0)) backend.talk.chunk(t.channelId, bytes)
  }

  const actions = {
    // Mirrors the backend into the store; returns the unsubscribe
    connect() {
      const off = backend.subscribe((snapshot) => {
        // A new scenario (or a fresh start) closes whatever sheet was open
        if (snapshot.scene !== mirror.getState().scene) ui.setState({ sheet: null })
        mirror.setState({
          ...MIRRORED,
          ...snapshot,
          network: snapshot.network || null,
          loaded: true
        })
      })
      const offCalls = calls ? calls.subscribe() : null
      backend.start()
      return () => {
        off()
        if (offCalls) offCalls()
      }
    },

    openSheet(sheet) {
      ui.setState({ sheet })
    },
    closeSheet() {
      ui.setState({ sheet: null })
    },

    say(text, tone = 'neutral') {
      clearTimeout(toastTimer)
      ui.setState({ toast: { text, tone, id: ++toastSeq } })
      toastTimer = setTimeout(() => ui.setState({ toast: null }), TOAST_MS)
    },

    // Playback is app-wide: one note at a time, queued like a real radio
    play(channelId, notes) {
      if (onCall()) return
      queue.push(...notes.map((note) => ({ channelId, note })))
      if (!handle) next()
    },
    stopPlayback() {
      queue = []
      if (handle) handle.stop()
    },
    // The note button: stop it if it's the one playing, else queue it
    toggle(channelId, note) {
      const { playing } = ui.getState()
      if (playing && playing.id === note.id) actions.stopPlayback()
      else actions.play(channelId, [note])
    },

    async startTalking(channelId) {
      const { channels, mic } = mirror.getState()
      const channel = channels.find((c) => c.id === channelId)
      if (talk || !channel || channel.notes.some((n) => n.status === 'live')) return
      if (onCall()) {
        actions.say("You're on a call")
        return
      }
      if (mic === 'denied') {
        actions.say('Turn on the microphone in System Settings to talk')
        return
      }
      // A new press cancels the reset left by a quick tap before it
      clearTimeout(shortTimer)
      actions.stopPlayback()
      const begin = now()
      // The note belongs to this channel even if another one opens mid-hold
      const t = { channelId, starting: null, started: false, held: [], mime: null }
      talk = t
      ui.setState({ recording: { phase: 'recording', level: 0, elapsed: 0 } })
      const ondata = backend.talk
        ? (bytes, mime) => {
            t.mime = mime
            t.held.push(bytes)
            if (now() - begin >= SHORTEST) flush(t)
          }
        : null
      try {
        t.starting = recorder.start((level, elapsed) => {
          if (talk === t) ui.setState({ recording: { phase: 'recording', level, elapsed } })
        }, ondata)
        await t.starting
      } catch {
        if (talk === t) talk = null
        ui.setState({ recording: idle })
        actions.micAnswered('denied')
      }
    },

    async stopTalking() {
      const t = talk
      if (!t) return
      talk = null
      // Released before the microphone opened: wait for it, then stop
      await t.starting?.catch(() => {})
      const result = await recorder.stop()
      if (!result || result.duration < SHORTEST) {
        ui.setState({ recording: { ...idle, phase: 'short' } })
        shortTimer = setTimeout(() => ui.setState({ recording: idle }), SHORT_MS)
        return
      }
      // The key stays down until the last slice has gone out
      ui.setState({ recording: { phase: 'recording', level: 0, elapsed: 0 } })
      if (backend.talk) {
        await result.sent
        flush(t)
        if (t.started) backend.talk.end(t.channelId, result)
      } else {
        await backend.sendNote(t.channelId, result)
      }
      ui.setState({ recording: idle })
    },

    // Live calls (call.js). Without calls on this platform these do nothing.
    call: (channelId, memberId) => calls?.start(channelId, memberId),
    acceptCall: () => calls?.accept(),
    declineCall: () => calls?.decline(),
    hangUp: () => calls?.hangUp(),
    toggleMute: () => calls?.toggleMute(),
    pickInput: (deviceId) => calls?.pickInput(deviceId),
    pickOutput: (deviceId) => calls?.pickOutput(deviceId),
    refreshDevices: () => calls?.refreshDevices(),

    // Straight through to the backend, which answers with a new snapshot
    open: (id) => backend.open(id),
    micAnswered: (mic) => backend.setMic(mic),
    finishOnboarding: (name) => backend.finishOnboarding(name),
    rename: (name) => backend.rename(name),
    photoPicked: (data) => backend.setAvatar && backend.setAvatar(data),
    createChannel: (name) => backend.createChannel(name),
    joinChannel: (invite) => backend.joinChannel(invite),
    leaveChannel: (id) => backend.leaveChannel(id),
    localHost: () => backend.localHost(),
    localStop: () => backend.localStop(),
    applyUpdate: () => backend.applyUpdate(),
    restart: () => backend.restart(),
    scenario: (id) => backend.scenario(id)
  }

  return { mirror, ui, actions, canCall: calls !== null }
}

// Selectors, shared by both apps' hooks and the tests. The ones building an
// object are read with shallow equality.

export const selectActive = (s) => s.channels.find((c) => c.id === s.activeId) || null

export const selectChannel = (id) => (s) => s.channels.find((c) => c.id === id) || null

export const selectLive = (s) => {
  const ch = selectActive(s)
  return (ch && ch.notes.find((n) => n.status === 'live')) || null
}

export const selectBoot = (s) => ({
  loaded: s.loaded,
  crashed: s.crashed,
  booting: s.booting,
  signedIn: s.profile !== null,
  mic: s.mic
})

export const selectCounts = (s) => ({ channels: s.channels.length, notes: noteCount(s) })

export const unheardCount = (ch) =>
  ch.notes.filter((n) => !n.self && !n.heard && n.status !== 'live').length

export const selectCall = (s) => s.call

export const selectCallStats = (s) => s.callStats

export const selectCallDevices = (s) => s.callDevices

export const noteCount = (s) => s.channels.reduce((n, c) => n + c.notes.length, 0)
