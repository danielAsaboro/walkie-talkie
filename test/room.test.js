const test = require('brittle')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const b4a = require('b4a')
const Room = require('../workers/lib/room')

test('members hear each other live', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()

  const a = await peer(t, testnet, invite, 'Ada')
  const b = await peer(t, testnet, invite, 'Bayo')
  await connected(a.room, b.room)

  const live = once(b.room, 'live-start')
  const ended = waitForNote(b.room, (note) => note.ended && note.name === 'Ada')

  await talk(a.room, ['one', 'two', 'three'], { pace: 250 })

  const start = await live
  t.is(start.name, 'Ada')
  const note = await ended
  t.is(note.parts, 3)
  t.ok(note.heard, 'a note played live counts as heard')
})

test('a note recorded in one go plays as soon as it lands', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()

  const a = await peer(t, testnet, invite, 'Ada')
  const b = await peer(t, testnet, invite, 'Bayo')
  await connected(a.room, b.room)

  const arrived = once(b.room, 'arrived')
  await talk(a.room, ['whole', 'note'])

  const note = await arrived
  t.is(note.name, 'Ada')
  t.is(note.parts, 2)
})

test('a note reaches a member who joined after its author left', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()

  const a = await peer(t, testnet, invite, 'Ada')
  const b = await peer(t, testnet, invite, 'Bayo')
  await connected(a.room, b.room)

  const relayed = waitForNote(b.room, (note) => note.ended && note.name === 'Ada')
  await talk(a.room, ['while', 'you', 'were', 'out'])
  const original = await relayed

  // Ada goes offline. Only Bayo has her note now.
  await a.close()

  const c = await peer(t, testnet, invite, 'Chidi')
  const missed = await waitForNote(c.room, (note) => note.id === original.id && note.ended)

  t.is(missed.name, 'Ada')
  t.absent(missed.heard, 'a note that arrived late is unheard')
  t.ok(missed.relayed, 'Bayo passed it on')

  const { data } = await c.room.audio(missed.id)
  t.is(b4a.toString(data), 'whileyouwereout')
})

test('a joiner learns the channel name, who is in reach, and delivery', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()

  const a = await peer(t, testnet, invite, 'Ada', 'Site crew')
  const b = await peer(t, testnet, invite, 'Bayo')
  await connected(a.room, b.room)

  const title = b.room.title || (await once(b.room, 'title'))
  t.is(title, 'Site crew')

  await waitFor(b.room, 'member', (m) => m.name === 'Ada')
  t.alike(
    b.room.listMembers().map((m) => [m.name, m.online]),
    [['Ada', true]]
  )

  const waveform = [0.1, 0.5, 1]
  a.room.startTalking('text/plain')
  a.room.talk(b4a.from('hello'))
  await a.room.stopTalking(800, waveform)

  const heard = await waitForNote(b.room, (n) => n.ended && !n.self)
  t.alike(
    [...b4a.from(heard.wave, 'hex').subarray(0, 3)].map((v) => Math.round((v / 255) * 10) / 10),
    [0.1, 0.5, 1]
  )
  t.absent(heard.relayed, 'came straight from its author')

  const delivered = await waitForNote(a.room, (n) => n.self && n.ended && n.deliveredTo === 1)
  t.is(delivered.status, 'done')
})

test('members remember each other and dial directly over HyperDHT', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()

  const a = await peer(t, testnet, invite, 'Ada')
  const b = await peer(t, testnet, invite, 'Bayo')
  await connected(a.room, b.room)
  while (!a.room.members.some((m) => m.peer)) {
    await new Promise((r) => setTimeout(r, 50))
  }

  const bayoDevice = b4a.toString(b.room.swarm.keyPair.publicKey, 'hex')
  t.ok(a.room.dialled.has(bayoDevice), "Ada dials Bayo's device key with joinPeer")
  const stored = await a.room.membersDb.get(b4a.toString(b.room.key, 'hex'))
  t.is(stored.value.peer, bayoDevice, 'and keeps it in the members sub-index')
})

test('a blind courier carries notes it cannot read', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()

  const a = await peer(t, testnet, invite, 'Ada')
  const courier = await peer(t, testnet, Room.carryInvite(invite), 'Courier')
  await connected(a.room, courier.room)
  t.ok(courier.room.courier, 'joined as a courier')

  await talk(a.room, ['over', 'the', 'river'])
  const ada = b4a.toString(a.room.key, 'hex')
  // Wait until the courier holds all of Ada's log
  while (
    !courier.room.members.some(
      (m) => m.key === ada && m.core.contiguousLength === a.room.local.length
    )
  ) {
    await new Promise((r) => setTimeout(r, 50))
  }
  t.is(courier.room.notes().length, 0, 'the courier has no notes it can list')
  const carried = courier.room.members.find((m) => m.key === ada)
  const raw = await carried.core.get(2)
  t.absent(b4a.includes(raw, 'the'), 'and only ciphertext')

  // Ada leaves. Chidi has never met her, and only the courier is around.
  await a.close()
  const c = await peer(t, testnet, invite, 'Chidi')
  const note = await waitForNote(c.room, (n) => n.ended && n.from === ada)
  t.ok(note.relayed, "Chidi gets Ada's note through the courier")
  const { data } = await c.room.audio(note.id)
  t.is(b4a.toString(data), 'overtheriver')
})

