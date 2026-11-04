// Based on https://github.com/holepunchto/hello-pear-worker v1.2.0
//
// The desktop P2P worker. Electron's main process spawns this file in an
// embedded Bare runtime and pipes bytes between it and the renderer. Every
// message is JSON (see lib/backend.js), except the updater strings Electron
// itself matches on.

const PearRuntime = require('pear-runtime')
const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const goodbye = require('graceful-goodbye')
const FramedStream = require('framed-stream')
const path = require('bare-path')
const backend = require('./lib/backend')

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

// One Corestore replicates everything over every connection: the app's own
// update drive and every voice log in the room.
swarm.on('connection', (conn) => store.replicate(conn))

const app = backend({ pipe, store, swarm, onraw })

// The OTA updater parses package.json#upgrade as soon as it is constructed,
// so only build it when updates are on (packaged builds with a real key).
let pear = null
if (config.updates) {
  pear = new PearRuntime({ ...config, swarm, store })
  pear.updater.on('error', (err) => app.send({ type: 'error', message: err.message }))
  pear.updater.on('update-scheduled', (delay) => app.send({ type: 'update-scheduled', delay }))
  pear.updater.on('updating', () => app.send({ type: 'updating' }))
  pear.updater.on('updated', () => app.send({ type: 'updated' }))
  swarm.join(pear.updater.drive.core.discoveryKey, { client: true, server: false })
}

// When Electron goes away the pipe closes: leave the swarm and exit, rather
// than stay behind as a ghost peer that others keep seeing in reach
pipe.on('close', () => goodbye.exit())
pipe.on('error', () => goodbye.exit())

goodbye(async () => {
  // Never hang on the way out; a stuck teardown would keep the swarm alive
  setTimeout(() => Bare.exit(0), 3000)
  await app.close()
  await swarm.destroy()
  if (pear) await pear.close()
  await store.close()
})

function onraw(raw) {
  if (raw !== 'pear:applyUpdate') return false
  applyUpdate()
  return true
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
