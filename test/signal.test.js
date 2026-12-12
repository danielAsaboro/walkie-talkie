// Call signalling between members (renderer/call.js rides on it): a message
// reaches only the member it is addressed to, only on the channel it was
// sent in, and only if the member it claims to be from signed it. Real
// Hyperswarm connections on a local DHT testnet.

const test = require('brittle')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const crypto = require('hypercore-crypto')
const { EventEmitter } = require('events')
const b4a = require('b4a')
const Room = require('../workers/lib/room')
const messages = require('../workers/lib/messages')
const backend = require('../workers/lib/backend')

test('a signal reaches the member it is addressed to, and nobody else', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()
  const a = await peer(t, testnet, invite, 'Ada')
  const b = await peer(t, testnet, invite, 'Bayo')
  const c = await peer(t, testnet, invite, 'Chidi')
  await allMet([a, b, c])

  const atB = collect(b.room)
  const atC = collect(c.room)
  const ok = a.room.signal(hex(b.room.key), { call: 'c1', kind: 'offer', data: '{"sdp":"v=0"}' })
  t.ok(ok, 'sent while Bayo is connected')

  const got = await atB.next()
  t.alike(got, { from: hex(a.room.key), call: 'c1', kind: 'offer', data: '{"sdp":"v=0"}' })
  await settle()
  t.is(atC.list.length, 0, 'Chidi, in the same channel, hears nothing')

  t.absent(
    a.room.signal(hex(crypto.randomBytes(32)), { call: 'c1', kind: 'ring' }),
    'no route to a stranger'
  )
})

test('forged, misaddressed and cross-channel signals are dropped', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()
  const a = await peer(t, testnet, invite, 'Ada')
  const b = await peer(t, testnet, invite, 'Bayo')
  const c = await peer(t, testnet, invite, 'Chidi')
  await allMet([a, b, c])
  const atB = collect(b.room)

  // Chidi, on his own connection to Bayo, claims to be Ada. He can't sign
  // with Ada's key, so he signs with his own
  const toBayo = channelTo(c.room, b.room)
  const forged = {
    topic: c.room.topic,
    from: a.room.key,
    to: b.room.key,
    call: 'x',
    kind: 'hangup',
    data: ''
  }
  toBayo.signal.send({
    ...forged,
    signer: c.room.local.keyPair.publicKey,
    signature: crypto.sign(messages.signedBytes(forged), c.room.local.keyPair.secretKey)
  })

  // Chidi as himself, correctly signed, but the message names Ada's log as
  // its sender on a connection that introduced itself as Chidi
  const wrongSender = { ...forged, from: c.room.key }
  toBayo.signal.send({
    ...wrongSender,
    from: a.room.key,
    signer: c.room.local.keyPair.publicKey,
    signature: crypto.sign(messages.signedBytes(wrongSender), c.room.local.keyPair.secretKey)
  })

  // Signed for another channel's topic, replayed into this one
  const elsewhere = { ...forged, from: c.room.key, topic: crypto.randomBytes(32) }
  toBayo.signal.send({
    ...elsewhere,
    signer: c.room.local.keyPair.publicKey,
    signature: crypto.sign(messages.signedBytes(elsewhere), c.room.local.keyPair.secretKey)
  })

  // Addressed to Ada but sent to Bayo
  const toAda = { ...forged, from: c.room.key, to: a.room.key }
  toBayo.signal.send({
    ...toAda,
    signer: c.room.local.keyPair.publicKey,
    signature: crypto.sign(messages.signedBytes(toAda), c.room.local.keyPair.secretKey)
  })

  // And one real message, so we know the others had time to arrive
  c.room.signal(hex(b.room.key), { call: 'real', kind: 'ring' })
  const got = await atB.next()
  await settle()
  t.is(got.call, 'real')
  t.is(atB.list.length, 1, 'only the genuine signal got through')
})

