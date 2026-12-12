// The live call state machine (renderer/call.js) in the shared store, in Node.
// Two app instances, Ada and Bayo, talk through a fake signalling wire (what
// the worker's call-signal does) with a fake RTCPeerConnection whose
// connection state the test drives.

const test = require('brittle')

const load = () => import('../renderer/store.js')

// Ada's member id sorts above Bayo's, so her call wins a glare
const ADA = 'ffff'
const BAYO = '0000'
const FAST = {
  ringMs: 200,
  connectMs: 400,
  graceMs: 30,
  reconnectMs: 250,
  statsMs: 40,
  endedMs: 60
}

test('a call is accepted, negotiates over the wire and connects on both sides', async (t) => {
  const { ada, bayo, wire } = await pair(t)

  await ada.actions.call('a', BAYO)
  t.is(ada.call().phase, 'ringing')
  t.is(ada.call().direction, 'outgoing')
  await flush()
  t.is(bayo.call().phase, 'incoming', 'Bayo hears it ring')
  t.is(bayo.call().name, 'Ada')
  t.is(bayo.rtc.mics.length, 0, "Bayo's microphone stays off until he answers")

  await bayo.actions.acceptCall()
  await flush()
  t.is(bayo.call().phase, 'connecting')
  t.is(ada.call().phase, 'connecting')
  t.alike(
    wire.kinds(),
    ['ring', 'accept', 'offer', 'candidate', 'answer', 'candidate'],
    'ring, accept, then offer and answer with trickled candidates'
  )
  const [aPc, bPc] = [ada.rtc.pcs[0], bayo.rtc.pcs[0]]
  t.is(aPc.remoteDescription.type, 'answer')
  t.is(bPc.remoteDescription.type, 'offer')
  t.alike(bPc.added, [{ candidate: 'host-offer' }], "Ada's candidate reached Bayo")
  t.alike(aPc.added, [{ candidate: 'host-answer' }], "and Bayo's reached Ada")
  t.alike(aPc.config.iceServers, [{ urls: 'stun:test' }], 'ICE servers come from the rtc settings')

  aPc.setState('connected')
  bPc.setState('connected')
  t.is(ada.call().phase, 'connected')
  t.is(bayo.call().phase, 'connected')
  t.ok(ada.call().connectedAt, 'the clock starts')

  bPc.remoteTrack()
  t.is(bayo.rtc.players.length, 1, "Ada's voice plays at Bayo's")

  // Stats every statsMs, into their own key
  // Each step waits for a poll that read its report, not for wall-clock time
  aPc.stats = statsReport({ rtt: 0.042, bytesIn: 1000, bytesOut: 2000, received: 100 })
  await polled(aPc)
  aPc.stats = statsReport({ rtt: 0.05, bytesIn: 6000, bytesOut: 7000, received: 190, lost: 10 })
  await polled(aPc)
  const stats = ada.ui.getState().callStats
  t.is(stats.rtt, 50)
  t.ok(stats.kbpsIn > 0, 'inbound bitrate from the byte delta')
  t.is(stats.loss, 10, '10 lost of 100 in the interval')
  t.is(stats.level, 0.5, 'RMS of what was sent over the interval')

  await ada.actions.hangUp()
  await flush()
  t.is(ada.call().reason, 'hung-up')
  t.is(bayo.call().reason, 'remote-hangup', 'Bayo learns Ada hung up')
  t.ok(aPc.closed && bPc.closed, 'both peer connections closed')
  t.ok(ada.rtc.mics[0].track.stopped && bayo.rtc.mics[0].track.stopped, 'both microphones off')
  t.ok(bayo.rtc.players[0].stopped)
  t.is(ada.ui.getState().callStats, null)
  await sleep(FAST.endedMs + 20)
  t.is(ada.call(), null, '"Call ended" clears by itself')
  t.is(bayo.call(), null)
})

test('the callee can hang up too', async (t) => {
  const { ada, bayo } = await pair(t)
  await connect(ada, bayo)
  await bayo.actions.hangUp()
  await flush()
  t.is(bayo.call().reason, 'hung-up')
  t.is(ada.call().reason, 'remote-hangup')
})

