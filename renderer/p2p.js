// The real backend: the same interface as mock.js, backed by the P2P worker
// (workers/main.js → workers/lib/backend.js). The worker owns channels,
// notes and peers; this side keeps only what belongs to this window: which
// channel is open, the microphone answer, and the crash and update flags.

import { send, subscribe as onWorker, applyUpdate } from './worker.js'
import { LivePlayer } from './audio.js'
import { toBase64 } from './bytes.js'

const listeners = new Set()
const signalers = new Set() // call.js, for call-signal
const live = new LivePlayer()
let holding = false // a live call has the speakers: live notes wait
const waiting = new Map()
let reqs = 0

let local = {
  booting: true,
  crashed: false,
  update: null,
  mic: read('mic') || 'unknown',
  activeId: read('active')
}
let remote = { profile: null, channels: [] }

function read(key) {
  try {
    return localStorage.getItem('wt:' + key)
  } catch {
    return null
  }
}

function write(key, value) {
  try {
    if (value === null) localStorage.removeItem('wt:' + key)
    else localStorage.setItem('wt:' + key, value)
  } catch {}
}

function state() {
  const channels = remote.channels
  const activeId = channels.some((c) => c.id === local.activeId)
    ? local.activeId
    : channels[0]?.id || null
  return { ...local, profile: remote.profile, network: remote.network || null, channels, activeId }
}

function emit() {
  const s = state()
  for (const fn of listeners) fn(s)
}

function patch(next) {
  local = { ...local, ...next }
  emit()
}

// Requests that expect an answer carry a `req` id
function ask(message) {
  const req = ++reqs
  return new Promise((resolve, reject) => {
    waiting.set(req, { resolve, reject })
    send({ ...message, req })
  })
}

onWorker((message) => {
  switch (message.type) {
    case 'state': {
      // Channels whose notes didn't change arrive with notes: null
      const previous = new Map(remote.channels.map((c) => [c.id, c.notes]))
      remote = {
        ...message.state,
        channels: message.state.channels.map((c) =>
          c.notes === null ? { ...c, notes: previous.get(c.id) || [] } : c
        )
      }
      local.booting = false
      emit()
      return
    }
    case 'created':
    case 'joined':
    case 'audio':
    case 'failed': {
      const pending = waiting.get(message.req)
      if (!pending) return
      waiting.delete(message.req)
      if (message.type === 'failed') pending.reject(new Error(message.message))
      else pending.resolve(message)
      return
    }
    case 'live-start':
      if (!holding && message.channel === state().activeId) live.start(message.note)
      return
    case 'call-signal':
      for (const fn of signalers) fn(message)
      return
    case 'live-chunk':
      live.push(message.id, message.data)
      return
    case 'live-end':
      live.end(message.id)
      return
    case 'updating':
    case 'updated':
      patch({ update: message.type === 'updated' ? 'ready' : null })
      return
    case 'exit':
      patch({ crashed: true })
      return
    case 'error':
      console.error('[backend]', message.message)
  }
})

export const backend = {
  // Live notes stream through MediaSource here, so the UI leaves them alone
  playsLive: true,

  subscribe(fn) {
    listeners.add(fn)
    fn(state())
    return () => listeners.delete(fn)
  },

  start() {
    send({ type: 'hello' })
  },

  finishOnboarding(name) {
    send({ type: 'set-profile', name })
  },

  setMic(mic) {
    write('mic', mic)
    patch({ mic })
  },

  rename(name) {
    send({ type: 'set-profile', name })
  },

  setAvatar(data) {
    send({ type: 'set-avatar', data })
  },

  localHost() {
    send({ type: 'local-host' })
  },

  localStop() {
    send({ type: 'local-stop' })
  },

  open(id) {
    write('active', id)
    patch({ activeId: id })
  },

  async createChannel(title) {
    const { channel } = await ask({ type: 'create', title })
    backend.open(channel)
    return state().channels.find((c) => c.id === channel)
  },

  async joinChannel(invite) {
    const { channel } = await ask({ type: 'join', invite })
    backend.open(channel)
    return state().channels.find((c) => c.id === channel)
  },

  leaveChannel(id) {
    send({ type: 'leave', channel: id })
  },

  // The note streams out while the key is held, 250ms at a time
  talk: {
    start(channel, mime) {
      send({ type: 'talk-start', channel, mime })
    },
    chunk(channel, bytes) {
      send({ type: 'talk-chunk', channel, data: toBase64(bytes) })
    },
    end(channel, { duration, waveform }) {
      send({ type: 'talk-end', channel, duration, waveform })
    }
  },

  async loadAudio(channel, note) {
    const { mime, data } = await ask({ type: 'play', channel, id: note.id })
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
    return URL.createObjectURL(new Blob([bytes], { type: mime }))
  },

  markHeard(channel, id) {
    send({ type: 'heard', channel, id })
  },

  // A live call's signalling, to and from one member over the channel's P2P
  // connection (workers/lib/room.js `signal`)
  call: {
    send(channel, to, { call, kind, data }) {
      send({ type: 'call-signal', channel, to, call, kind, data })
    },
    subscribe(fn) {
      signalers.add(fn)
      return () => signalers.delete(fn)
    },
    hold(on) {
      holding = on
    }
  },

  restart() {
    location.reload()
  },

  applyUpdate() {
    return applyUpdate()
  },

  scenario() {}
}

export const SCENARIOS = []
