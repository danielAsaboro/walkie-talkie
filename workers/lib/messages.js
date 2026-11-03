const c = require('compact-encoding')

// Every block in a member's voice log is one of these.
//   PROFILE  who is talking (appended once, and again on rename)
//   CHUNK    ~250ms of audio. `note` is the seq of the note's first chunk
//   END      closes a note, so readers know it is complete
const PROFILE = 0
const CHUNK = 1
const END = 2

const block = {
  preencode(state, m) {
    c.uint.preencode(state, m.type)
    if (m.type === PROFILE) {
      c.string.preencode(state, m.name)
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
  },
  encode(state, m) {
    c.uint.encode(state, m.type)
    if (m.type === PROFILE) {
      c.string.encode(state, m.name)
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
  },
  decode(state) {
    const type = c.uint.decode(state)
    if (type === PROFILE) return { type, name: c.string.decode(state) }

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
      return { type, note, time, duration, parts }
    }
    throw new Error('Unknown block type: ' + type)
  }
}

// Sent on the members channel: every voice log key this peer knows about.
const keys = c.array(c.fixed32)

module.exports = { PROFILE, CHUNK, END, block, keys }