test('while alone, a room looks the topic up without re-announcing', async (t) => {
  const store = new Corestore(await t.tmp())
  const found = b4a.alloc(32, 7)
  const calls = { refresh: [], lookups: 0, joined: [], left: [] }
  const swarm = {
    connections: [],
    keyPair: { publicKey: b4a.alloc(32, 1) },
    dht: {
      async *lookup() {
        calls.lookups++
        yield { peers: [{ publicKey: found }] }
      }
    },
    on() {},
    removeListener() {},
    join: () => ({ refresh: async (opts) => calls.refresh.push(opts), destroy: async () => {} }),
    leave: async () => {},
    joinPeer: (key) => calls.joined.push(b4a.toString(key, 'hex')),
    leavePeer: (key) => calls.left.push(b4a.toString(key, 'hex'))
  }

  const room = new Room(store, swarm, { invite: Room.create(), name: 'Ada', lookupEvery: 20 })
  await room.ready()
  while (calls.lookups < 3) await new Promise((r) => setTimeout(r, 20))
  await room.close()
  await store.close()

  t.is(calls.refresh.length, 0, 'the discovery is never refreshed, so never re-announced')
  t.alike(calls.joined, [b4a.toString(found, 'hex')], 'a peer the lookup finds is dialled once')
  t.alike(calls.left, [b4a.toString(found, 'hex')], 'and let go, since it never became a member')
})

test('closing a channel leaves a courier of the same channel on this device looking', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const store = new Corestore(await t.tmp())
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  t.teardown(async () => {
    await swarm.destroy()
    await store.close()
  })
  const invite = Room.create()
  const member = new Room(store.session(), swarm, { invite, name: 'Ada' })
  const courier = new Room(store.session(), swarm, { invite: Room.carryInvite(invite) })
  await member.ready()
  await courier.ready()
  t.alike(member.topic, courier.topic, 'one topic for both')

  await member.close()
  const discovery = swarm.status(courier.topic)
  t.ok(discovery && !discovery.destroyed, 'the courier still has its discovery')
  await courier.close()
  t.absent(swarm.status(courier.topic), 'and the last one out leaves the topic')
})

test('notes, heard flags and waveforms survive a restart', async (t) => {
  const store = new Corestore(await t.tmp())
  const swarm = {
    connections: [],
    on() {},
    removeListener() {},
    join: () => ({ refresh: async () => {}, destroy: async () => {} }),
    leave: async () => {},
    joinPeer() {},
    leavePeer() {}
  }
  const invite = Room.create()

  const first = new Room(store, swarm, { invite, name: 'Ada' })
  await first.ready()
  first.startTalking('audio/aac')
  first.talk(b4a.from('one'))
  await first.stopTalking(900, [0.5, 1])
  while (!first.notes()[0]?.ended) await new Promise((r) => setTimeout(r, 20))
  const before = first.notes()
  await first.close()

  const second = new Room(store, swarm, { invite, name: 'Ada' })
  await second.ready()
  t.alike(
    second.notes().map(({ id, ended, duration, wave }) => ({ id, ended, duration, wave })),
    before.map(({ id, ended, duration, wave }) => ({ id, ended, duration, wave }))
  )
  await second.close()
  await store.close()
})

test('a second channel pairs over a connection two devices already share', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const devices = []
  for (let i = 0; i < 2; i++) {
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
    devices.push({
      async open(invite, name) {
        const room = new Room(store.session(), swarm, { invite, name })
        rooms.push(room)
        await room.ready()
        return room
      }
    })
  }
  const [a, b] = devices
  const first = Room.create()
  const second = Room.create()
  await connected(await a.open(first, 'Ada'), await b.open(first, 'Bayo'))

  // Ada opens the second channel while Bayo hasn't yet, then Bayo does
  const a2 = await a.open(second, 'Ada')
  await new Promise((resolve) => setTimeout(resolve, 300))
  const b2 = await b.open(second, 'Bayo')
  await connected(a2, b2)
  t.is(a2.peers, 1)
  t.is(b2.peers, 1)
})

test('outsiders cannot read the voice log', async (t) => {
  const testnet = await createTestnet(3, t.teardown)
  const invite = Room.create()

  const a = await peer(t, testnet, invite, 'Ada')
  await talk(a.room, ['secret'])

  const raw = await a.room.local.get(1, { decrypt: false, raw: true })
  t.absent(b4a.includes(raw, 'secret'), 'blocks are encrypted with the room key')
})

async function peer(t, testnet, invite, name, title) {
  const store = new Corestore(await t.tmp())
  const swarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
  swarm.on('connection', (conn) => store.replicate(conn))
  const room = new Room(store, swarm, { invite, name, title })
  await room.ready()

  let closed = false
  async function close() {
    if (closed) return
    closed = true
    await room.close()
    await swarm.destroy()
    await store.close()
  }
  t.teardown(close, { order: 0 })
  return { room, close }
}

// `pace` spaces the chunks out the way a real recorder does, every 250ms
async function talk(room, parts, { pace = 0 } = {}) {
  room.startTalking('text/plain')
  for (const part of parts) {
    room.talk(b4a.from(part))
    if (pace) await new Promise((resolve) => setTimeout(resolve, pace))
  }
  await room.stopTalking(parts.length * 250)
}

function connected(...rooms) {
  return Promise.all(
    rooms.map((room) => (room.peers > 0 ? null : waitFor(room, 'peers', (n) => n > 0)))
  )
}

function once(emitter, name) {
  return new Promise((resolve) => emitter.once(name, resolve))
}

function waitFor(emitter, name, fn) {
  return new Promise((resolve) => {
    emitter.on(name, function onevent(value) {
      if (!fn(value)) return
      emitter.removeListener(name, onevent)
      resolve(value)
    })
  })
}

async function waitForNote(room, fn) {
  const waiting = waitFor(room, 'note', fn)
  for (const note of await room.notes()) if (fn(note)) return note
  return waiting
}
