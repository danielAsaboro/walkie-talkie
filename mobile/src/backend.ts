// The iPad's door to the P2P worklet (worklet/main.js → lib/backend.js), the
// same JSON protocol and the same interface as renderer/p2p.js, so the shared
// store (src/store.js) drives both. The worklet owns channels, notes and
// peers; this side keeps only what belongs to this app: which channel is open
// and the microphone answer.

import { Worklet } from 'react-native-bare-kit'
import { File, Paths } from 'expo-file-system'
import FramedStream from 'framed-stream'
import b4a from 'b4a'
import bundle from './worklet.bundle.js'

export type Note = {
  id: string
  from: string
  name: string | null
  self: boolean
  time: number
  mime: string
  parts: number
  duration: number
  wave: string // 48 bars, one byte each, hex
  ended: boolean
  heard: boolean
  relayed: boolean
  deliveredTo: number
  status: 'live' | 'done' | 'sending' | 'queued'
}
export type Member = { id: string; name: string; online: boolean }
export type Channel = {
  id: string
  name: string
  invite: string
  status: 'live' | 'searching' | 'offline'
  members: Member[]
  notes: Note[]
}
export type Mic = 'unknown' | 'granted' | 'denied'
// What the shared store mirrors (renderer/store.js), the same shape
// renderer/p2p.js gives the Mac
export type Snapshot = {
  booting: boolean
  crashed: boolean
  update: null
  profile: { name: string } | null
  mic: Mic
  network: null
  channels: Channel[]
  activeId: string | null
}
// A finished recording, from src/audio.ts
export type Recording = { uri: string; mime: string; duration: number; waveform: number[] }
type Message = { type: string; [key: string]: any }

const worklet = new Worklet()
worklet.start('/worklet.bundle', bundle, [Paths.document.uri.replace('file://', '')])
const pipe = new FramedStream(worklet.IPC)

const listeners = new Set<(snapshot: Snapshot) => void>()
const events = new Set<(message: Message) => void>()
const waiting = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void }>()
let local: { booting: boolean; mic: Mic; activeId: string | null } = {
  booting: true,
  mic: 'unknown',
  activeId: null
}
let remote: { profile: { name: string } | null; channels: Channel[] } = {
  profile: null,
  channels: []
}
let reqs = 0

// An open channel that went away falls back to the first one
function snapshot(): Snapshot {
  const { channels } = remote
  const activeId = channels.some((c) => c.id === local.activeId)
    ? local.activeId
    : channels[0]?.id || null
  return {
    booting: local.booting,
    crashed: false,
    update: null,
    profile: remote.profile,
    mic: local.mic,
    network: null,
    channels,
    activeId
  }
}

function emit() {
  const s = snapshot()
  for (const fn of listeners) fn(s)
}

pipe.on('data', (data: Uint8Array) => {
  const message = JSON.parse(b4a.toString(data))
  if (message.type === 'state') {
    // Channels whose notes didn't change arrive with notes: null
    const previous = new Map(remote.channels.map((c) => [c.id, c.notes]))
    remote = {
      ...message.state,
      channels: message.state.channels.map((c: any) =>
        c.notes === null ? { ...c, notes: previous.get(c.id) || [] } : c
      )
    }
    local.booting = false
    emit()
    return
  }
  if (message.req && waiting.has(message.req)) {
    const pending = waiting.get(message.req)!
    waiting.delete(message.req)
    if (message.type === 'failed') pending.reject(new Error(message.message))
    else pending.resolve(message)
    return
  }
  for (const fn of events) fn(message)
})

function send(message: Message) {
  pipe.write(JSON.stringify(message))
}

function ask(message: Message): Promise<Message> {
  const req = ++reqs
  return new Promise((resolve, reject) => {
    waiting.set(req, { resolve, reject })
    send({ ...message, req })
  })
}

function patch(next: Partial<typeof local>) {
  local = { ...local, ...next }
  emit()
}

export const backend = {
  subscribe(fn: (snapshot: Snapshot) => void) {
    listeners.add(fn)
    fn(snapshot())
    return () => {
      listeners.delete(fn)
    }
  },
  start() {
    send({ type: 'hello' })
  },
  // Live-start, live-end and arrived: the app plays new notes as they land
  onEvent(fn: (message: Message) => void) {
    events.add(fn)
    return () => {
      events.delete(fn)
    }
  },
  open(id: string) {
    patch({ activeId: id })
  },
  setMic(mic: Mic) {
    patch({ mic })
  },
  finishOnboarding(name: string) {
    send({ type: 'set-profile', name })
  },
  rename(name: string) {
    send({ type: 'set-profile', name })
  },
  // The new channel's invite comes with the next snapshot
  async createChannel(title: string) {
    const id = (await ask({ type: 'create', title })).channel as string
    backend.open(id)
    return { id }
  },
  async joinChannel(invite: string) {
    const id = (await ask({ type: 'join', invite })).channel as string
    backend.open(id)
    return { id }
  },
  leaveChannel(channel: string) {
    send({ type: 'leave', channel })
  },
  // The iPad records a whole note, then appends it in 16KB blocks
  async sendNote(channel: string, { uri, mime, duration, waveform }: Recording) {
    const bytes = await new File(uri).bytes()
    send({ type: 'talk-start', channel, mime })
    for (let i = 0; i < bytes.byteLength; i += 16 * 1024) {
      send({
        type: 'talk-chunk',
        channel,
        data: b4a.toString(bytes.subarray(i, i + 16 * 1024), 'base64')
      })
    }
    send({ type: 'talk-end', channel, duration, waveform })
  },
  async loadAudio(channel: string, note: { id: string }) {
    const { mime, data } = await ask({ type: 'play', channel, id: note.id })
    return { mime: mime as string, bytes: b4a.from(data, 'base64') as Uint8Array }
  },
  markHeard(channel: string, id: string) {
    send({ type: 'heard', channel, id })
  }
}

export type Backend = typeof backend