test('a declined call ends on both sides and frees the caller microphone', async (t) => {
  const { ada, bayo, wire } = await pair(t)
  await ada.actions.call('a', BAYO)
  await flush()
  bayo.actions.declineCall()
  await flush()
  t.is(bayo.call().reason, 'declined')
  t.is(ada.call().reason, 'declined')
  t.ok(ada.rtc.mics[0].track.stopped)
  t.is(bayo.rtc.mics.length, 0, 'Bayo never opened his')
  t.alike(wire.kinds(), ['ring', 'decline'])
})

test('nobody answers: both sides time out', async (t) => {
  const { ada, bayo } = await pair(t)
  await ada.actions.call('a', BAYO)
  await flush()
  const [a, b] = await Promise.all([ended(ada), ended(bayo)])
  t.is(a.reason, 'no-answer')
  t.is(b.reason, 'missed')
})

test('a member who is away cannot be called, and one who drops while ringing is unreachable', async (t) => {
  const { ada, wire } = await pair(t)
  ada.push({ online: false })
  await ada.actions.call('a', BAYO)
  t.is(ada.call(), null)
  t.is(ada.ui.getState().toast.text, 'Bayo is not in reach')

  ada.push({ online: true })
  wire.down = true // the worker answers 'unreachable' when it has no route
  await ada.actions.call('a', BAYO)
  await flush()
  t.is(ada.call().reason, 'unreachable')
})

test('glare: both call at once, the higher member id wins, one call connects', async (t) => {
  const { ada, bayo, wire } = await pair(t)
  // Both press Call before either ring arrives
  await Promise.all([ada.actions.call('a', BAYO), bayo.actions.call('a', ADA)])
  t.is(ada.call().phase, 'ringing')
  t.is(bayo.call().phase, 'ringing')
  const adaCall = ada.call().id
  await flush()

  t.is(ada.call().id, adaCall, "Ada's call goes ahead")
  t.is(bayo.call().id, adaCall, 'Bayo takes it')
  t.is(bayo.call().direction, 'incoming')
  t.is(ada.call().phase, 'connecting')
  t.is(bayo.call().phase, 'connecting', 'accepted without a second press')
  t.is(bayo.rtc.mics.length, 1, 'Bayo keeps the microphone he already opened')
  t.is(wire.sent.filter((m) => m.kind === 'busy').length, 0, 'nobody is told the other is busy')

  ada.rtc.pcs[0].setState('connected')
  bayo.rtc.pcs[0].setState('connected')
  t.is(ada.call().phase, 'connected')
  t.is(bayo.call().phase, 'connected')
  t.is(ada.rtc.pcs.length + bayo.rtc.pcs.length, 2, 'one peer connection each')
})

test('a third member calling during a call gets busy', async (t) => {
  const { ada, bayo, wire } = await pair(t)
  await connect(ada, bayo)
  wire.inject(bayo, { channel: 'a', from: 'cccc', call: 'other', kind: 'ring', data: '' })
  await flush()
  t.is(bayo.call().peer, ADA, 'the call goes on')
  t.alike(wire.sent.at(-1), { channel: 'a', to: 'cccc', call: 'other', kind: 'busy', data: '' })
})

test('ICE restart: the caller restarts with a fresh offer and the call recovers', async (t) => {
  const { ada, bayo, wire } = await pair(t)
  await connect(ada, bayo)
  const [aPc, bPc] = [ada.rtc.pcs[0], bayo.rtc.pcs[0]]
  const before = wire.sent.length

  aPc.setState('disconnected')
  t.is(ada.call().phase, 'reconnecting')
  t.is(aPc.restarts, 0, 'waits a grace period first')
  await until(() => aPc.restarts > 0)
  await flush()
  t.is(aPc.restarts, 1, 'restartIce')
  const offers = wire.sent.slice(before).filter((m) => m.kind === 'offer')
  t.is(offers.length, 1)
  t.ok(JSON.parse(offers[0].data).sdp.includes('ice-restart'), 'an ICE restart offer')
  t.is(bPc.remoteDescription.sdp, 'offer ice-restart', 'Bayo answered it')

  aPc.setState('connected')
  t.is(ada.call().phase, 'connected')
  await sleep(FAST.reconnectMs + 30)
  t.is(ada.call().phase, 'connected', 'the give-up timer was cancelled')
})

