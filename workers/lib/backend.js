// The app's P2P backend, shared by the desktop worker (workers/main.js) and the
// iPad worklet (mobile/worklet.js). It speaks JSON over a FramedStream `pipe`.

const Hyperbee = require('hyperbee')
const b4a = require('b4a')
const Room = require('./room')

module.exports = function backend({ pipe, store, swarm, onraw = null }) {
  const settings = new Hyperbee(store.get({ name: 'settings' }), {
    keyEncoding: 'utf-8',
    valueEncoding: 'json'
  })

  let room = null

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

    handle(message).catch((err) => send({ type: 'error', message: err.message }))
  })

  async function handle(message) {
    switch (message.type) {
      case 'hello':
        return sendState()
      case 'set-name':
        await settings.put('name', message.name)
        if (room) await openRoom(room.invite)
        return sendState()
      case 'create-room':
        await openRoom(Room.create())
        return sendState()
      case 'join-room':
        await openRoom(message.invite)
        return sendState()
      case 'leave-room':
        await closeRoom()
        await settings.del('invite')
        return sendState()
      case 'talk-start':
        return room && room.startTalking(message.mime)
      case 'talk-chunk':
        return room && room.talk(b4a.from(message.data, 'base64'))
      case 'talk-end':
        return room && room.stopTalking(message.duration)
      case 'play': {
        const { note, data } = await room.audio(message.id)
        return send({
          type: 'audio',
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

  async function openRoom(invite) {
    await closeRoom()
    const name = await get('name')
    room = new Room(store, swarm, { invite, name })

    room.on('error', (err) => send({ type: 'error', message: err.message }))
    room.on('peers', (peers) => send({ type: 'peers', peers }))
    room.on('member', (member) => send({ type: 'member', member }))
    room.on('note', (note) => send({ type: 'note', note }))
    room.on('arrived', (note) => send({ type: 'arrived', note }))
    room.on('live-start', (note) => send({ type: 'live-start', note }))
    room.on('live-chunk', (id, data) =>
      send({ type: 'live-chunk', id, data: b4a.toString(data, 'base64') })
    )
    room.on('live-end', (id) => send({ type: 'live-end', id }))

    await room.ready()
    await settings.put('invite', room.invite)
  }

  async function closeRoom() {
    if (room === null) return
    const closing = room
    room = null
    await closing.close()
  }

  async function sendState() {
    const name = await get('name')
    if (room === null) {
      const invite = await get('invite')
      if (name && invite) {
        await openRoom(invite)
        return sendState()
      }
    }

    send({
      type: 'state',
      name,
      room:
        room === null
          ? null
          : {
              invite: room.invite,
              peers: room.peers,
              members: await room.listMembers(),
              notes: await room.notes()
            }
    })
  }

  async function get(key) {
    const node = await settings.get(key)
    return node === null ? null : node.value
  }

  function send(message) {
    pipe.write(JSON.stringify(message))
  }

  return {
    send,
    async close() {
      await closeRoom()
      await settings.close()
    }
  }
}
