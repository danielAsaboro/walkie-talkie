// Measures the Room's hot paths with no network: how fast notes are ingested
// from the voice log, and how long a state snapshot (notes + members) takes,
// which the backend builds every time anything changes.
//
//   node bench/room.bench.js [notes]

const Corestore = require('corestore')
const os = require('os')
const fs = require('fs')
const path = require('path')
const b4a = require('b4a')
// WT_ROOM=bench/baseline/lib/room runs the same bench against an older Room
const Room = require(
  process.env.WT_ROOM ? require('path').resolve(process.env.WT_ROOM) : '../workers/lib/room'
)

const N = Number(process.argv[2] || 2000)

const swarm = {
  connections: [],
  on() {},
  removeListener() {},
  join() {
    return { refresh: async () => {} }
  },
  leave: async () => {},
  joinPeer() {},
  leavePeer() {}
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-bench-'))
  const store = new Corestore(dir)
  const room = new Room(store, swarm, { invite: Room.create(), name: 'Bench', title: 'Bench' })
  await room.ready()

  const waveform = Array.from({ length: 48 }, (_, i) => (i % 10) / 10)
  let ended = 0
  const done = new Promise((resolve) => {
    room.on('note', (note) => {
      if (note.ended && ++ended === N) resolve()
    })
  })

  const t0 = process.hrtime.bigint()
  for (let i = 0; i < N; i++) {
    room.startTalking('audio/aac')
    room.talk(b4a.alloc(64, 1))
    room.talk(b4a.alloc(64, 2))
    room.stopTalking(1500, waveform)
  }
  await done
  const ingest = Number(process.hrtime.bigint() - t0) / 1e6

  const RUNS = 50
  const t1 = process.hrtime.bigint()
  let size = 0
  for (let i = 0; i < RUNS; i++) {
    const snapshot = { notes: await room.notes(), members: room.listMembers() }
    size = JSON.stringify(snapshot).length
  }
  const snapshot = Number(process.hrtime.bigint() - t1) / 1e6 / RUNS

  const ids = (await room.notes()).map((n) => n.id)
  const t2 = process.hrtime.bigint()
  for (let i = 0; i < RUNS; i++) await room.markHeard(ids[i * 7])
  const heard = Number(process.hrtime.bigint() - t2) / 1e6 / RUNS

  const mem = process.memoryUsage().heapUsed / 1e6
  console.log(
    JSON.stringify({
      notes: N,
      ingestMs: Math.round(ingest),
      snapshotMs: +snapshot.toFixed(2),
      snapshotBytes: size,
      markHeardMs: +heard.toFixed(3),
      heapMB: +mem.toFixed(1)
    })
  )
  await room.close()
  await store.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

main()