test('ICE restart: the callee asks, the caller offers', async (t) => {
  const { ada, bayo, wire } = await pair(t)
  await connect(ada, bayo)
  const bPc = bayo.rtc.pcs[0]
  bPc.setState('failed')
  t.is(bayo.call().phase, 'reconnecting')
  await sleep(10)
  await flush()
  t.ok(wire.kinds().includes('restart'), 'Bayo asks for a restart')
  t.is(ada.rtc.pcs[0].restarts, 1, 'Ada restarts ICE')
  t.is(bPc.remoteDescription.sdp, 'offer ice-restart')
  bPc.setState('connected')
  t.is(bayo.call().phase, 'connected')
})

test('a call that cannot reconnect ends after the timeout', async (t) => {
  const { ada, bayo } = await pair(t)
  await connect(ada, bayo)
  ada.rtc.pcs[0].setState('failed')
  bayo.rtc.pcs[0].setState('failed')
  const [a, b] = await Promise.all([ended(ada), ended(bayo)])
  t.is(a.reason, 'lost')
  t.is(b.phase, 'ended')
})

test('mute stops sending the microphone, and survives a device change', async (t) => {
  const { ada, bayo } = await pair(t)
  await connect(ada, bayo)
  const first = ada.rtc.mics[0].track

  ada.actions.toggleMute()
  t.is(ada.call().muted, true)
  t.is(first.enabled, false, 'the track is disabled, so silence goes out')

  t.alike(ada.ui.getState().callDevices.inputs, [
    { id: 'default', label: 'Built-in' },
    { id: 'usb', label: 'USB mic' }
  ])
  await ada.actions.pickInput('usb')
  const second = ada.rtc.mics[1].track
  t.is(ada.rtc.pcs[0].senders[0].track, second, 'replaceTrack swapped the sender, no renegotiation')
  t.is(ada.rtc.pcs.length, 1)
  t.is(first.stopped, true, 'the old microphone is released')
  t.is(second.deviceId, 'usb')
  t.is(second.enabled, false, 'still muted on the new microphone')
  t.is(ada.call().input, 'usb')

  ada.actions.toggleMute()
  t.is(second.enabled, true)
  t.is(ada.call().muted, false)

  ada.rtc.pcs[0].remoteTrack()
  await ada.actions.pickOutput('headphones')
  t.is(ada.rtc.players[0].sink, 'headphones', 'setSinkId on the remote audio')
  t.is(ada.call().output, 'headphones')
})

test('a live call has the microphone: no talk key, no playback', async (t) => {
  const { ada, bayo } = await pair(t)
  ada.actions.play('a', [{ id: 'n1', status: 'done', duration: 1000 }])
  t.ok(ada.ui.getState().playing, 'a note is playing')
  await connect(ada, bayo)
  t.is(ada.ui.getState().playing, null, 'calling stopped it')
  t.ok(ada.backend.held, 'live notes are held while the call is up')

  await ada.actions.startTalking('a')
  t.is(ada.ui.getState().recording.phase, 'idle')
  t.is(ada.audio.recorder.starts, 0, 'the talk key does nothing')
  t.is(ada.ui.getState().toast.text, "You're on a call")
  ada.actions.play('a', [{ id: 'n2', status: 'done', duration: 1000 }])
  t.is(ada.ui.getState().playing, null, 'and notes wait')

  await ada.actions.hangUp()
  t.absent(ada.backend.held)
  await ada.actions.startTalking('a')
  t.is(ada.ui.getState().recording.phase, 'recording', 'the talk key works again')
})

test('signals from another call, member or channel are ignored', async (t) => {
  const { ada, bayo, wire } = await pair(t)
  await connect(ada, bayo)
  const id = bayo.call().id
  wire.inject(bayo, { channel: 'a', from: ADA, call: 'stale', kind: 'hangup', data: '' })
  wire.inject(bayo, { channel: 'a', from: 'cccc', call: id, kind: 'hangup', data: '' })
  wire.inject(bayo, { channel: 'b', from: ADA, call: id, kind: 'hangup', data: '' })
  await flush()
  t.is(bayo.call().phase, 'connected')
})

