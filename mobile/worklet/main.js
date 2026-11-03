// The iPad's P2P backend, run by react-native-bare-kit in a Bare worklet.
// lib/ is copied from ../workers/lib by `npm run sync`, so the iPad and the
// Mac run exactly the same Room code.

const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const FramedStream = require('framed-stream')
const path = require('bare-path')
const backend = require('./lib/backend')

const [dir] = Bare.argv

const pipe = new FramedStream(globalThis.BareKit.IPC)
const store = new Corestore(path.join(dir, 'walkie-talkie', 'corestore'))
const swarm = new Hyperswarm()

swarm.on('connection', (conn) => store.replicate(conn))

backend({ pipe, store, swarm })
