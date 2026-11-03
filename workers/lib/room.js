const ReadyResource = require('ready-resource')
const Hyperbee = require('hyperbee')
const Protomux = require('protomux')
const crypto = require('hypercore-crypto')
const id = require('hypercore-id-encoding')
const b4a = require('b4a')
const messages = require('./messages')

const [TOPIC, ENCRYPTION, STORAGE] = crypto.namespace('walkie-talkie', 3)

// A note newer than this is played as it arrives. Older ones wait in the list.
const LIVE_WINDOW = 5000

// A room is a shared secret (the invite). Everyone in it keeps:
//   - their own voice log, a Hypercore only they can append to
//   - a full copy of every other member's voice log, so they can pass it on
//     to members who were offline when it was recorded (store-and-forward)
//   - a local Hyperbee index of notes, members and read positions
class Room extends ReadyResource {
  static create() {
    return id.encode(crypto.randomBytes(32))
  }

  constructor(store, swarm, opts = {}) {
    super()

    this.roomKey = id.decode(opts.invite)
    this.invite = id.encode(this.roomKey)
    this.topic = crypto.hash([TOPIC, this.roomKey])
    this.encryptionKey = crypto.hash([ENCRYPTION, this.roomKey])

    this.store = store.namespace(crypto.hash([STORAGE, this.roomKey]))
    this.swarm = swarm
    this.name = opts.name || 'Anonymous'

    this.local = null
    this.index = null
    this.discovery = null

    this.members = new Map()
    this.channels = new Set()

    this._talk = null
    this._appending = Promise.resolve()
    this._onconnection = this._attach.bind(this)
  }

  get key() {
    return this.local.key
  }

  get peers() {
    let open = 0
    for (const channel of this.channels) if (channel.paired) open++
    return open
  }