test('the call reducer only follows events for the current call', async (t) => {
  const { reduceCall } = await load()
  let call = reduceCall(null, {
    type: 'callRequested',
    id: 'x',
    channelId: 'a',
    peer: 'p',
    name: 'P',
    direction: 'incoming'
  })
  t.is(call.phase, 'incoming')
  t.is(
    reduceCall(call, { type: 'callEnded', id: 'y', reason: 'busy' }),
    call,
    'another call id changes nothing'
  )
  call = reduceCall(call, { type: 'callAccepted', id: 'x' })
  call = reduceCall(call, { type: 'callConnected', id: 'x', at: 5 })
  call = reduceCall(call, { type: 'callReconnecting', id: 'x' })
  call = reduceCall(call, { type: 'callConnected', id: 'x', at: 9 })
  t.is(call.connectedAt, 5, 'the call clock survives a reconnect')
  call = reduceCall(call, { type: 'deviceChanged', id: 'x', kind: 'input', deviceId: 'usb' })
  t.is(call.input, 'usb')
  t.is(reduceCall(call, { type: 'callCleared', id: 'x' }), null)
})

test('without rtc (the iPad) there are no calls and nothing breaks', async (t) => {
  const { createApp } = await load()
  const backend = fakeBackend(ADA)
  const app = createApp({ backend, playNote: fakeAudio().playNote, recorder: fakeAudio().recorder })
  const off = app.actions.connect()
  t.is(app.canCall, false)
  await app.actions.call('a', BAYO)
  t.is(app.ui.getState().call, null)
  off()
})

// Two apps on one fake wire

async function pair(t) {
  const { createApp } = await load()
  const wire = fakeWire()
  const make = (self, other, name) => {
    const backend = fakeBackend(self, wire)
    const audio = fakeAudio()
    const rtc = fakeRtc()
    const app = createApp({ backend, ...audio, rtc, timing: FAST })
    app.actions.connect()
    const push = ({ online = true } = {}) =>
      backend.push({
        booting: false,
        mic: 'granted',
        profile: { name },
        activeId: 'a',
        channels: [
          {
            id: 'a',
            name: 'a',
            self,
            status: 'live',
            members: [{ id: other, name: other === ADA ? 'Ada' : 'Bayo', online }],
            notes: []
          }
        ]
      })
    push()
    return { ...app, backend, audio, rtc, push, self, call: () => app.ui.getState().call }
  }
  const ada = make(ADA, BAYO, 'Ada')
  const bayo = make(BAYO, ADA, 'Bayo')
  wire.apps = { [ADA]: ada, [BAYO]: bayo }
  // Calls left running must not outlive the test
  t.teardown(() => {
    ada.actions.hangUp()
    bayo.actions.hangUp()
  })
  return { ada, bayo, wire }
}

async function connect(ada, bayo) {
  await ada.actions.call('a', BAYO)
  await flush()
  await bayo.actions.acceptCall()
  await flush()
  ada.rtc.pcs[0].setState('connected')
  bayo.rtc.pcs[0].setState('connected')
}

function fakeWire() {
  const wire = {
    apps: {},
    sent: [],
    down: false,
    kinds: () => wire.sent.map((m) => m.kind),
    deliver(fromSelf, channel, to, message) {
      wire.sent.push({ channel, to, ...message })
      setImmediate(() => {
        if (wire.down) {
          wire.apps[fromSelf].backend.signal({
            channel,
            from: to,
            ...message,
            kind: 'unreachable',
            data: ''
          })
          return
        }
        const target = wire.apps[to]
        if (target) target.backend.signal({ channel, from: fromSelf, ...message })
      })
    },
    inject(app, message) {
      setImmediate(() => app.backend.signal(message))
    }
  }
  return wire
}

function fakeBackend(self, wire = null) {
  let listener = null
  const signalers = new Set()
  const backend = {
    held: false,
    subscribe(fn) {
      listener = fn
      fn({ booting: true, channels: [] })
      return () => (listener = null)
    },
    start() {},
    push(snapshot) {
      if (listener) listener(snapshot)
    },
    setMic() {},
    markHeard() {},
    signal(message) {
      for (const fn of signalers) fn(message)
    },
    call: {
      send: (channel, to, message) => wire && wire.deliver(self, channel, to, message),
      subscribe(fn) {
        signalers.add(fn)
        return () => signalers.delete(fn)
      },
      hold(on) {
        backend.held = on
      }
    }
  }
  return backend
}

