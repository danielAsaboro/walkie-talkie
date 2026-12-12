const ReadyResource = require('ready-resource')
const Hyperbee = require('hyperbee')
const Protomux = require('protomux')
const Hypercore = require('hypercore')
const crypto = require('hypercore-crypto')
const id = require('hypercore-id-encoding')
const b4a = require('b4a')
const messages = require('./messages')
const { Bitset, RowList, NoteTable, WAVE } = require('./table')

const [TOPIC, ENCRYPTION, STORAGE] = crypto.namespace('walkie-talkie', 3)
const CARRY = 'carry-'
const PROTOCOL = 'walkie-talkie/members'
const NOBODY = b4a.alloc(32) // the "own log" a courier announces: none

// A note newer than this is played as it arrives. Older ones wait in the list.
const LIVE_WINDOW = 5000
// How long a fresh channel counts as "looking for peers" before "offline"
const SEARCH_WINDOW = 10000

// A room is a shared secret (the invite). Everyone in it keeps:
//   - their own voice log, a Hypercore only they can append to
//   - a full copy of every other member's voice log, so they can pass it on
//     to members who were offline when it was recorded (store-and-forward)
//   - a local Hyperbee index, split with sub() into notes, members (with the
//     DHT key of their device), read cursors and meta. It is the durable
//     record; it is read once at open, and from then on notes live in a flat
//     in-memory table (table.js) that every snapshot reads
// Members it has met are dialled directly over HyperDHT with joinPeer, so the
// crew reconnects without waiting for a topic lookup.
class Room extends ReadyResource {
  static create() {
    return id.encode(crypto.randomBytes(32))
  }

  // A carry invite lets a device relay a channel without being able to
  // listen: it names the topic, which finds the crew and their logs, but not
  // the room key that the encryption key is derived from
  static carryInvite(invite) {
    return CARRY + id.encode(crypto.hash([TOPIC, id.decode(invite)]))
  }

  static isCarry(invite) {
    return invite.startsWith(CARRY)
  }

  static normalize(invite) {
    if (Room.isCarry(invite)) return CARRY + id.encode(id.decode(invite.slice(CARRY.length)))
    return id.encode(id.decode(invite))
  }

  static isInvite(invite) {
    try {
      const key = Room.isCarry(invite) ? invite.slice(CARRY.length) : invite
      return id.decode(key).byteLength === 32
    } catch {
      return false
    }
  }

