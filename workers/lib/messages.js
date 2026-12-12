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

// Call signalling (renderer/call.js), also on the members channel: one
// offer, answer, ICE candidate or call control message from one member to
// another. `data` is the JSON the two windows exchange; the worker only checks
// who it is from and to. The sender signs it with its voice log's key pair, so
// one member can't speak for another, and the signature covers the room's
// topic, so a message can't be replayed into another channel.
const signable = {
  preencode(state, m) {
    c.fixed32.preencode(state, m.topic)
    c.fixed32.preencode(state, m.from)
    c.fixed32.preencode(state, m.to)
    c.string.preencode(state, m.call)
    c.string.preencode(state, m.kind)
    c.string.preencode(state, m.data)
  },
  encode(state, m) {
    c.fixed32.encode(state, m.topic)
    c.fixed32.encode(state, m.from)
    c.fixed32.encode(state, m.to)
    c.string.encode(state, m.call)
    c.string.encode(state, m.kind)
    c.string.encode(state, m.data)
  },
  decode(state) {
    return {
      topic: c.fixed32.decode(state),
      from: c.fixed32.decode(state),
      to: c.fixed32.decode(state),
      call: c.string.decode(state),
      kind: c.string.decode(state),
      data: c.string.decode(state)
    }
  }
}

const SIGNAL_NAMESPACE = b4a.from('walkie-talkie/call-signal')

// The bytes a signal's signature covers
function signedBytes(m) {
  return b4a.concat([SIGNAL_NAMESPACE, c.encode(signable, m)])
}

// On the wire the topic is left out: both ends know it from the channel
const signal = {
  preencode(state, m) {
    c.fixed32.preencode(state, m.from)
    c.fixed32.preencode(state, m.to)
    c.string.preencode(state, m.call)
    c.string.preencode(state, m.kind)
    c.string.preencode(state, m.data)
    c.fixed32.preencode(state, m.signer)
    c.fixed64.preencode(state, m.signature)
  },
  encode(state, m) {
    c.fixed32.encode(state, m.from)
    c.fixed32.encode(state, m.to)
    c.string.encode(state, m.call)
    c.string.encode(state, m.kind)
    c.string.encode(state, m.data)
    c.fixed32.encode(state, m.signer)
    c.fixed64.encode(state, m.signature)
  },
  decode(state) {
    return {
      from: c.fixed32.decode(state),
      to: c.fixed32.decode(state),
      call: c.string.decode(state),
      kind: c.string.decode(state),
      data: c.string.decode(state),
      signer: c.fixed32.decode(state),
      signature: c.fixed64.decode(state)
    }
  }
}

module.exports = { PROFILE, CHUNK, END, CHANNEL, block, keys, signal, signedBytes }
