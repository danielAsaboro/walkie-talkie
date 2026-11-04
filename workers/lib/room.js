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
// How long a fresh channel counts as "looking for peers" before "offline"
const SEARCH_WINDOW = 10000

// A room is a shared secret (the invite). Everyone in it keeps:
//   - their own voice log, a Hypercore only they can append to
//   - a full copy of every other member's voice log, so they can pass it on
//     to members who were offline when it was recorded (store-and-forward)
//   - a local Hyperbee index, split with sub() into notes, members (with the
//     DHT key of their device), read cursors and meta
// Members it has met are dialled directly over HyperDHT with joinPeer, so the
// crew reconnects without waiting for a topic lookup.
class Room extends ReadyResource {
  static create() {
    return id.encode(crypto.randomBytes(32))
  }

  static normalize(invite) {
    return id.encode(id.decode(invite))
  }

  static isInvite(invite) {
    try {
      return id.decode(invite).byteLength === 32
    } catch {
      return false
    }
  }

  constructor(store, swarm, opts = {}) {
    super()

    this.roomKey = id.decode(opts.invite)
    this.invite = id.encode(this.roomKey)
    this.topic = crypto.hash([TOPIC, this.roomKey])
    this.id = b4a.toString(this.topic, 'hex').slice(0, 16)
    this.encryptionKey = crypto.hash([ENCRYPTION, this.roomKey])

    this.store = store.namespace(crypto.hash([STORAGE, this.roomKey]))
    this.swarm = swarm
    this.name = opts.name || 'Anonymous'
    this.title = opts.title || null
    // { drive, driveKey } of this device's profile Hyperdrive (see backend.js)
    this.profile = opts.profile || null

    this.local = null
    this.index = null
    this.notesDb = null
    this.membersDb = null
    this.cursors = null
    this.meta = null
    this.dialled = new Set()
    this.discovery = null
    this.openedAt = Date.now()

    this.members = new Map()
    this.channels = new Set()

    this._talk = null
    this._appending = Promise.resolve()
    this._onconnection = this._attach.bind(this)
    this._delivery = null
  }

  get key() {
    return this.local.key
  }

  get peers() {
    let open = 0
    for (const channel of this.channels) if (channel.paired) open++
    return open
  }

  // Members whose own device is connected to us right now
  get online() {
    const keys = new Set()
    for (const channel of this.channels) {
      if (channel.paired && channel.remote) keys.add(channel.remote)
    }
    return keys
  }

  get status() {
    if (this.peers > 0) return 'live'
    return Date.now() - this.openedAt < SEARCH_WINDOW ? 'searching' : 'offline'
  }

  async _open() {
    this.local = this._voiceLog({ name: 'voice' })
    this.index = new Hyperbee(this.store.get({ name: 'index' }), {
      keyEncoding: 'utf-8',
      valueEncoding: 'json'
    })
    await this.local.ready()
    await this.index.ready()
    this.notesDb = this.index.sub('notes')
    this.membersDb = this.index.sub('members')
    this.cursors = this.index.sub('cursors')
    this.meta = this.index.sub('meta')

    const title = await this.meta.get('title')
    if (title) this.title = title.value
    else if (this.title) {
      // The creator names the channel in its own log, so joiners learn it
      await this._append({ type: messages.CHANNEL, name: this.title })
      await this.meta.put('title', this.title)
    }

    const self = await this.meta.get('self')
    const drive = this.profile ? b4a.toString(this.profile.drive, 'hex') : null
    if (!self || self.value.name !== this.name || self.value.drive !== drive) {
      await this._appendProfile()
    }

    // Delivery counts change as connected peers download our blocks
    this.local.on('upload', () => this._scheduleDelivery())
    this.local.on('peer-add', () => this._scheduleDelivery())
    this.local.on('peer-remove', () => this._scheduleDelivery())

    this._follow(this.local)
    for await (const { value } of this.membersDb.createReadStream()) {
      const member = this._follow(this._voiceLog({ key: id.decode(value.key) }))
      if (value.peer) this._dial(member, value.peer)
    }

    this.swarm.on('connection', this._onconnection)
    for (const conn of this.swarm.connections) this._attach(conn)
    this.discovery = this.swarm.join(this.topic, { server: true, client: true })

    // Flip from "looking for peers" to "offline" if nobody turns up
    this._searchTimer = setTimeout(() => this.emit('peers', this.peers), SEARCH_WINDOW + 100)

    // Hyperswarm looks a topic up once, then about every 15 minutes. A peer
    // that announced just after our lookup would stay invisible that long, so
    // while nobody is connected, look again every few seconds.
    this._lookups = 0
    this._lookup = setInterval(() => {
      if (this.peers > 0) return
      this._lookups++
      if (this._lookups > 12 && this._lookups % 6 !== 0) return // then every 30s
      this.discovery.refresh({ client: true, server: true }).catch(() => {})
    }, 5000)
  }