  async _open() {
    this.local = this._voiceLog({ name: 'voice' })
    this.index = new Hyperbee(this.store.get({ name: 'index' }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    await this.local.ready()
    await this.index.ready()

    const self = await this.index.get('self')
    if (!self || self.value.name !== this.name) {
      await this._append({ type: messages.PROFILE, name: this.name })
      await this.index.put('self', { name: this.name })
    }

    this._follow(this.local)
    for await (const { value } of this.index.createReadStream({ gt: 'members/', lt: 'members0' })) {
      this._follow(this._voiceLog({ key: id.decode(value.key) }))
    }

    this.swarm.on('connection', this._onconnection)
    for (const conn of this.swarm.connections) this._attach(conn)
    this.discovery = this.swarm.join(this.topic, { server: true, client: true })
  }

  async _close() {
    this.swarm.removeListener('connection', this._onconnection)
    if (this.discovery) await this.swarm.leave(this.topic)
    for (const channel of this.channels) channel.close()
    for (const member of this.members.values()) if (member.stream) member.stream.destroy()
    await this._appending
    await this.index.close()
    await this.store.close()
  }

  // Talking

  startTalking(mime) {
    this._talk = { note: -1, part: 0, mime }
  }

  talk(data) {
    const talk = this._talk
    if (talk === null) return
    const part = talk.part++
    this._enqueue(() => {
      if (part === 0) talk.note = this.local.length
      return this.local.append({
        type: messages.CHUNK,
        note: talk.note,
        part,
        time: Date.now(),
        mime: part === 0 ? talk.mime : '',
        data
      })
    })
  }

  stopTalking(duration) {
    const talk = this._talk
    this._talk = null
    if (talk === null || talk.part === 0) return this._appending
    return this._enqueue(() =>
      this.local.append({
        type: messages.END,
        note: talk.note,
        time: Date.now(),
        duration,
        parts: talk.part
      })
    )
  }

  // Listening

  async notes() {
    const notes = []
    for await (const { value } of this.index.createReadStream({ gt: 'notes/', lt: 'notes0' })) {
      notes.push(value)
    }
    return notes.sort((a, b) => a.time - b.time)
  }

  listMembers() {
    const list = []
    for (const member of this.members.values()) {
      list.push({ key: member.key, name: member.name, self: member.core === this.local })
    }
    return list
  }

  async audio(noteId) {
    const note = await this._note(noteId)
    if (note === null) throw new Error('No such note: ' + noteId)
    const member = this.members.get(note.from)
    const chunks = []
    for (let seq = note.start; seq < note.start + note.parts; seq++) {
      const block = await member.core.get(seq, { timeout: 10000 })
      chunks.push(block.data)
    }
    return { note, data: b4a.concat(chunks) }
  }

  async markHeard(noteId) {
    const note = await this._note(noteId)
    if (note === null || note.heard) return
    note.heard = true
    await this.index.put(noteKey(note.from, note.start), note)
    this.emit('note', note)
  }

  // Internals

  _voiceLog(opts) {
    return this.store.get({
      ...opts,
      valueEncoding: messages.block,
      encryption: { key: this.encryptionKey }
    })
  }

  _enqueue(fn) {
    this._appending = this._appending.then(fn).catch((err) => this.emit('error', err))
    return this._appending
  }

  _append(block) {
    return this._enqueue(() => this.local.append(block))
  }

  async _note(noteId) {
    const [from, start] = noteId.split(':')
    const node = await this.index.get(noteKey(from, Number(start)))
    return node === null ? null : node.value
  }

  // Each connection gets a small Protomux channel next to Hypercore's own.
  // Corestore never tells peers which cores exist, so this is how members
  // learn each other's voice log keys, including members they never met.
  _attach(conn) {
    const mux = Protomux.from(conn)
    const channel = mux.createChannel({
      protocol: 'walkie-talkie/members',
      id: this.topic,
      onopen: () => {
        channel.paired = true
        channel.keys.send(this._knownKeys())
        this.emit('peers', this.peers)
      },
      onclose: () => {
        this.channels.delete(channel)
        this.emit('peers', this.peers)
      }
    })
    if (channel === null) return

    channel.paired = false
    channel.keys = channel.addMessage({
      encoding: messages.keys,
      onmessage: (keys) => this._onkeys(keys)
    })
    this.channels.add(channel)
    channel.open()
  }

  _knownKeys() {
    const keys = []
    for (const member of this.members.values()) keys.push(member.core.key)
    return keys
  }

  async _onkeys(keys) {
    let learned = false
    for (const key of keys) {
      const hex = b4a.toString(key, 'hex')
      if (this.members.has(hex)) continue
      this._follow(this._voiceLog({ key }))
      await this.index.put('members/' + hex, { key: hex })
      learned = true
    }
    if (!learned) return
    const all = this._knownKeys()
    for (const channel of this.channels) if (channel.paired) channel.keys.send(all)
  }

  _follow(core) {
    const hex = b4a.toString(core.key, 'hex')
    const member = { key: hex, core, name: null, live: -1, stream: null }
    this.members.set(hex, member)
    this._read(member).catch((err) => {
      if (!this.closing) this.emit('error', err)
    })
  }

  async _read(member) {
    const { core } = member
    await core.ready()

    // Download every block, not just the ones we play: this copy is what we
    // hand to members who were offline when the note was recorded.
    if (core !== this.local) core.download({ start: 0, end: -1 })

    const cursor = await this.index.get('cursor/' + member.key)
    let seq = cursor === null ? 0 : cursor.value
    member.stream = core.createReadStream({ start: seq, live: true })

    for await (const block of member.stream) {
      await this._apply(member, seq, block)
      seq++
      if (block.type !== messages.CHUNK || block.part === 0) {
        await this.index.put('cursor/' + member.key, seq)
      }
    }
  }

  async _apply(member, seq, block) {
    const self = member.core === this.local

    if (block.type === messages.PROFILE) {
      member.name = block.name
      this.emit('member', { key: member.key, name: member.name, self })
      return
    }

    const from = member.key
    const noteId = from + ':' + block.note

    if (block.type === messages.CHUNK) {
      if (block.part === 0) {
        // Live means we were already caught up with this member when the note
        // began. A note pulled in as part of a backlog sync is a missed note,
        // however recently it was recorded.
        const atTip = seq === member.core.length - 1
        const fresh = atTip && Date.now() - block.time < LIVE_WINDOW
        const note = {
          id: noteId,
          from,
          name: member.name,
          self,
          start: block.note,
          time: block.time,
          mime: block.mime,
          parts: 0,
          duration: 0,
          ended: false,
          heard: self || fresh
        }
        await this.index.put(noteKey(from, block.note), note)
        if (!self && fresh) {
          member.live = block.note
          this.emit('live-start', note)
        }
      }
      if (member.live === block.note) this.emit('live-chunk', noteId, block.data)
      return
    }

    const note = await this._note(noteId)
    if (note === null) return
    note.parts = block.parts
    note.duration = block.duration
    note.ended = true
    await this.index.put(noteKey(from, block.note), note)
    if (member.live === block.note) {
      member.live = -1
      this.emit('live-end', noteId)
    } else if (!self && seq === member.core.length - 1 && Date.now() - block.time < LIVE_WINDOW) {
      // Recorded in one go (the iPad records a whole note, then appends it),
      // so it could not stream. It just landed, though: play it now.
      this.emit('arrived', note)
    }
    this.emit('note', note)
  }
}

function noteKey(from, start) {
  return 'notes/' + from + '/' + String(start).padStart(12, '0')
}

module.exports = Room