function fakeRtc() {
  const rtc = {
    pcs: [],
    mics: [],
    players: [],
    canPickOutput: true,
    iceServers: () => [{ urls: 'stun:test' }],
    PeerConnection: class extends FakePeerConnection {
      constructor(config) {
        super(config)
        rtc.pcs.push(this)
      }
    },
    async getMic(deviceId) {
      const track = {
        kind: 'audio',
        enabled: true,
        stopped: false,
        deviceId: deviceId || 'default',
        stop() {
          track.stopped = true
        }
      }
      const stream = { track, getTracks: () => [track], getAudioTracks: () => [track] }
      rtc.mics.push(stream)
      return stream
    },
    async devices() {
      return {
        inputs: [
          { id: 'default', label: 'Built-in' },
          { id: 'usb', label: 'USB mic' }
        ],
        outputs: [{ id: 'headphones', label: 'Headphones' }]
      }
    },
    play(stream) {
      const player = {
        stream,
        sink: null,
        stopped: false,
        async setSink(id) {
          player.sink = id
        },
        stop() {
          player.stopped = true
        }
      }
      rtc.players.push(player)
      return player
    }
  }
  return rtc
}

class FakePeerConnection {
  constructor(config) {
    this.config = config
    this.signalingState = 'stable'
    this.connectionState = 'new'
    this.localDescription = null
    this.remoteDescription = null
    this.senders = []
    this.added = []
    this.restarts = 0
    this.closed = false
    this.stats = new Map()
    this.onicecandidate = null
    this.ontrack = null
    this.onconnectionstatechange = null
  }

  addTrack(track) {
    const sender = {
      track,
      async replaceTrack(next) {
        sender.track = next
      }
    }
    this.senders.push(sender)
    return sender
  }

  async createOffer(opts) {
    return { type: 'offer', sdp: opts && opts.iceRestart ? 'offer ice-restart' : 'offer' }
  }

  async createAnswer() {
    return { type: 'answer', sdp: 'answer' }
  }

  async setLocalDescription(description) {
    this.localDescription = description
    this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable'
    const candidate = { candidate: 'host-' + description.type }
    setImmediate(
      () => this.onicecandidate && this.onicecandidate({ candidate: { toJSON: () => candidate } })
    )
  }

  async setRemoteDescription(description) {
    this.remoteDescription = description
    this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable'
  }

  async addIceCandidate(candidate) {
    this.added.push(candidate)
  }

  restartIce() {
    this.restarts++
  }

  async getStats() {
    this.polls = (this.polls || 0) + 1
    return this.stats
  }

  close() {
    this.closed = true
    this.connectionState = 'closed'
  }

  setState(state) {
    this.connectionState = state
    if (this.onconnectionstatechange) this.onconnectionstatechange()
  }

  remoteTrack() {
    this.ontrack({ streams: [{ id: 'remote' }], track: {} })
  }
}

function statsReport({ rtt, bytesIn, bytesOut, received, lost = 0 }) {
  // Energy grows by 0.25 per second of samples: an RMS level of 0.5
  const seconds = bytesIn / 1000
  return new Map([
    [
      'm',
      {
        type: 'media-source',
        kind: 'audio',
        totalAudioEnergy: seconds * 0.25,
        totalSamplesDuration: seconds
      }
    ],
    [
      'p',
      { type: 'candidate-pair', nominated: true, state: 'succeeded', currentRoundTripTime: rtt }
    ],
    [
      'i',
      {
        type: 'inbound-rtp',
        kind: 'audio',
        bytesReceived: bytesIn,
        packetsReceived: received,
        packetsLost: lost
      }
    ],
    ['o', { type: 'outbound-rtp', kind: 'audio', bytesSent: bytesOut }]
  ])
}

function fakeAudio() {
  const recorder = {
    starts: 0,
    start() {
      recorder.starts++
      return Promise.resolve()
    },
    stop: () => Promise.resolve(null)
  }
  function playNote(note) {
    let finish
    return { done: new Promise((resolve) => (finish = resolve)), stop: () => finish() }
  }
  return { playNote, recorder }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Waits on events, not wall-clock time: a fixed sleep misses the short
// "Call ended" window when the machine is busy (CI, other test runs)
async function until(fn) {
  while (!fn()) await sleep(2)
}

// Resolves with the call the moment it ends, before "Call ended" clears
function ended(user) {
  const now = user.call()
  if (now?.phase === 'ended') return Promise.resolve(now)
  return new Promise((resolve) => {
    const off = user.ui.subscribe((s) => {
      if (s.call?.phase !== 'ended') return
      off()
      resolve(s.call)
    })
  })
}

// Resolves once the stats loop has read the current report and stored it
async function polled(pc) {
  const start = pc.polls || 0
  while ((pc.polls || 0) <= start) await sleep(5)
  await flush()
}

// Let the wire and every queued promise run
async function flush() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}
