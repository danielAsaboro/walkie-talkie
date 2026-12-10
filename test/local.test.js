const test = require('brittle')
const Corestore = require('corestore')
const b4a = require('b4a')
const Room = require('../workers/lib/room')
const LocalNet = require('../workers/lib/local')

// An internet swarm that never finds anyone: the network has no internet
const offline = () => ({
  connections: new Set(),
  on() {},
  removeListener() {},
  join: () => ({ refresh: async () => {}, destroy: async () => {} }),
  leave: async () => {},
  joinPeer() {},
  leavePeer() {}
})

test('with no internet, a hosted local network carries the channel', async (t) => {
  const beaconPort = 40000 + Math.floor(Math.random() * 20000)
  const opts = { dhtPort: 0, beaconPort, beaconHost: '127.0.0.1' }
  const invite = Room.create()

  const host = new LocalNet(opts)
  const guest = new LocalNet(opts)
  t.teardown(async () => {
    await guest.close()
    await host.close()
  })

  const ada = await device(t, invite, 'Ada', host)
  const bayo = await device(t, invite, 'Bayo', guest)

  guest.listen() // Bayo's device waits for a beacon
  await host.host() // Ada's device hosts the local DHT and beacons it
  t.is(host.role, 'host')
  await new Promise((resolve) => guest.once('swarm', resolve))
  t.is(guest.role, 'member', "Bayo's device heard the beacon")

  ada.startTalking('text/plain')
  ada.talk(b4a.from('no internet here'))
  await ada.stopTalking(1000)

  const note = await new Promise((resolve) => {
    const check = () => {
      const n = bayo.notes().find((x) => x.ended && !x.self)
      if (n) resolve(n)
    }
    bayo.on('note', check)
    check()
  })
  t.is(note.name, 'Ada')
  const { data } = await bayo.audio(note.id)
  t.is(b4a.toString(data), 'no internet here')
})

async function device(t, invite, name, local) {
  const store = new Corestore(await t.tmp())
  const room = new Room(store, offline(), { invite, name })
  await room.ready()
  local.on('swarm', (swarm) => {
    swarm.on('connection', (conn) => store.replicate(conn))
    room.addSwarm(swarm)
  })
  t.teardown(
    async () => {
      await room.close()
      await store.close()
    },
    { order: 0 }
  )
  return room
}
