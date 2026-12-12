// A stand-in for src/backend.ts with the same interface: it holds a snapshot
// the test sets, answers the store like the worklet would (opening a channel,
// marking a note heard) and records every call. src/mock.js doesn't fit here:
// it is the Mac renderer's demo backend, with notes in the renderer's shape
// (no `ended`, no `wave`) and no loadAudio, and it schedules random peer talk.

import { jest } from '@jest/globals'
import type { Channel, Note, Recording, Snapshot } from '../../src/backend'

type Message = { type: string; [key: string]: any }

let state: Snapshot
const listeners = new Set<(s: Snapshot) => void>()
const events = new Set<(m: Message) => void>()

function emit() {
  for (const fn of listeners) fn(state)
}

function update(channelId: string, fn: (c: Channel) => Channel) {
  state = { ...state, channels: state.channels.map((c) => (c.id === channelId ? fn(c) : c)) }
  emit()
}

export function note(overrides: Partial<Note> & { id: string }): Note {
  return {
    from: 'p-ada',
    name: 'Ada Okafor',
    self: false,
    time: Date.UTC(2026, 0, 1, 9, 30),
    mime: 'audio/mp4',
    parts: 1,
    duration: 3000,
    wave: '80'.repeat(48),
    ended: true,
    heard: true,
    relayed: false,
    deliveredTo: 0,
    status: 'done',
    ...overrides
  }
}

export function channel(overrides: Partial<Channel> & { id: string; name: string }): Channel {
  return {
    invite: 'ybndrfg8'.repeat(6) + 'ybnd',
    status: 'live',
    members: [{ id: 'p-ada', name: 'Ada Okafor', online: true }],
    notes: [],
    ...overrides
  }
}

// Signed in, the microphone allowed, the first channel open
export function resetBackend(next: Partial<Snapshot> = {}) {
  listeners.clear()
  events.clear()
  state = {
    booting: false,
    crashed: false,
    update: null,
    profile: { name: 'Daniel' },
    mic: 'granted',
    network: null,
    channels: [],
    activeId: null,
    ...next
  }
  if (!state.activeId) state.activeId = state.channels[0]?.id ?? null
}

// A message from the worklet (live-start, live-end, arrived)
export function send(message: Message) {
  for (const fn of events) fn(message)
}

export const backend = {
  subscribe: jest.fn((fn: (s: Snapshot) => void) => {
    listeners.add(fn)
    fn(state)
    return () => {
      listeners.delete(fn)
    }
  }),
  start: jest.fn(),
  onEvent: jest.fn((fn: (m: Message) => void) => {
    events.add(fn)
    return () => {
      events.delete(fn)
    }
  }),
  open: jest.fn((id: string) => {
    state = { ...state, activeId: id }
    emit()
  }),
  setMic: jest.fn((mic: Snapshot['mic']) => {
    state = { ...state, mic }
    emit()
  }),
  finishOnboarding: jest.fn(),
  rename: jest.fn(),
  createChannel: jest.fn(() => Promise.resolve({ id: 'new' })),
  joinChannel: jest.fn(() => Promise.resolve({ id: 'joined' })),
  leaveChannel: jest.fn(),
  sendNote: jest.fn((_channel: string, _recording: Recording) => Promise.resolve()),
  loadAudio: jest.fn((_channel: string, _note: { id: string }) =>
    Promise.resolve({ mime: 'audio/mp4', bytes: new Uint8Array([1, 2, 3]) })
  ),
  markHeard: jest.fn((channelId: string, id: string) =>
    update(channelId, (c) => ({
      ...c,
      notes: c.notes.map((n) => (n.id === id ? { ...n, heard: true } : n))
    }))
  )
}
