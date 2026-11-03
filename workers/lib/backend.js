// The app's P2P backend, shared by the desktop worker (workers/main.js) and the
// iPad worklet (mobile/worklet/main.js). It runs every channel the user has
// joined at once and speaks JSON over a FramedStream `pipe`:
//
//   in   hello, set-profile, create, join, leave, talk-start, talk-chunk,
//        talk-end, play, heard
//   out  state (a full snapshot, debounced), audio, live-start, live-chunk,
//        live-end, arrived, created, joined, failed, error

const Hyperbee = require('hyperbee')
const b4a = require('b4a')
const Room = require('./room')

module.exports = function backend({ pipe, store, swarm, onraw = null }) {
  const settings = new Hyperbee(store.get({ name: 'settings' }), {
    keyEncoding: 'utf-8',
    valueEncoding: 'json'
  })

  const rooms = new Map()
  let profile = null
  let ready = null
  let snapshot = null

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
    for await (const { value } of settings.createReadStream({ gt: 'channels/', lt: 'channels0' })) {
      await openRoom(value.invite, value.title)
    }
  }

  async function handle(message) {
    await boot()
    const room = message.channel ? rooms.get(message.channel) : null

    switch (message.type) {
      case 'hello':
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
      default:
        send({ type: 'error', message: 'Unknown message: ' + message.type })
    }
  }

  async function openRoom(invite, title) {
    const normal = Room.normalize(invite)
    const existing = [...rooms.values()].find((r) => r.invite === normal)
    if (existing) return existing
    const room = new Room(store, swarm, { invite, name: profile ? profile.name : null, title })
    rooms.set(room.id, room)

    const changed = () => scheduleState()
    room.on('error', (err) => send({ type: 'error', message: err.message }))
    room.on('peers', changed)
    room.on('member', changed)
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

    await room.ready()
    await settings.put('channels/' + room.id, { invite: room.invite, title: room.title })
    return room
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
        name: room.title || 'Joining channel',
        invite: room.invite,
        status: room.status,
        members: room.listMembers(),
        notes: await room.notes()
      })
    }
    send({ type: 'state', state: { profile, channels } })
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
      await settings.close()
    }
  }
}
