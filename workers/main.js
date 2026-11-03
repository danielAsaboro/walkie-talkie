// Based on https://github.com/holepunchto/hello-pear-worker v1.2.0
//
// The P2P backend. Electron's main process spawns this file in an embedded
// Bare runtime and pipes bytes between it and the renderer. Every message on
// that pipe is JSON, except the updater strings Electron itself matches on.

const PearRuntime = require('pear-runtime')
const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const Hyperbee = require('hyperbee')
const goodbye = require('graceful-goodbye')
const FramedStream = require('framed-stream')
const path = require('bare-path')
const b4a = require('b4a')
const Room = require('./lib/room')

const argv = (index) => Bare.argv[index + 2]

const config = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4),
  app: argv(5)
}

const pipe = new FramedStream(Bare.IPC)
const store = new Corestore(path.join(config.dir, 'pear-runtime', 'corestore'))
const swarm = new Hyperswarm()
const settings = new Hyperbee(store.get({ name: 'settings' }), {
  keyEncoding: 'utf-8',
  valueEncoding: 'json'
})

// One Corestore replicates everything over every connection: the app's own
// update drive and every voice log in the room.
swarm.on('connection', (conn) => store.replicate(conn))

// The OTA updater parses package.json#upgrade as soon as it is constructed,
// so only build it when updates are on (packaged builds with a real key).
let pear = null
if (config.updates) {
  pear = new PearRuntime({ ...config, swarm, store })
  pear.updater.on('error', (err) => send({ type: 'error', message: err.message }))
  pear.updater.on('update-scheduled', (delay) => send({ type: 'update-scheduled', delay }))
  pear.updater.on('updating', () => send({ type: 'updating' }))
  pear.updater.on('updated', () => send({ type: 'updated' }))
  swarm.join(pear.updater.drive.core.discoveryKey, { client: true, server: false })
}

let room = null

goodbye(async () => {
  if (room) await room.close()
  await swarm.destroy()
  if (pear) await pear.close()
  await settings.close()
  await store.close()
})

pipe.on('data', (data) => {
  const raw = b4a.toString(data)

  if (raw === 'pear:applyUpdate') {
    applyUpdate()
    return
  }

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

async function applyUpdate() {
  try {
    await pear.ready()
    await pear.updater.applyUpdate()
    pipe.write('pear:updateApplied')
  } catch (err) {
    pipe.write('pear:updateFailed ' + err.message)
  }
}

function send(message) {
  pipe.write(JSON.stringify(message))
}