test('a signal stays in its channel when two channels share a connection', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const one = Room.create()
  const two = Room.create()
  const a = await device(t, testnet)
  const b = await device(t, testnet)
  const a1 = await a.open(one, 'Ada')
  const a2 = await a.open(two, 'Ada')
  const b1 = await b.open(one, 'Bayo')
  const b2 = await b.open(two, 'Bayo')
  await allMet([{ room: a1 }, { room: b1 }])
  await allMet([{ room: a2 }, { room: b2 }])

  const in1 = collect(b1)
  const in2 = collect(b2)
  t.ok(a1.signal(hex(b1.key), { call: 'k', kind: 'ring' }))
  t.is((await in1.next()).call, 'k')
  await settle()
  t.is(in2.list.length, 0, 'the other channel on the same connection hears nothing')
  t.absent(
    a1.signal(hex(b2.key), { call: 'k', kind: 'ring' }),
    "Bayo's other log is not in this channel"
  )
})

test('the worker relays call-signal between two windows, and says when the peer is away', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const ada = await worker(t, testnet)
  const bayo = await worker(t, testnet)

  ada.send({ type: 'set-profile', name: 'Ada' })
  ada.send({ type: 'create', title: 'Site crew', req: 1 })
  const { channel } = await ada.next((m) => m.type === 'created')
  const made = await ada.next((m) => m.type === 'state' && m.state.channels.length === 1)
  bayo.send({ type: 'set-profile', name: 'Bayo' })
  bayo.send({ type: 'join', invite: made.state.channels[0].invite, req: 1 })

  const met = await bayo.next(
    (m) =>
      m.type === 'state' && m.state.channels[0]?.members.some((x) => x.name === 'Ada' && x.online),
    30000
  )
  const adaId = met.state.channels[0].members.find((x) => x.name === 'Ada').id
  const bayoId = met.state.channels[0].self
  t.ok(bayoId, 'a snapshot names our own member id')
  await ada.next(
    (m) =>
      m.type === 'state' && m.state.channels[0].members.some((x) => x.id === bayoId && x.online),
    30000
  )

  const offer = JSON.stringify({ type: 'offer', sdp: 'v=0' })
  ada.send({ type: 'call-signal', channel, to: bayoId, call: 'c9', kind: 'offer', data: offer })
  const got = await bayo.next((m) => m.type === 'call-signal')
  t.alike(got, {
    type: 'call-signal',
    channel,
    from: adaId,
    call: 'c9',
    kind: 'offer',
    data: offer
  })

  const nobody = b4a.toString(crypto.randomBytes(32), 'hex')
  ada.send({ type: 'call-signal', channel, to: nobody, call: 'c9', kind: 'ring', data: '' })
  const away = await ada.next((m) => m.type === 'call-signal')
  t.alike(away, {
    type: 'call-signal',
    channel,
    from: nobody,
    call: 'c9',
    kind: 'unreachable',
    data: ''
  })
})

// Helpers

const hex = (key) => b4a.toString(key, 'hex')
const settle = () => new Promise((resolve) => setTimeout(resolve, 300))

async function peer(t, testnet, invite, name) {
  const d = await device(t, testnet)
  return { room: await d.open(invite, name) }
}

async function device(t, testnet) {
  const store = new Corestore(await t.tmp())
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  swarm.on('connection', (conn) => store.replicate(conn))
  const rooms = []
  t.teardown(
    async () => {
      for (const room of rooms) await room.close()
      await swarm.destroy()
      await store.close()
    },
    { order: 0 }
  )
  return {
    async open(invite, name) {
      const room = new Room(store.session(), swarm, { invite, name })
      rooms.push(room)
      await room.ready()
      return room
    }
  }
}

// Every room has a paired channel to every other one, each introduced by name
async function allMet(peers) {
  const want = peers.length - 1
  while (
    !peers.every(({ room }) => {
      let named = 0
      for (const c of room.channels) {
        if (c.paired && c.remote && room._memberIndex(c.remote) > 0) named++
      }
      return named >= want
    })
  ) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

function channelTo(from, to) {
  for (const c of from.channels) if (c.paired && c.remote === hex(to.key)) return c
  throw new Error('no channel')
}

function collect(room) {
  const list = []
  const waiters = []
  room.on('signal', (s) => {
    list.push(s)
    const w = waiters.shift()
    if (w) w(s)
  })
  return {
    list,
    next: () =>
      list.length > waiters.length
        ? Promise.resolve(list[waiters.length])
        : new Promise((resolve) => waiters.push(resolve))
  }
}

async function worker(t, testnet) {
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
