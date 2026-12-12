// The app's P2P backend, shared by the desktop worker (workers/main.js) and the
// iPad worklet (mobile/worklet/main.js). It runs every channel the user has
// joined at once and speaks JSON over a FramedStream `pipe`:
//
//   in   hello, set-profile, set-avatar, create, join, leave, talk-start,
//        talk-chunk, talk-end, play, heard, call-signal
//
// Each device also owns a profile Hyperdrive holding its photo. Its key and
// encryption key travel in the member's PROFILE block, so only channel members
// can read it, and they download just /avatar.jpg from it (sparse).
//   out  state (a snapshot, debounced; a channel's `notes` is null when they
//        are unchanged since the last one), audio, live-start, live-chunk,
//        live-end, arrived, created, joined, failed, error, call-signal
//
// call-signal carries a live call's signalling (renderer/call.js) between
// this window and one member: { channel, to | from, call, kind, data }. When
// that member isn't connected right now, the window gets kind 'unreachable'.

const Hyperbee = require('hyperbee')
const Hyperdrive = require('hyperdrive')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')
const Room = require('./room')
const LocalNet = require('./local')

module.exports = function backend({ pipe, store, swarm, onraw = null }) {
  const settings = new Hyperbee(store.get({ name: 'settings' }), {
    keyEncoding: 'utf-8',
    valueEncoding: 'json'
  })

  const rooms = new Map()
  // No-internet mode: a second swarm over the local network (see local.js)
  const local = new LocalNet()
  local.on('swarm', (localSwarm) => {
    localSwarm.on('connection', (conn) => store.replicate(conn))
    localSwarm.on('connection', () => scheduleState())
    for (const room of rooms.values()) room.addSwarm(localSwarm)
    scheduleState()
  })
  const drives = new Map() // profile drive key (hex) -> { drive, avatar }
  let profile = null
  let own = null // this device's profile drive
  let ready = null
  let snapshot = null
  // The note list version last sent for each room. A snapshot carries a
  // room's notes only when they changed, `notes: null` otherwise.
  const sentVersions = new Map()

  pipe.on('data', (data) => {
    const raw = b4a.toString(data)
    if (onraw !== null && onraw(raw)) return

    let message
    try {
      message = JSON.parse(raw)
    } catch {
      send({ type: 'error', message: 'Not JSON: ' + raw.slice(0, 40) })
      return
    }

    handle(message).catch((err) => {
      if (message.req) send({ type: 'failed', req: message.req, message: err.message })
      else send({ type: 'error', message: err.message })
    })
  })

  function boot() {
    if (ready === null) ready = restore()
    return ready
  }

  async function restore() {
    await settings.ready()
    const node = await settings.get('profile')
    profile = node && node.value

    let secret = await settings.get('drive-key')
    if (secret === null) {
      await settings.put('drive-key', b4a.toString(crypto.randomBytes(32), 'hex'))
      secret = await settings.get('drive-key')
    }
    const encryptionKey = b4a.from(secret.value, 'hex')
    own = await openDrive(null, encryptionKey)
    local.listen()
    for await (const { value } of settings.createReadStream({ gt: 'channels/', lt: 'channels0' })) {
      await openRoom(value.invite, value.title)
    }
  }

  async function handle(message) {
    await boot()
    const room = message.channel ? rooms.get(message.channel) : null

    switch (message.type) {
      case 'hello':
        sentVersions.clear() // a fresh window needs every note once
        return sendState()
      case 'local-host':
        await local.host()
        return sendState()
      case 'local-stop':
        await local.close()
        local.listen()
        return sendState()
      case 'set-avatar':
        await own.drive.put('/avatar.jpg', b4a.from(message.data, 'base64'))
        own.avatar = 'data:image/jpeg;base64,' + message.data
        return sendState()
      case 'set-profile':
        profile = { name: message.name }
        await settings.put('profile', profile)
        for (const r of rooms.values()) await r.rename(message.name)
        return sendState()
      case 'create': {
        const r = await openRoom(Room.create(), message.title)
        await sendState()
        return send({ type: 'created', req: message.req, channel: r.id })
      }
      case 'join': {
        if (!Room.isInvite(message.invite)) {
          throw new Error('This invite is not valid. Check that you copied all 52 characters.')
        }
        const r = await openRoom(message.invite, null)
        await sendState()
        return send({ type: 'joined', req: message.req, channel: r.id })
      }
      case 'leave':
        if (!room) return
        rooms.delete(room.id)
        await settings.del('channels/' + room.id)
        await room.close()
        return sendState()
      case 'talk-start':
        return room && room.startTalking(message.mime)
      case 'talk-chunk':
        return room && room.talk(b4a.from(message.data, 'base64'))
      case 'talk-end':
        return room && room.stopTalking(message.duration, message.waveform)
      case 'play': {
        const { note, data } = await room.audio(message.id)
        return send({
          type: 'audio',
          req: message.req,
          id: note.id,
          mime: note.mime,
          data: b4a.toString(data, 'base64')
        })
      }
      case 'heard':
        return room && room.markHeard(message.id)
      case 'call-signal': {
        const { to, call, kind, data } = message
        if (room && room.signal(to, { call, kind, data })) return
        return send({
          type: 'call-signal',
          channel: message.channel,
          from: to,
          call,
          kind: 'unreachable',
          data: ''
        })
      }
      default:
        send({ type: 'error', message: 'Unknown message: ' + message.type })
    }
  }

  async function openRoom(invite, title) {
    const normal = Room.normalize(invite)
    const existing = [...rooms.values()].find((r) => r.invite === normal)
    if (existing) return existing
    const room = new Room(store, swarm, {
      invite,
      name: profile ? profile.name : null,
      title,
      profile: { drive: own.drive.key, driveKey: own.drive.encryptionKey }
    })
    rooms.set(room.id, room)
    if (local.swarm) room.addSwarm(local.swarm)

    const changed = () => scheduleState()
    room.on('error', (err) => send({ type: 'error', message: err.message }))
    room.on('peers', changed)
    room.on('carried', changed)
    room.on('member', (member) => {
      if (member.drive && !member.self) {
        openDrive(member.drive.key, member.drive.driveKey).catch(() => {})
      }
      changed()
    })
    room.on('note', changed)
    room.on('title', async (name) => {
      await settings.put('channels/' + room.id, { invite: room.invite, title: name })
      changed()
    })
    room.on('arrived', (note) => send({ type: 'arrived', channel: room.id, note }))
    room.on('live-start', (note) => send({ type: 'live-start', channel: room.id, note }))
    room.on('live-chunk', (id, data) =>
      send({ type: 'live-chunk', channel: room.id, id, data: b4a.toString(data, 'base64') })
    )
    room.on('live-end', (id) => send({ type: 'live-end', channel: room.id, id }))
    room.on('signal', (signal) => send({ type: 'call-signal', channel: room.id, ...signal }))

    await room.ready()
    await settings.put('channels/' + room.id, { invite: room.invite, title: room.title })
    return room
  }

  // Profile drives, ours (key null, so it is writable) and every member's.
  // Ours lives in its own Corestore namespace; members' are read-only and
  // sparse: only the avatar's blocks are ever requested.
  async function openDrive(key, encryptionKey) {
    const hex = key && b4a.toString(key, 'hex')
    if (hex && drives.has(hex)) return drives.get(hex)

    const drive = new Hyperdrive(key ? store : store.namespace('profile'), key, { encryptionKey })
    const entry = { drive, avatar: null }
    await drive.ready()
    drives.set(b4a.toString(drive.key, 'hex'), entry)

    const load = async () => {
      const bytes = await drive.get('/avatar.jpg', { wait: true, timeout: 15000 }).catch(() => null)
      if (bytes) {
        entry.avatar = 'data:image/jpeg;base64,' + b4a.toString(bytes, 'base64')
        scheduleState()
      }
    }
    if (key) drive.core.on('append', load) // they changed their photo
    load()
    return entry
  }

  function avatarOf(member) {
    if (!member.drive) return null
    const entry = drives.get(b4a.toString(member.drive.key, 'hex'))
    return entry ? entry.avatar : null
  }

  // Snapshots are cheap to build but chatty while someone talks, so changes
  // inside one frame collapse into one message
  function scheduleState() {
    if (snapshot) return
    snapshot = setTimeout(() => {
      snapshot = null
      sendState().catch((err) => send({ type: 'error', message: err.message }))
    }, 60)
  }

  async function sendState() {
    const channels = []
    for (const room of rooms.values()) {
      channels.push({
        id: room.id,
        name: room.title || (room.courier ? 'Carried channel' : 'Joining channel'),
        courier: room.courier,
        // Full members can hand out a carry invite; couriers see what they hold
        carry: room.courier ? null : Room.carryInvite(room.invite),
        carrying: room.courier ? room.carrying() : null,
        invite: room.invite,
        // Our own member id here, which a call compares to settle glare
        self: room.courier ? null : b4a.toString(room.key, 'hex'),
        status: room.status,
        members: room
          .listMembers()
          .map(({ drive, ...m }) => ({ ...m, avatar: avatarOf({ drive }) })),
        notes: sentVersions.get(room.id) === room.version ? null : room.notes()
      })
      sentVersions.set(room.id, room.version)
    }
    const dht = swarm.dht
    send({
      type: 'state',
      state: {
        profile: profile && { ...profile, avatar: own ? own.avatar : null },
        channels,
        // What HyperDHT knows about our network: whether peers can reach us
        // directly or every connection needs holepunching
        network: dht
          ? {
              firewalled: dht.firewalled,
              randomized: !!dht.randomized,
              host: dht.host || null,
              port: dht.port || null,
              connections: swarm.connections.size,
              local: {
                role: local.role, // 'host', 'member' or null
                host: local.bootstrap ? local.bootstrap.host : null,
                connections: local.swarm ? local.swarm.connections.size : 0
              }
            }
          : null
      }
    })
  }

  function send(message) {
    pipe.write(JSON.stringify(message))
  }

  boot().catch((err) => send({ type: 'error', message: err.message }))

  return {
    send,
    async close() {
      clearTimeout(snapshot)
      for (const room of rooms.values()) await room.close()
      for (const { drive } of drives.values()) await drive.close()
      await local.close()
      await settings.close()
    }
  }
}
