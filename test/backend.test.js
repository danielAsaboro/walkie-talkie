const test = require('brittle')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const { EventEmitter } = require('events')
const b4a = require('b4a')
const backend = require('../workers/lib/backend')

test('a member photo travels through an encrypted, sparse profile Hyperdrive', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const ada = await device(t, testnet)
  const bayo = await device(t, testnet)

  const photo = b4a.from('not really a jpeg, but bytes all the same')
  ada.send({ type: 'set-profile', name: 'Ada' })
  ada.send({ type: 'set-avatar', data: b4a.toString(photo, 'base64') })
  ada.send({ type: 'create', title: 'Site crew', req: 1 })
  const { channel } = await ada.next((m) => m.type === 'created')
  const state = await ada.next((m) => m.type === 'state' && m.state.channels.length === 1)
  const invite = state.state.channels[0].invite

  bayo.send({ type: 'set-profile', name: 'Bayo' })
  bayo.send({ type: 'join', invite, req: 1 })

  const seen = await bayo.next(
    (m) =>
      m.type === 'state' && m.state.channels[0]?.members.some((x) => x.name === 'Ada' && x.avatar),
    30000
  )
  const member = seen.state.channels[0].members.find((x) => x.name === 'Ada')
  t.is(member.avatar, 'data:image/jpeg;base64,' + b4a.toString(photo, 'base64'))
  t.ok(channel, 'channel created')
  t.ok(seen.state.network, 'the snapshot reports what HyperDHT knows about the network')
})

async function device(t, testnet) {
  const store = new Corestore(await t.tmp())
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  swarm.on('connection', (conn) => store.replicate(conn))

  const toBackend = new EventEmitter()
  const fromBackend = new EventEmitter()
  const pipe = {
    on: (name, fn) => toBackend.on(name, fn),
    write: (data) => fromBackend.emit('message', JSON.parse(data))
  }
  const app = backend({ pipe, store, swarm })

  t.teardown(
    async () => {
      await app.close()
      await swarm.destroy()
      await store.close()
    },
    { order: 0 }
  )

  return {
    send: (message) => toBackend.emit('data', b4a.from(JSON.stringify(message))),
    next: (fn, ms = 15000) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timed out')), ms)
        fromBackend.on('message', function onmessage(m) {
          if (!fn(m)) return
          clearTimeout(timer)
          fromBackend.removeListener('message', onmessage)
          resolve(m)
        })
      })
  }
}
