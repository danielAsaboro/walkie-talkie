// A stand-in for the P2P worker while the interface is designed. It holds the
// same kind of state the worker will, fakes peers who talk now and then, and
// can jump to any scenario (Cmd+Shift+D) so every state can be reviewed.

const PEERS = [
  { id: 'p-ada', name: 'Ada Okafor' },
  { id: 'p-bayo', name: 'Bayo Adeyemi' },
  { id: 'p-chidi', name: 'Chidi Nwosu' },
  { id: 'p-funmi', name: 'Funmi Bello' }
]

const listeners = new Set()
let timers = []
let state = blank()

function blank() {
  return {
    booting: true,
    crashed: false,
    update: null,
    profile: null,
    mic: 'unknown',
    channels: [],
    activeId: null
  }
}

function emit() {
  for (const fn of listeners) fn(state)
}

function set(patch) {
  state = { ...state, ...patch }
  emit()
}

function updateChannel(id, fn) {
  set({ channels: state.channels.map((ch) => (ch.id === id ? fn(ch) : ch)) })
}

function channel(id) {
  return state.channels.find((ch) => ch.id === id) || null
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function later(ms, fn) {
  timers.push(setTimeout(fn, ms))
}

let seed = 7
function random() {
  seed = (seed * 16807) % 2147483647
  return (seed - 1) / 2147483646
}

export function waveform(n = 48) {
  const bars = []
  let level = 0.3
  for (let i = 0; i < n; i++) {
    level += (random() - 0.5) * 0.45
    level = Math.min(1, Math.max(0.08, level))
    const fade = Math.min(1, i / 3, (n - i) / 3)
    bars.push(Math.round(level * fade * 100) / 100)
  }
  return bars
}

function invite() {
  const alphabet = 'ybndrfg8ejkmcpqxot1uwisza345h769'
  let out = ''
  for (let i = 0; i < 52; i++) out += alphabet[Math.floor(random() * 32)]
  return out
}

let noteSeq = 0
function note(from, minutesAgo, opts = {}) {
  const peer = from === 'self' ? { id: 'self', name: 'You' } : from
  const duration = opts.duration || Math.round(2000 + random() * 9000)
  return {
    id: 'n' + noteSeq++,
    from: peer.id,
    name: peer.name,
    self: from === 'self',
    time: Date.now() - minutesAgo * 60000,
    duration,
    waveform: waveform(),
    status: opts.status || 'done',
    heard: opts.heard ?? true,
    relayed: opts.relayed || false,
    deliveredTo: opts.deliveredTo ?? 0,
    url: opts.url || null
  }
}

function makeChannel(name, opts = {}) {
  const members = (opts.members || PEERS.slice(0, 3)).map((p, i) => ({
    ...p,
    online: opts.status === 'live' ? i < (opts.online ?? 2) : false
  }))
  return {
    id: 'c' + Math.floor(random() * 1e9),
    name,
    invite: invite(),
    status: opts.status || 'live',
    members,
    notes: opts.notes || [],
    creating: false
  }
}

function peersOnline(ch) {
  return ch.members.filter((m) => m.online).length
}

// Peers in a live channel say something every so often
function schedulePeerTalk() {
  later(18000 + random() * 14000, () => {
    const ch = channel(state.activeId)
    if (ch && ch.status === 'live' && !talking) peerTalks(ch.id)
    schedulePeerTalk()
  })
}

let talking = false

export function peerTalks(channelId, live = true) {
  const ch = channel(channelId)
  if (!ch) return
  const speaker = ch.members.find((m) => m.online) || ch.members[0]
  const n = note(speaker, 0, { status: live ? 'live' : 'done', heard: false })
  n.time = Date.now()
  const full = n.waveform
  n.waveform = []
  updateChannel(channelId, (c) => ({ ...c, notes: [...c.notes, n] }))
  if (!live) return

  const steps = full.length
  const every = n.duration / steps
  for (let i = 1; i <= steps; i++) {
    later(i * every, () => {
      updateChannel(channelId, (c) => ({
        ...c,
        notes: c.notes.map((x) =>
          x.id === n.id
            ? {
                ...x,
                waveform: full.slice(0, i),
                status: i === steps ? 'done' : 'live',
                heard: i === steps ? state.activeId === channelId : false
              }
            : x
        )
      }))
    })
  }
}

export const backend = {
  subscribe(fn) {
    listeners.add(fn)
    fn(state)
    return () => listeners.delete(fn)
  },

  async start() {
    await wait(900)
    scenario(new URLSearchParams(globalThis.location?.search || '').get('scenario') || 'first-run')
  },

  async finishOnboarding(name) {
    set({ profile: { name } })
  },

  setMic(mic) {
    set({ mic })
  },

  rename(name) {
    set({ profile: { ...state.profile, name } })
  },

  open(id) {
    set({ activeId: id })
    updateChannel(id, (c) => ({
      ...c,
      notes: c.notes.map((n) => (n.status === 'done' ? n : n))
    }))
  },

  async createChannel(name) {
    await wait(700)
    const ch = makeChannel(name, { status: 'searching', members: [], notes: [] })
    set({ channels: [...state.channels, ch], activeId: ch.id })
    return ch
  },

  async joinChannel(code) {
    await wait(600)
    if (code.length !== 52 || /[^ybndrfg8ejkmcpqxot1uwisza345h769]/.test(code)) {
      throw new Error('This invite is not valid. Check that you copied all 52 characters.')
    }
    const ch = makeChannel('Night shift', { status: 'searching', notes: [] })
    ch.invite = code
    set({ channels: [...state.channels, ch], activeId: ch.id })
    later(2600, () => {
      updateChannel(ch.id, (c) => ({
        ...c,
        status: 'live',
        members: c.members.map((m, i) => ({ ...m, online: i < 2 })),
        notes: [
          note(PEERS[0], 52, { heard: false, relayed: true }),
          note(PEERS[1], 31, { heard: false }),
          note(PEERS[0], 4, { heard: false })
        ]
      }))
    })
    return ch
  },

  leaveChannel(id) {
    const channels = state.channels.filter((c) => c.id !== id)
    set({ channels, activeId: channels[0]?.id || null })
  },

  sendNote(channelId, { duration, waveform, url }) {
    const ch = channel(channelId)
    const online = peersOnline(ch)
    const n = note('self', 0, {
      duration,
      status: 'sending',
      url
    })
    n.waveform = waveform
    updateChannel(channelId, (c) => ({ ...c, notes: [...c.notes, n] }))
    later(500, () => {
      updateChannel(channelId, (c) => ({
        ...c,
        notes: c.notes.map((x) =>
          x.id === n.id ? { ...x, status: online ? 'done' : 'queued', deliveredTo: online } : x
        )
      }))
    })
  },

  markHeard(channelId, noteId) {
    updateChannel(channelId, (c) => ({
      ...c,
      notes: c.notes.map((n) => (n.id === noteId ? { ...n, heard: true } : n))
    }))
  },

  restart() {
    scenario('channel-live')
  },

  applyUpdate() {
    set({ update: null })
  },

  scenario
}

export const SCENARIOS = [
  ['loading', 'Starting'],
  ['first-run', 'First run'],
  ['no-channels', 'No channels'],
  ['channel-live', 'Channel, live'],
  ['channel-empty', 'Channel, no messages'],
  ['channel-searching', 'Channel, looking for peers'],
  ['channel-offline', 'Channel, offline with queue'],
  ['peer-talking', 'Someone is talking'],
  ['recording', 'Recording'],
  ['mic-denied', 'Microphone denied'],
  ['update-ready', 'Update ready'],
  ['crashed', 'Backend stopped']
]

let scene = 0

export function scenario(name) {
  for (const t of timers) clearTimeout(t)
  timers = []
  talking = false
  const profile = { name: 'Daniel' }

  const site = () =>
    makeChannel('Site crew', {
      status: 'live',
      online: 2,
      notes: [
        note(PEERS[0], 190, { relayed: true }),
        note('self', 182, { deliveredTo: 3 }),
        note(PEERS[1], 64),
        note(PEERS[2], 47, { heard: false, relayed: true }),
        note(PEERS[0], 12, { heard: false }),
        note('self', 9, { deliveredTo: 2 })
      ]
    })
  const family = () =>
    makeChannel('Family', {
      status: 'offline',
      members: [PEERS[3]],
      notes: [note(PEERS[3], 600), note('self', 30, { status: 'queued' })]
    })

  scene++
  switch (name) {
    case 'loading':
      state = blank()
      break
    case 'first-run':
      state = { ...blank(), booting: false }
      break
    case 'no-channels':
      state = { ...blank(), booting: false, profile, mic: 'granted' }
      break
    case 'channel-empty': {
      const ch = makeChannel('Warehouse', { status: 'live', online: 1, notes: [] })
      state = {
        ...blank(),
        booting: false,
        profile,
        mic: 'granted',
        channels: [ch],
        activeId: ch.id
      }
      break
    }
    case 'channel-searching': {
      const ch = makeChannel('Night shift', { status: 'searching', notes: [] })
      state = {
        ...blank(),
        booting: false,
        profile,
        mic: 'granted',
        channels: [site(), ch],
        activeId: ch.id
      }
      break
    }
    case 'channel-offline': {
      const ch = family()
      ch.notes.push(note('self', 2, { status: 'queued' }))
      state = {
        ...blank(),
        booting: false,
        profile,
        mic: 'granted',
        channels: [site(), ch],
        activeId: ch.id
      }
      break
    }
    case 'mic-denied': {
      const ch = site()
      state = {
        ...blank(),
        booting: false,
        profile,
        mic: 'denied',
        channels: [ch, family()],
        activeId: ch.id
      }
      break
    }
    case 'update-ready': {
      const ch = site()
      state = {
        ...blank(),
        booting: false,
        profile,
        mic: 'granted',
        update: 'ready',
        channels: [ch, family()],
        activeId: ch.id
      }
      break
    }
    case 'recording': {
      const ch = site()
      state = {
        ...blank(),
        booting: false,
        profile,
        mic: 'granted',
        demo: 'recording',
        channels: [ch, family()],
        activeId: ch.id
      }
      break
    }
    case 'crashed':
      state = { ...blank(), booting: false, crashed: true }
      break
    case 'peer-talking':
    case 'channel-live':
    default: {
      const ch = site()
      state = {
        ...blank(),
        booting: false,
        profile,
        mic: 'granted',
        channels: [ch, family()],
        activeId: ch.id
      }
      if (name === 'peer-talking') later(400, () => peerTalks(ch.id))
      schedulePeerTalk()
    }
  }
  state = { ...state, scene }
  emit()
}
