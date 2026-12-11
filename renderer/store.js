// App state in one Zustand store. The backend (p2p.js or mock.js) pushes
// snapshots of channels, notes and peers; the store mirrors them next to what
// this window owns: the open sheet, the toast, the note playing and the talk
// key. Components subscribe to the slice they draw, so a level meter tick does
// not re-render the sidebar.
//
// No bundler: Zustand's vanilla build is loaded by path, and its React hooks
// are replaced by useStore in use-store.js. This file has no DOM or Preact
// imports, so test/store.test.js runs it in Node against a fake backend.
//
// Handles that can't be serialized (the recorder, the playing audio, timers)
// live in this closure, never in the state.

import { createStore } from '../node_modules/zustand/esm/vanilla.mjs'
import { subscribeWithSelector } from '../node_modules/zustand/esm/middleware.mjs'

// A hold shorter than this sends nothing
export const SHORTEST = 400
const TOAST_MS = 2600
const SHORT_MS = 1400

const idle = { phase: 'idle', level: 0, elapsed: 0 }

// Mirrored from the backend. Every snapshot is laid over these, so a key the
// backend drops (the mock's `demo`) doesn't linger from the last one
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

export function initialState() {
  return {
    ...MIRRORED,
    // Turns true with the backend's first snapshot
    loaded: false,
    // Owned by this window
    sheet: null,
    toast: null,
    playing: null,
    recording: idle
  }
}

// The audio pieces and the clock are passed in so tests run without a browser
export function createAppStore({ backend, playNote, recorder, now = Date.now }) {
  let queue = []
  let handle = null
  let current = null
  let toastTimer = null
  let toastSeq = 0
  let shortTimer = null
  let talk = null

  return createStore()(
    subscribeWithSelector((set, get) => {
      function next() {
        const item = queue.shift()
        if (!item) {
          handle = null
          current = null
          set({ playing: null })
          return
        }
        const id = item.note.id
        const load = backend.loadAudio ? () => backend.loadAudio(item.channelId, item.note) : null
        // Progress can be reported before playNote returns, and after the
        // next note took over; only this note's turn may write it
        const turn = {}
        current = turn
        const mine = playNote(
          item.note,
          (progress) => {
            if (current === turn) set({ playing: { id, progress } })
          },
          load
        )
        handle = mine
        set({ playing: { id, progress: 0 } })
        mine.done.then(() => {
          backend.markHeard(item.channelId, id)
          next()
        })
      }

      // Slices go out live once the key has been held long enough to count as
      // a note; a quick tap sends nothing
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
            const patch = { ...MIRRORED, ...snapshot, loaded: true }
            patch.network = snapshot.network || null
            // A new scenario (or a fresh start) closes whatever sheet was open
            if (snapshot.scene !== get().scene) patch.sheet = null
            set(patch)
          })
          backend.start()
          return off
        },

        openSheet(sheet) {
          set({ sheet })
        },
        closeSheet() {
          set({ sheet: null })
        },

        say(text, tone = 'neutral') {
          clearTimeout(toastTimer)
          set({ toast: { text, tone, id: ++toastSeq } })
          toastTimer = setTimeout(() => set({ toast: null }), TOAST_MS)
        },

        // Playback is app-wide: one note at a time, queued like a real radio
        play(channelId, notes) {
          queue.push(...notes.map((note) => ({ channelId, note })))
          if (!handle) next()
        },
        stopPlayback() {
          queue = []
          if (handle) handle.stop()
        },
        // The note button: stop it if it's the one playing, else queue it
        toggle(channelId, note) {
          const { playing } = get()
          if (playing && playing.id === note.id) actions.stopPlayback()
          else actions.play(channelId, [note])
        },

        async startTalking(channelId) {
          const channel = get().channels.find((c) => c.id === channelId)
          if (talk || !channel || channel.notes.some((n) => n.status === 'live')) return
          if (get().mic === 'denied') {
            actions.say('Turn on the microphone in System Settings to talk')
            return
          }
          clearTimeout(shortTimer)
          actions.stopPlayback()
          const begin = now()
          const t = { channelId, starting: null, started: false, held: [], mime: null }
          talk = t
          set({ recording: { phase: 'recording', level: 0, elapsed: 0 } })
          const ondata = backend.talk
            ? (bytes, mime) => {
                t.mime = mime
                t.held.push(bytes)
                if (now() - begin >= SHORTEST) flush(t)
              }
            : null
          try {
            t.starting = recorder.start((level, elapsed) => {
              if (talk === t) set({ recording: { phase: 'recording', level, elapsed } })
            }, ondata)
            await t.starting
          } catch {
            if (talk === t) talk = null
            set({ recording: idle })
            actions.setMic('denied')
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
            set({ recording: { ...idle, phase: 'short' } })
            shortTimer = setTimeout(() => set({ recording: idle }), SHORT_MS)
            return
          }
          // The key stays down until the last slice has gone out
          set({ recording: { phase: 'recording', level: 0, elapsed: 0 } })
          if (backend.talk) {
            await result.sent
            flush(t)
            if (t.started) backend.talk.end(t.channelId, result)
          } else {
            backend.sendNote(t.channelId, result)
          }
          set({ recording: idle })
        },

        // Straight through to the backend, which answers with a new snapshot
        open: (id) => backend.open(id),
        setMic: (mic) => backend.setMic(mic),
        finishOnboarding: (name) => backend.finishOnboarding(name),
        rename: (name) => backend.rename(name),
        setAvatar: (data) => backend.setAvatar && backend.setAvatar(data),
        createChannel: (name) => backend.createChannel(name),
        joinChannel: (invite) => backend.joinChannel(invite),
        leaveChannel: (id) => backend.leaveChannel(id),
        localHost: () => backend.localHost(),
        localStop: () => backend.localStop(),
        applyUpdate: () => backend.applyUpdate(),
        restart: () => backend.restart(),
        scenario: (id) => backend.scenario(id)
      }

      return { ...initialState(), actions }
    })
  )
}

// Selectors, shared by components and tests

export const selectActive = (s) => s.channels.find((c) => c.id === s.activeId) || null

export const selectLive = (s) => {
  const ch = selectActive(s)
  return (ch && ch.notes.find((n) => n.status === 'live')) || null
}

export const unheardCount = (ch) =>
  ch.notes.filter((n) => !n.self && !n.heard && n.status !== 'live').length

export const noteCount = (s) => s.channels.reduce((n, c) => n + c.notes.length, 0)