  constructor(store, swarm, opts = {}) {
    super()

    // A courier holds only the topic: it replicates every log, decrypts none
    this.courier = Room.isCarry(opts.invite)
    if (this.courier) {
      this.roomKey = null
      this.topic = id.decode(opts.invite.slice(CARRY.length))
      this.invite = Room.normalize(opts.invite)
      this.encryptionKey = null
      this.store = store.namespace(crypto.hash([STORAGE, this.topic]))
    } else {
      this.roomKey = id.decode(opts.invite)
      this.invite = id.encode(this.roomKey)
      this.topic = crypto.hash([TOPIC, this.roomKey])
      this.encryptionKey = crypto.hash([ENCRYPTION, this.roomKey])
      this.store = store.namespace(crypto.hash([STORAGE, this.roomKey]))
    }
    this.id = b4a.toString(this.topic, 'hex').slice(0, 16)
    this.swarm = swarm // the internet swarm; joinPeer dialling uses its keys
    this.swarms = [] // it, plus a local-network swarm in no-internet mode
    this.discoveries = []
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
    this._lookupEvery = opts.lookupEvery || 5000
    this._probes = new Map() // device key -> { swarm, at }, dialled after a lookup
    this._looking = null

    // Members are a flat array; a member's index is its id inside the room,
    // stored in note rows and in the online bitset. The local log is index 0.
    this.members = []
    this.channels = new Set()
    this.table = new NoteTable()
    this.order = new RowList(64) // rows sorted by time, for snapshots
    this.online = new Bitset(64)
    this.version = 0 // bumps whenever a snapshot would differ

    this._talk = null
    this._appending = Promise.resolve()
    this._onconnection = this._attach.bind(this)
    this._muxes = new Set() // connections we answer members channel opens on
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

  // Recomputed when a channel pairs, closes or names its sender; never on read
  _refreshOnline() {
    this.online.clear()
    for (const channel of this.channels) {
      if (!channel.paired || !channel.remote) continue
      const i = this._memberIndex(channel.remote)
      if (i !== -1) this.online.set(i)
    }
    this.version++
  }

  _memberIndex(hex) {
    for (let i = 0; i < this.members.length; i++) if (this.members[i].key === hex) return i
    return -1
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
    else if (this.title && !this.courier) {
      // The creator names the channel in its own log, so joiners learn it
      await this._append({ type: messages.CHANNEL, name: this.title })
      await this.meta.put('title', this.title)
    }

    const self = await this.meta.get('self')
    const drive = this.profile ? b4a.toString(this.profile.drive, 'hex') : null
    if (!this.courier && (!self || self.value.name !== this.name || self.value.drive !== drive)) {
      await this._appendProfile()
    }

    // Delivery counts change as connected peers download our blocks
    this.local.on('upload', () => this._scheduleDelivery())
    this.local.on('peer-add', () => this._scheduleDelivery())
    this.local.on('peer-remove', () => this._scheduleDelivery())

    this._follow(this.local, false)
    const known = []
    for await (const { value } of this.membersDb.createReadStream()) {
      known.push(this._follow(this._voiceLog({ key: id.decode(value.key) }), false))
      if (value.peer) this._dial(known[known.length - 1], value.peer)
    }
    // The one full read of the notes index, before any log is tailed
    for await (const { value } of this.notesDb.createReadStream()) this._load(value)
    for (const member of this.courier ? known : [this.members[0], ...known]) this._tail(member)

    this.addSwarm(this.swarm)
    this.discovery = this.discoveries[0]

    // Flip from "looking for peers" to "offline" if nobody turns up
    this._searchTimer = setTimeout(() => this.emit('peers', this.peers), SEARCH_WINDOW + 100)

    // Hyperswarm looks a topic up when it joins, then every 10 to 12 minutes.
    // A peer that announced just after our lookup would stay invisible that
    // long, so while nobody is connected, look again every few seconds.
    // Only look: refreshing the discovery would re-announce too, twenty signed
    // records to twenty nodes each time, and Hyperswarm already re-announces
    // on its own schedule.
    this._lookups = 0
    this._lookup = setInterval(() => {
      this._dropProbes()
      if (this.peers > 0 || this._looking) return
      this._lookups++
      if (this._lookups > 12 && this._lookups % 6 !== 0) return // then every 30s
      this._looking = Promise.all(this.swarms.map((swarm) => this._lookupOnly(swarm))).finally(
        () => {
          this._looking = null
        }
      )
    }, this._lookupEvery)
  }

  // A plain DHT lookup of the topic. Each peer it finds is dialled with
  // joinPeer for a while; members we keep dialling are in this.dialled.
  async _lookupOnly(swarm) {
    const self = swarm.keyPair ? b4a.toString(swarm.keyPair.publicKey, 'hex') : null
    try {
      for await (const data of swarm.dht.lookup(this.topic)) {
        if (this.closing) return
        for (const { publicKey } of data.peers) {
          const hex = b4a.toString(publicKey, 'hex')
          if (hex === self || this.dialled.has(hex) || this._probes.has(hex)) continue
          this._probes.set(hex, { swarm, at: Date.now() })
          swarm.joinPeer(publicKey)
        }
      }
    } catch {
      // offline, or the room closed mid-lookup: the next tick tries again
    }
  }

  // A peer found by a lookup gets a few rounds to connect. Leaving it keeps
  // any connection it made, and stops Hyperswarm retrying a stale record.
  _dropProbes(all = false) {
    const expired = Date.now() - this._lookupEvery * 6
    for (const [hex, probe] of this._probes) {
      if (!all && probe.at > expired) continue
      this._probes.delete(hex)
      if (!this.dialled.has(hex) || probe.swarm !== this.swarm) {
        probe.swarm.leavePeer(b4a.from(hex, 'hex'))
      }
    }
  }

  async _close() {
    clearTimeout(this._searchTimer)
    clearInterval(this._lookup)
    this._dropProbes(true)
    clearTimeout(this._delivery)
    // Destroy our own discovery sessions rather than swarm.leave(topic): leave
    // ends every session on the topic, and a courier invite for this channel
    // open on the same device shares the topic with us
    for (const swarm of this.swarms) swarm.removeListener('connection', this._onconnection)
    await Promise.all(this.discoveries.map((d) => d.destroy().catch(() => {})))
    for (const peer of this.dialled) this.swarm.leavePeer(b4a.from(peer, 'hex'))
    for (const mux of this._muxes) mux.unpair({ protocol: PROTOCOL, id: this.topic })
    this._muxes.clear()
    for (const channel of this.channels) channel.close()
    for (const member of this.members) if (member.stream) member.stream.destroy()
    await this._appending
    await this.index.close()
    await this.store.close()
  }

  // Join this channel on another swarm too (the local network's, see local.js)
  addSwarm(swarm) {
    if (this.swarms.includes(swarm)) return
    this.swarms.push(swarm)
    swarm.on('connection', this._onconnection)
    for (const conn of swarm.connections) this._attach(conn)
    this.discoveries.push(swarm.join(this.topic, { server: true, client: true }))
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
        waveform: waveform
          ? Uint8Array.from(waveform.slice(0, WAVE), (v) => Math.round(v * 255))
          : null
      })
    )
  }

  // Listening

  // Every note, oldest first, as plain objects for the UI. Reads only the flat
  // table: no index scan, no per-note lookups.
  notes() {
    const out = new Array(this.order.length)
    for (let i = 0; i < this.order.length; i++) out[i] = this._row(this.order.get(i))
    return out
  }

  listMembers() {
    const list = []
    for (let i = 1; i < this.members.length; i++) {
      const member = this.members[i]
      list.push({
        id: member.key,
        name: member.name || 'Joining',
        online: this.online.get(i),
        drive: member.drive
      })
    }
    return list
  }

  async audio(noteId) {
    const row = this._find(noteId)
    if (row === -1) throw new Error('No such note: ' + noteId)
    const t = this.table
    const member = this.members[t.member[row]]
    const chunks = []
    for (let seq = t.start[row]; seq < t.start[row] + t.parts[row]; seq++) {
      const block = await member.core.get(seq, { timeout: 10000 })
      chunks.push(block.data)
    }
    return { note: this._row(row), data: b4a.concat(chunks) }
  }

  async markHeard(noteId) {
    const row = this._find(noteId)
    if (row === -1 || this.table.heard.get(row)) return
    this.table.heard.set(row)
    this.version++
    await this._persist(row)
    this.emit('note', this._row(row))
  }

  // The note table

  _row(row) {
    const t = this.table
    const m = t.member[row]
    const self = m === 0
    const ended = t.ended.get(row)
    const member = this.members[m]
    return {
      id: member.key + ':' + t.start[row],
      from: member.key,
      name: member.name,
      self,
      start: t.start[row],
      time: t.time[row],
      mime: t.mimeOf(row),
      parts: t.parts[row],
      duration: t.duration[row],
      wave: b4a.toString(t.waveOf(row), 'hex'),
      ended,
      heard: self || t.heard.get(row),
      relayed: t.relayed.get(row),
      deliveredTo: t.delivered[row],
      status: !ended
        ? self
          ? 'sending'
          : 'live'
        : self && t.delivered[row] === 0
          ? 'queued'
          : 'done'
    }
  }

  _addRow(m, start, time, mime) {
    const t = this.table
    const row = t.add(m, start, time, mime)
    this.members[m].rows.push(row)
    // Keep `order` sorted by time; new notes almost always go at the end
    this.order.push(row)
    let i = this.order.length - 1
    const rows = this.order.rows
    while (i > 0 && t.time[rows[i - 1]] > time) {
      rows[i] = rows[i - 1]
      i--
    }
    rows[i] = row
    this.version++
    return row
  }

  // A member's rows are in log order, so their starts are sorted: binary search
  _rowOf(m, start) {
    const list = this.members[m].rows
    let lo = 0
    let hi = list.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      const row = list.get(mid)
      const s = this.table.start[row]
      if (s === start) return row
      if (s < start) lo = mid + 1
      else hi = mid - 1
    }
    return -1
  }

  _find(noteId) {
    const [from, start] = noteId.split(':')
    const m = this._memberIndex(from)
    return m === -1 ? -1 : this._rowOf(m, Number(start))
  }

  // Rebuild a row from its durable record (notes sub-index)
  _load(value) {
    const m = this._memberIndex(value.from)
    if (m === -1 || this._rowOf(m, value.start) !== -1) return
    const t = this.table
    const row = this._addRow(m, value.start, value.time, value.mime || '')
    t.parts[row] = value.parts
    t.duration[row] = value.duration
    t.delivered[row] = value.deliveredTo || 0
    if (value.ended) t.ended.set(row)
    if (value.heard) t.heard.set(row)
    if (value.relayed) t.relayed.set(row)
    if (typeof value.wave === 'string') t.setWave(row, b4a.from(value.wave, 'hex'))
    else if (Array.isArray(value.waveform)) {
      t.setWave(
        row,
        Uint8Array.from(value.waveform, (v) => Math.round(v * 255))
      )
    }
  }

  _persist(row) {
    const { wave, status, id, name, self, ...record } = this._row(row)
    void status
    void id
    void name
    void self
    return this.notesDb.put(noteKey(record.from, record.start), { ...record, wave })
  }

  // Internals

  // A connected peer that holds our log up to `remoteContiguousLength` has
  // every note that ends before it. Counts only ever go up, so they survive
  // the peer leaving; only changed rows are written back.
  _scheduleDelivery() {
    if (this._delivery) return
    this._delivery = setTimeout(async () => {
      this._delivery = null
      if (this.closing) return
      const t = this.table
      const peers = this.local.peers.map((p) => p.remoteContiguousLength)
      const own = this.members[0].rows
      const changed = []
      for (let i = 0; i < own.length; i++) {
        const row = own.get(i)
        if (!t.ended.get(row)) continue
        const end = t.start[row] + t.parts[row] + 1
        let count = 0
        for (const length of peers) if (length >= end) count++
        if (count > t.delivered[row]) {
          t.delivered[row] = count
          changed.push(row)
        }
      }
      if (changed.length) this.version++
      for (const row of changed) {
        await this._persist(row)
        this.emit('note', this._row(row))
      }
      this.emit('peers', this.peers)
    }, 250)
  }

  _voiceLog(opts) {
    // A courier can't decrypt, so it handles blocks as opaque bytes
    if (this.courier) return this.store.get(opts)
    return this.store.get({
      ...opts,
      valueEncoding: messages.block,
      encryption: { key: this.encryptionKey }
    })
  }

  // What a courier can know without the key: how much it carries
  carrying() {
    let blocks = 0
    let bytes = 0
    for (let i = 1; i < this.members.length; i++) {
      blocks += this.members[i].core.contiguousLength
      bytes += this.members[i].core.byteLength
    }
    return { logs: this.members.length - 1, blocks, bytes }
  }

  _enqueue(fn) {
    this._appending = this._appending.then(fn).catch((err) => this.emit('error', err))
    return this._appending
  }

  _append(block) {
    return this._enqueue(() => this.local.append(block))
  }

  // Each connection gets a small Protomux channel next to Hypercore's own.
  // Corestore never tells peers which cores exist, so this is how members
  // learn each other's voice log keys, including members they never met.
  // Each message names the sender's own log, which is how we know who is online.
  _attach(conn) {
    const mux = Protomux.from(conn)
    // Two devices share one connection across all their channels. Protomux
    // rejects an open nobody is waiting for, so a channel one side joins
    // after the connection exists would never pair; pair() answers it.
    if (!this._muxes.has(mux)) {
      this._muxes.add(mux)
      mux.pair({ protocol: PROTOCOL, id: this.topic }, () => this._attach(conn))
      conn.once('close', () => this._muxes.delete(mux))
    }
    const channel = mux.createChannel({
      protocol: PROTOCOL,
      id: this.topic,
      onopen: () => {
        channel.paired = true
        this._refreshOnline()
        channel.keys.send({ self: this._self(), keys: this._knownKeys() })
        this.emit('peers', this.peers)
      },
      onclose: () => {
        this.channels.delete(channel)
        this._refreshOnline()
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
        // A courier names no log of its own: it's a peer, not a member
        if (first) channel.remote = b4a.equals(self, NOBODY) ? '' : b4a.toString(self, 'hex')
        // Follow any new logs first, so the sender is a known member by then
        this._onkeys(keys)
          .then(() => {
            if (!first) return
            this._refreshOnline()
            this.emit('peers', this.peers)
            return this._remember(channel.remote, conn.remotePublicKey)
          })
          .catch(() => {})
      }
    })
    // Older peers ignore a message type they don't know
    channel.signal = channel.addMessage({
      encoding: messages.signal,
      onmessage: (m) => this._onsignal(channel, m)
    })
    this.channels.add(channel)
    channel.open()
  }

  // Calls (renderer/call.js): offers, answers, ICE candidates and call
  // control go to one member, on the members channel of a connection to them.
  // No server: if we aren't connected to them right now, it returns false.
  signal(to, { call, kind, data = '' }) {
    if (this.courier || !this.local.keyPair) return false
    let channel = null
    for (const c of this.channels) if (c.paired && c.remote === to) channel = c
    if (channel === null) return false
    const m = { topic: this.topic, from: this.local.key, to: b4a.from(to, 'hex'), call, kind, data }
    const signature = crypto.sign(messages.signedBytes(m), this.local.keyPair.secretKey)
    channel.signal.send({ ...m, signer: this.local.keyPair.publicKey, signature })
    return true
  }

  // A signal counts only if it is addressed to our log, comes from the member
  // this connection introduced itself as, and is signed by that member's log
  // key pair for this channel. Couriers neither send nor receive calls.
  _onsignal(channel, m) {
    if (this.courier || !channel.remote) return
    if (!b4a.equals(m.to, this.local.key)) return
    const from = b4a.toString(m.from, 'hex')
    if (from !== channel.remote || this._memberIndex(from) <= 0) return
    if (!b4a.equals(Hypercore.key(m.signer), m.from)) return
    const signed = messages.signedBytes({ ...m, topic: this.topic })
    if (!crypto.verify(signed, m.signature, m.signer)) return
    this.emit('signal', { from, call: m.call, kind: m.kind, data: m.data })
  }

  _knownKeys() {
    const members = this.courier ? this.members.slice(1) : this.members
    return members.map((member) => member.core.key)
  }

  _self() {
    return this.courier ? NOBODY : this.local.key
  }

  async _onkeys(keys) {
    let learned = false
    for (const key of keys) {
      const hex = b4a.toString(key, 'hex')
      if (this._memberIndex(hex) !== -1) continue
      this._follow(this._voiceLog({ key }))
      await this.membersDb.put(hex, { key: hex, peer: null })
      learned = true
    }
    if (!learned) return
    const all = this._knownKeys()
    for (const channel of this.channels) {
      if (channel.paired) channel.keys.send({ self: this._self(), keys: all })
    }
  }

  _follow(core, tail = true) {
    const hex = b4a.toString(core.key, 'hex')
    if (this.members.length === 255) throw new Error('A channel holds at most 255 members')
    const member = {
      index: this.members.length,
      key: hex,
      core,
      name: null,
      live: -1, // row of the note streaming live from them, or -1
      rows: new RowList(),
      stream: null,
      drive: null,
      peer: null
    }
    this.members.push(member)
    if (tail) this._tail(member)
    return member
  }

  _tail(member) {
    this._read(member).catch((err) => {
      if (!this.closing) this.emit('error', err)
    })
  }

  // Remember the device key (HyperDHT noise key) behind a member's voice log,
  // and from then on dial that device directly whenever it is reachable
  async _remember(memberKey, peerKey) {
    const member = this.members[this._memberIndex(memberKey)]
    if (!member || member.index === 0 || !peerKey) return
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

    // A courier only carries: download everything, read nothing
    if (this.courier) {
      core.on('download', () => this.emit('carried'))
      return
    }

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
    const self = member.index === 0

    if (block.type === messages.PROFILE) {
      member.name = block.name
      if (block.drive) member.drive = { key: block.drive, driveKey: block.driveKey }
      this.version++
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

    const t = this.table
    const m = member.index

    if (block.type === messages.CHUNK) {
      if (block.part === 0) {
        // Live means we were already caught up with this member when the note
        // began. A note pulled in as part of a backlog sync is a missed note,
        // however recently it was recorded.
        const atTip = seq === member.core.length - 1
        const fresh = atTip && Date.now() - block.time < LIVE_WINDOW
        let row = this._rowOf(m, block.note)
        if (row === -1) {
          row = this._addRow(m, block.note, block.time, block.mime)
          if (self || fresh) t.heard.set(row)
          // Arrived while its author was not connected to us: someone relayed it
          if (!self && !this.online.get(m)) t.relayed.set(row)
          await this._persist(row)
        }
        if (!self && fresh) {
          member.live = row
          this.emit('live-start', this._row(row))
        }
        this.emit('note', this._row(row))
      }
      if (member.live !== -1 && t.start[member.live] === block.note) {
        this.emit('live-chunk', member.key + ':' + block.note, block.data)
      }
      return
    }

    const row = this._rowOf(m, block.note)
    if (row === -1) return
    t.parts[row] = block.parts
    t.duration[row] = block.duration
    t.setWave(row, block.waveform)
    t.ended.set(row)
    this.version++
    await this._persist(row)
    if (member.live === row) {
      member.live = -1
      this.emit('live-end', member.key + ':' + block.note)
    } else if (!self && seq === member.core.length - 1 && Date.now() - block.time < LIVE_WINDOW) {
      // Recorded in one go (the iPad records a whole note, then appends it),
      // so it could not stream. It just landed, though: play it now.
      this.emit('arrived', this._row(row))
    }
    this.emit('note', this._row(row))
  }
}

function noteKey(from, start) {
  return from + '/' + String(start).padStart(12, '0')
}

module.exports = Room
