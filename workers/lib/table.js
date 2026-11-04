// Flat, typed storage for a room's notes.
//
// A room can hold thousands of notes and the backend reads all of them every
// time it builds a snapshot, so notes live as a structure of arrays: one typed
// array per field, one row per note. Rows are addressed by index, members by
// their position in Room#members, and a note handle packs both into one uint:
//
//   handle = member << 24 | row      (up to 255 members, 16M notes)

const WAVE = 48 // waveform bars per note, one byte each

class Bitset {
  constructor(bits = 64) {
    this.words = new Uint32Array(Math.ceil(bits / 32))
  }

  get(i) {
    const w = i >>> 5
    return w < this.words.length && (this.words[w] & (1 << (i & 31))) !== 0
  }

  set(i, on = true) {
    const w = i >>> 5
    if (w >= this.words.length) this._grow(w + 1)
    if (on) this.words[w] |= 1 << (i & 31)
    else this.words[w] &= ~(1 << (i & 31))
  }

  clear() {
    this.words.fill(0)
  }

  count() {
    let n = 0
    for (let w of this.words) {
      while (w) {
        w &= w - 1
        n++
      }
    }
    return n
  }

  _grow(words) {
    const next = new Uint32Array(Math.max(words, this.words.length * 2))
    next.set(this.words)
    this.words = next
  }
}

// A growable list of row indices that starts with a small inline capacity,
// the closest JS gets to a stack-allocated small vector: one allocation for
// the common case of a member with a handful of notes
class RowList {
  constructor(capacity = 8) {
    this.rows = new Uint32Array(capacity)
    this.length = 0
  }

  push(row) {
    if (this.length === this.rows.length) {
      const next = new Uint32Array(this.rows.length * 2)
      next.set(this.rows)
      this.rows = next
    }
    this.rows[this.length++] = row
  }

  get(i) {
    return this.rows[i]
  }
}

class NoteTable {
  constructor(capacity = 64) {
    this.length = 0
    this._alloc(capacity)
    this.ended = new Bitset(capacity)
    this.heard = new Bitset(capacity)
    this.relayed = new Bitset(capacity)
    this.mimes = [] // small string table; rows store an index into it
  }

  add(member, start, time, mime) {
    if (this.length === this.start.length) this._alloc(this.length * 2)
    const row = this.length++
    this.member[row] = member
    this.start[row] = start
    this.time[row] = time
    this.mime[row] = this._mime(mime)
    return row
  }

  mimeOf(row) {
    return this.mimes[this.mime[row]]
  }

  waveOf(row) {
    return this.wave.subarray(row * WAVE, row * WAVE + WAVE)
  }

  setWave(row, bytes) {
    if (!bytes || bytes.length === 0) return
    this.wave.set(bytes.subarray(0, WAVE), row * WAVE)
  }

  _mime(mime) {
    let i = this.mimes.indexOf(mime)
    if (i === -1) i = this.mimes.push(mime) - 1
    return i
  }

  _alloc(capacity) {
    const grow = (Type, old, width = 1) => {
      const next = new Type(capacity * width)
      if (old) next.set(old)
      return next
    }
    this.member = grow(Uint8Array, this.member)
    this.start = grow(Uint32Array, this.start)
    this.parts = grow(Uint32Array, this.parts)
    this.duration = grow(Uint32Array, this.duration)
    this.time = grow(Float64Array, this.time)
    this.delivered = grow(Uint8Array, this.delivered)
    this.mime = grow(Uint8Array, this.mime)
    this.wave = grow(Uint8Array, this.wave, WAVE)
  }
}

const handle = (member, row) => ((member << 24) | row) >>> 0
const handleMember = (h) => h >>> 24
const handleRow = (h) => h & 0xffffff

module.exports = { Bitset, RowList, NoteTable, WAVE, handle, handleMember, handleRow }
