// The iPad's door to the P2P worklet (worklet/main.js → lib/backend.js), the
// same JSON protocol the desktop renderer uses in renderer/p2p.js.

import { Worklet } from 'react-native-bare-kit'
import { Paths } from 'expo-file-system'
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
export type State = { booting: boolean; profile: { name: string } | null; channels: Channel[] }
type Message = { type: string; [key: string]: any }

const worklet = new Worklet()
worklet.start('/worklet.bundle', bundle, [Paths.document.uri.replace('file://', '')])
const pipe = new FramedStream(worklet.IPC)

const listeners = new Set<(state: State) => void>()
const events = new Set<(message: Message) => void>()
const waiting = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void }>()
let state: State = { booting: true, profile: null, channels: [] }
let reqs = 0

pipe.on('data', (data: Uint8Array) => {
  const message = JSON.parse(b4a.toString(data))
  if (message.type === 'state') {
    // Channels whose notes didn't change arrive with notes: null
    const previous = new Map(state.channels.map((c) => [c.id, c.notes]))
    state = {
      booting: false,
      ...message.state,
      channels: message.state.channels.map((c: any) =>
        c.notes === null ? { ...c, notes: previous.get(c.id) || [] } : c
      )
    }
    for (const fn of listeners) fn(state)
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

export const backend = {
  subscribe(fn: (state: State) => void) {
    listeners.add(fn)
    fn(state)
    send({ type: 'hello' })
    return () => {
      listeners.delete(fn)
    }
  },
  onEvent(fn: (message: Message) => void) {
    events.add(fn)
    return () => {
      events.delete(fn)
    }
  },
  setProfile(name: string) {
    send({ type: 'set-profile', name })
  },
  async create(title: string) {
    return (await ask({ type: 'create', title })).channel as string
  },
  async join(invite: string) {
    return (await ask({ type: 'join', invite })).channel as string
  },
  leave(channel: string) {
    send({ type: 'leave', channel })
  },
  // The iPad records a whole note, then appends it in 16KB blocks
  sendNote(channel: string, bytes: Uint8Array, mime: string, duration: number, waveform: number[]) {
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
  async audio(channel: string, id: string) {
    const { mime, data } = await ask({ type: 'play', channel, id })
    return { mime: mime as string, bytes: b4a.from(data, 'base64') as Uint8Array }
  },
  heard(channel: string, id: string) {
    send({ type: 'heard', channel, id })
  }
}