  async _close() {
    clearTimeout(this._searchTimer)
    clearInterval(this._lookup)
    clearTimeout(this._delivery)
    this.swarm.removeListener('connection', this._onconnection)
    if (this.discovery) await this.swarm.leave(this.topic)
    for (const peer of this.dialled) this.swarm.leavePeer(b4a.from(peer, 'hex'))
    for (const channel of this.channels) channel.close()
    for (const member of this.members.values()) if (member.stream) member.stream.destroy()
    await this._appending
    await this.index.close()
    await this.store.close()
  }

  async rename(name) {
    if (name === this.name) return
    this.name = name
    await this._appendProfile()
  }

  async _appendProfile() {
    const profile = this.profile || {}
    await this._append({
      type: messages.PROFILE,
      name: this.name,
      drive: profile.drive || null,
      driveKey: profile.driveKey || null
    })
    await this.meta.put('self', {
      name: this.name,
      drive: profile.drive ? b4a.toString(profile.drive, 'hex') : null
    })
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

  stopTalking(duration, waveform = null) {
    const talk = this._talk
    this._talk = null
    if (talk === null || talk.part === 0) return this._appending
    return this._enqueue(() =>
      this.local.append({
        type: messages.END,
        note: talk.note,
        time: Date.now(),
        duration,
        parts: talk.part,
        waveform: waveform ? b4a.from(waveform.map((v) => Math.round(v * 255))) : null
      })
    )
  }

  // Listening

  async notes() {
    const notes = []
    for await (const { value } of this.notesDb.createReadStream()) {
      notes.push(this._decorate(value))
    }
    return notes.sort((a, b) => a.time - b.time)
  }

  listMembers() {
    const online = this.online
    const list = []
    for (const member of this.members.values()) {
      if (member.core === this.local) continue
      list.push({
        id: member.key,
        name: member.name || 'Joining',
        online: online.has(member.key),
        drive: member.drive
      })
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
    await this.notesDb.put(noteKey(note.from, note.start), note)
    this.emit('note', this._decorate(note))
  }

  // Internals

  // Fields that depend on who is connected right now, added when read
  _decorate(note) {
    if (!note.self) return { ...note, status: note.ended ? 'done' : 'live' }
    const end = note.start + note.parts + 1
    let deliveredTo = 0
    for (const peer of this.local.peers) if (peer.remoteContiguousLength >= end) deliveredTo++
    const status = !note.ended
      ? 'sending'
      : deliveredTo === 0 && note.deliveredTo === 0
        ? 'queued'
        : 'done'
    return { ...note, deliveredTo: Math.max(deliveredTo, note.deliveredTo || 0), status }
  }

  _scheduleDelivery() {
    if (this._delivery) return
    this._delivery = setTimeout(async () => {
      this._delivery = null
      if (this.closing) return
      // Remember the best delivery count, so it survives the peer leaving
      for (const note of await this.notes()) {
        if (!note.self || !note.ended) continue
        const stored = await this._note(note.id)
        if (note.deliveredTo > (stored.deliveredTo || 0)) {
          await this.notesDb.put(noteKey(note.from, note.start), {
            ...stored,
            deliveredTo: note.deliveredTo
          })
          this.emit('note', note)
        }
      }
      this.emit('peers', this.peers)
    }, 250)
  }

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
    const node = await this.notesDb.get(noteKey(from, Number(start)))
    return node === null ? null : node.value
  }

  // Each connection gets a small Protomux channel next to Hypercore's own.
  // Corestore never tells peers which cores exist, so this is how members
  // learn each other's voice log keys, including members they never met.
  // Each message names the sender's own log, which is how we know who is online.
  _attach(conn) {
    const mux = Protomux.from(conn)
    const channel = mux.createChannel({
      protocol: 'walkie-talkie/members',
      id: this.topic,
      onopen: () => {
        channel.paired = true
        channel.keys.send({ self: this.local.key, keys: this._knownKeys() })
        this.emit('peers', this.peers)
      },
      onclose: () => {
        this.channels.delete(channel)
        this.emit('peers', this.peers)
      }
    })
    if (channel === null) return

    channel.paired = false
    channel.remote = null
    channel.keys = channel.addMessage({
      encoding: messages.keys,
      onmessage: ({ self, keys }) => {
        const first = channel.remote === null
        if (first) {
          channel.remote = b4a.toString(self, 'hex')
          this.emit('peers', this.peers)
        }
        // Follow any new logs first, so the sender is a known member by then
        this._onkeys(keys)
          .then(() => first && this._remember(channel.remote, conn.remotePublicKey))
          .catch(() => {})
      }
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
      await this.membersDb.put(hex, { key: hex, peer: null })
      learned = true
    }
    if (!learned) return
    const all = this._knownKeys()
    for (const channel of this.channels) {
      if (channel.paired) channel.keys.send({ self: this.local.key, keys: all })
    }
  }

  _follow(core) {
    const hex = b4a.toString(core.key, 'hex')
    const member = { key: hex, core, name: null, live: -1, stream: null, drive: null, peer: null }
    this.members.set(hex, member)
    this._read(member).catch((err) => {
      if (!this.closing) this.emit('error', err)
    })
    return member
  }

  // Remember the device key (HyperDHT noise key) behind a member's voice log,
  // and from then on dial that device directly whenever it is reachable
  async _remember(memberKey, peerKey) {
    const member = this.members.get(memberKey)
    if (!member || member.core === this.local || !peerKey) return
    const peer = b4a.toString(peerKey, 'hex')
    if (member.peer === peer) return
    await this.membersDb.put(memberKey, { key: memberKey, peer })
    this._dial(member, peer)
  }

  _dial(member, peer) {
    member.peer = peer
    if (this.dialled.has(peer)) return
    if (this.swarm.keyPair && b4a.toString(this.swarm.keyPair.publicKey, 'hex') === peer) return
    this.dialled.add(peer)
    this.swarm.joinPeer(b4a.from(peer, 'hex'))
  }

  async _read(member) {
    const { core } = member
    await core.ready()

    // Download every block, not just the ones we play: this copy is what we
    // hand to members who were offline when the note was recorded.
    if (core !== this.local) core.download({ start: 0, end: -1 })

    const cursor = await this.cursors.get(member.key)
    let seq = cursor === null ? 0 : cursor.value
    member.stream = core.createReadStream({ start: seq, live: true })

    for await (const block of member.stream) {
      await this._apply(member, seq, block)
      seq++
      if (block.type !== messages.CHUNK || block.part === 0) {
        await this.cursors.put(member.key, seq)
      }
    }
  }

  async _apply(member, seq, block) {
    const self = member.core === this.local

    if (block.type === messages.PROFILE) {
      member.name = block.name
      if (block.drive) member.drive = { key: block.drive, driveKey: block.driveKey }
      this.emit('member', { id: member.key, name: member.name, self, drive: member.drive })
      return
    }

    if (block.type === messages.CHANNEL) {
      if (this.title === null) {
        this.title = block.name
        await this.meta.put('title', block.name)
        this.emit('title', block.name)
      }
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
          waveform: [],
          ended: false,
          heard: self || fresh,
          // Arrived while its author was not connected to us: someone relayed it
          relayed: !self && !this.online.has(from),
          deliveredTo: 0
        }
        await this.notesDb.put(noteKey(from, block.note), note)
        if (!self && fresh) {
          member.live = block.note
          this.emit('live-start', note)
        }
        this.emit('note', this._decorate(note))
      }
      if (member.live === block.note) this.emit('live-chunk', noteId, block.data)
      return
    }

    const note = await this._note(noteId)
    if (note === null) return
    note.parts = block.parts
    note.duration = block.duration
    note.waveform =
      block.waveform && block.waveform.byteLength ? [...block.waveform].map((v) => v / 255) : []
    note.ended = true
    note.name = member.name
    await this.notesDb.put(noteKey(from, block.note), note)
    if (member.live === block.note) {
      member.live = -1
      this.emit('live-end', noteId)
    } else if (!self && seq === member.core.length - 1 && Date.now() - block.time < LIVE_WINDOW) {
      // Recorded in one go (the iPad records a whole note, then appends it),
      // so it could not stream. It just landed, though: play it now.
      this.emit('arrived', note)
    }
    this.emit('note', this._decorate(note))
  }
}

function noteKey(from, start) {
  return from + '/' + String(start).padStart(12, '0')
}

module.exports = Room
