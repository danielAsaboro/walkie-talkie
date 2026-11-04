const c = require('compact-encoding')
const b4a = require('b4a')

const EMPTY = b4a.alloc(0)

// Every block in a member's voice log is one of these.
//   PROFILE  who is talking (appended once, and again on rename), and the key
//            and encryption key of their profile Hyperdrive (their photo)
//   CHUNK    ~250ms of audio. `note` is the seq of the note's first chunk
//   END      closes a note, so readers know it is complete, with its waveform
//   CHANNEL  the channel's name, appended once by whoever created it
const PROFILE = 0
const CHUNK = 1
const END = 2
const CHANNEL = 3

const block = {
  preencode(state, m) {
    c.uint.preencode(state, m.type)
    if (m.type === PROFILE || m.type === CHANNEL) {
      c.string.preencode(state, m.name)
      if (m.type === PROFILE) {
        c.buffer.preencode(state, m.drive || EMPTY)
        c.buffer.preencode(state, m.driveKey || EMPTY)
      }
      return
    }
    c.uint.preencode(state, m.note)
    c.uint.preencode(state, m.time)
    if (m.type === CHUNK) {
      c.uint.preencode(state, m.part)
      c.string.preencode(state, m.mime || '')
      c.buffer.preencode(state, m.data)
      return
    }
    c.uint.preencode(state, m.duration)
    c.uint.preencode(state, m.parts)
    c.buffer.preencode(state, m.waveform || EMPTY)
  },
  encode(state, m) {
    c.uint.encode(state, m.type)
    if (m.type === PROFILE || m.type === CHANNEL) {
      c.string.encode(state, m.name)
      if (m.type === PROFILE) {
        c.buffer.encode(state, m.drive || EMPTY)
        c.buffer.encode(state, m.driveKey || EMPTY)
      }
      return
    }
    c.uint.encode(state, m.note)
    c.uint.encode(state, m.time)
    if (m.type === CHUNK) {
      c.uint.encode(state, m.part)
      c.string.encode(state, m.mime || '')
      c.buffer.encode(state, m.data)
      return
    }
    c.uint.encode(state, m.duration)
    c.uint.encode(state, m.parts)
    c.buffer.encode(state, m.waveform || EMPTY)
  },
  decode(state) {
    const type = c.uint.decode(state)
    if (type === CHANNEL) return { type, name: c.string.decode(state) }
    if (type === PROFILE) {
      const name = c.string.decode(state)
      // Older PROFILE blocks have no profile drive
      const drive = state.start < state.end ? c.buffer.decode(state) : EMPTY
      const driveKey = state.start < state.end ? c.buffer.decode(state) : EMPTY
      return {
        type,
        name,
        drive: drive.byteLength ? drive : null,
        driveKey: driveKey.byteLength ? driveKey : null
      }
    }

    const note = c.uint.decode(state)
    const time = c.uint.decode(state)
    if (type === CHUNK) {
      const part = c.uint.decode(state)
      const mime = c.string.decode(state)
      const data = c.buffer.decode(state)
      return { type, note, time, part, mime, data }
    }
    if (type === END) {
      const duration = c.uint.decode(state)
      const parts = c.uint.decode(state)
      // Older END blocks stop here, without a waveform
      const waveform = state.start < state.end ? c.buffer.decode(state) : EMPTY
      return { type, note, time, duration, parts, waveform }
    }
    throw new Error('Unknown block type: ' + type)
  }
}

// Sent on the members channel: the sender's own voice log key, then every
// voice log key it knows about
const keyList = c.array(c.fixed32)
const keys = {
  preencode(state, m) {
    c.fixed32.preencode(state, m.self)
    keyList.preencode(state, m.keys)
  },
  encode(state, m) {
    c.fixed32.encode(state, m.self)
    keyList.encode(state, m.keys)
  },
  decode(state) {
    return { self: c.fixed32.decode(state), keys: keyList.decode(state) }
  }
}

module.exports = { PROFILE, CHUNK, END, CHANNEL, block, keys }
