// The shared Zustand stores, in Node: backend snapshots into the mirror store,
// actions out, playback and the talk key in the ui store, and selector
// subscriptions. The audio pieces are fakes; one test runs the stores on
// renderer/mock.js, the design backend.

const test = require('brittle')

const load = () => import('../renderer/store.js')

test('backend snapshots are mirrored into the store', async (t) => {
  const { createApp, selectActive } = await load()
  const fake = fakeBackend()
  const { mirror, ui, actions } = createApp({ backend: fake, ...fakeAudio() })

  t.is(mirror.getState().loaded, false, 'nothing drawn before the first snapshot')
  const off = actions.connect()
  t.is(fake.started, 1, 'connect starts the backend')
  t.is(mirror.getState().loaded, true)
  t.is(mirror.getState().booting, true)

  fake.push({ booting: false, profile: { name: 'Ada' }, channels: [channel('a')], activeId: 'a' })
  t.is(mirror.getState().profile.name, 'Ada')
  t.is(selectActive(mirror.getState()).id, 'a')
  t.is(mirror.getState().network, null, 'a snapshot without network reads as null')

  off()
  fake.push({ booting: false, profile: { name: 'Bayo' } })
  t.is(mirror.getState().profile.name, 'Ada', 'unsubscribed after disconnect')
})

test('a snapshot replaces the mirrored keys, a new scene closes the sheet', async (t) => {
  const { createApp } = await load()
  const fake = fakeBackend()
  const { mirror, ui, actions } = createApp({ backend: fake, ...fakeAudio() })
  actions.connect()

  fake.push({ booting: false, profile: { name: 'Ada' }, demo: 'recording', scene: 1 })
  actions.openSheet('settings')
  fake.push({ booting: false, profile: { name: 'Ada' }, demo: 'recording', scene: 1 })
  t.is(ui.getState().sheet, 'settings', 'same scene keeps the sheet open')

  fake.push({ booting: false, profile: { name: 'Ada' }, scene: 2 })
  t.is(ui.getState().sheet, null, 'new scene closes it')
  t.is(mirror.getState().demo, undefined, 'a key the backend dropped does not linger')

  actions.openSheet('join')
  actions.closeSheet()
  t.is(ui.getState().sheet, null)
})

test('actions go to the backend', async (t) => {
  const { createApp } = await load()
  const fake = fakeBackend()
  const { actions } = createApp({ backend: fake, ...fakeAudio() })

  actions.open('a')
  actions.micAnswered('granted')
  actions.rename('Ada')
  actions.leaveChannel('a')
  await actions.createChannel('Site crew')
  t.alike(fake.calls, [
    ['open', 'a'],
    ['setMic', 'granted'],
    ['rename', 'Ada'],
    ['leaveChannel', 'a'],
    ['createChannel', 'Site crew']
  ])
})

test('say shows one toast at a time', async (t) => {
  const { createApp } = await load()
  const { ui, actions } = createApp({ backend: fakeBackend(), ...fakeAudio() })

  actions.say('Invite copied')
  const first = ui.getState().toast
  actions.say('Saved', 'good')
  const second = ui.getState().toast
  t.is(second.text, 'Saved')
  t.is(second.tone, 'good')
  t.not(second.id, first.id, 'a new id replays the toast animation')
})

test('playback queues notes, reports progress and marks them heard', async (t) => {
  const { createApp } = await load()
  const fake = fakeBackend()
  const audio = fakeAudio()
  const { mirror, ui, actions } = createApp({ backend: fake, ...audio })

  actions.play('a', [note('n1'), note('n2')])
  t.alike(ui.getState().playing, { id: 'n1', progress: 0 })
  audio.playing().progress(0.5)
  t.alike(ui.getState().playing, { id: 'n1', progress: 0.5 })

  audio.playing().finish()
  await tick()
  t.alike(fake.heard, [['a', 'n1']])
  t.is(ui.getState().playing.id, 'n2', 'the queue moves on')

  audio.playing().finish()
  await tick()
  t.is(ui.getState().playing, null, 'idle once the queue is empty')
  t.alike(fake.heard, [
    ['a', 'n1'],
    ['a', 'n2']
  ])
})

test('toggle stops the playing note and clears the queue', async (t) => {
  const { createApp } = await load()
  const audio = fakeAudio()
  const { ui, actions } = createApp({ backend: fakeBackend(), ...audio })

  actions.play('a', [note('n1'), note('n2'), note('n3')])
  actions.toggle('a', note('n1'))
  t.ok(audio.playing().stopped, 'the playing note was stopped')
  await tick()
  t.is(ui.getState().playing, null, 'nothing queued after it')
  t.is(audio.played.length, 1)

  actions.toggle('a', note('n2'))
  t.is(ui.getState().playing.id, 'n2', 'a note that is not playing starts')
})

test('the talk key streams slices once held long enough, then ends the note', async (t) => {
  const { createApp, SHORTEST } = await load()
  const fake = fakeBackend({ streaming: true })
  const audio = fakeAudio()
  let clock = 1000
  const { ui, actions } = createApp({ backend: fake, ...audio, now: () => clock })
  actions.connect()
  fake.push({ booting: false, profile: { name: 'Ada' }, mic: 'granted', channels: [channel('a')] })

  actions.play('a', [note('n1')])
  await actions.startTalking('a')
  t.ok(audio.playing().stopped, 'talking stops playback')
  t.is(ui.getState().recording.phase, 'recording')

  audio.recorder.level(0.6, 120)
  t.alike(ui.getState().recording, { phase: 'recording', level: 0.6, elapsed: 120 })

  audio.recorder.data('s1')
  t.alike(fake.talked, [], 'a slice inside the first 400ms is held back')
  clock += SHORTEST
  audio.recorder.data('s2')
  t.alike(fake.talked, [
    ['start', 'a', 'audio/test'],
    ['chunk', 'a', 's1'],
    ['chunk', 'a', 's2']
  ])

  audio.recorder.result = { duration: 1200, sent: Promise.resolve() }
  await actions.stopTalking()
  t.alike(fake.talked.at(-1), ['end', 'a', 1200])
  t.alike(ui.getState().recording, { phase: 'idle', level: 0, elapsed: 0 })
})

test('a quick tap sends nothing and says to hold longer', async (t) => {
  const { createApp } = await load()
  const fake = fakeBackend()
  const audio = fakeAudio()
  const { mirror, ui, actions } = createApp({ backend: fake, ...audio })
  actions.connect()
  fake.push({ booting: false, mic: 'granted', channels: [channel('a')] })

  await actions.startTalking('a')
  audio.recorder.result = { duration: 120 }
  await actions.stopTalking()
  t.is(ui.getState().recording.phase, 'short')
  t.alike(fake.sent, [])

  // Pressing again cancels the pending reset to idle
  await actions.startTalking('a')
  audio.recorder.result = { duration: 900 }
  await actions.stopTalking()
  t.alike(fake.sent, [['a', 900]], 'without streaming the whole note is sent')
  t.is(ui.getState().recording.phase, 'idle')
})

test('the talk key stays off with the mic denied, during a live note, or if the mic fails', async (t) => {
  const { createApp } = await load()
  const fake = fakeBackend()
  const audio = fakeAudio()
  const { mirror, ui, actions } = createApp({ backend: fake, ...audio })
  actions.connect()

  fake.push({ booting: false, mic: 'denied', channels: [channel('a')] })
  await actions.startTalking('a')
  t.is(ui.getState().recording.phase, 'idle')
  t.is(ui.getState().toast.text, 'Turn on the microphone in System Settings to talk')

  const live = { ...note('n9'), status: 'live' }
  fake.push({ booting: false, mic: 'granted', channels: [channel('a', [live])] })
  await actions.startTalking('a')
  t.is(audio.recorder.starts, 0, 'someone else is talking')

  fake.push({ booting: false, mic: 'granted', channels: [channel('a')] })
  audio.recorder.fail = true
  await actions.startTalking('a')
  t.is(ui.getState().recording.phase, 'idle')
  t.alike(fake.calls.at(-1), ['setMic', 'denied'], 'a failed microphone is recorded as denied')
})

test('a selector subscription fires only when its slice changes', async (t) => {
  const { createApp } = await load()
  const { shallow } = await import('../renderer/zustand.js')
  const fake = fakeBackend()
  const audio = fakeAudio()
  const { mirror, ui, actions } = createApp({ backend: fake, ...audio })
  actions.connect()
  const channels = [channel('a')]
  fake.push({ booting: false, mic: 'granted', channels, activeId: 'a' })

  const recording = []
  ui.subscribe(
    (s) => s.recording,
    (r) => recording.push(r.phase)
  )
  const sidebar = []
  mirror.subscribe(
    (s) => ({ channels: s.channels, activeId: s.activeId }),
    (v) => sidebar.push(v.activeId),
    { equalityFn: shallow }
  )
  let mirrored = 0
  mirror.subscribe(() => mirrored++)

  actions.openSheet('info')
  actions.play('a', [note('n1')])
  audio.playing().progress(0.3)
  t.alike(recording, [], 'sheet and playback changes leave the recording slice alone')
  t.is(mirrored, 0, 'and never touch the mirrored store')

  fake.push({ booting: false, mic: 'granted', channels, activeId: 'a', update: 'ready' })
  t.alike(sidebar, [], 'a new snapshot with the same channels and active id does not notify')

  fake.push({
    booting: false,
    mic: 'granted',
    channels: [...channels, channel('b')],
    activeId: 'b'
  })
  t.alike(sidebar, ['b'])

  mirrored = 0
  await actions.startTalking('a')
  audio.recorder.level(0.2, 60)
  t.alike(recording, ['recording', 'recording'])
  t.is(mirrored, 0, 'level ticks stay in the ui store')
  audio.recorder.result = { duration: 100 }
  await actions.stopTalking()
})

test('a quick tap does not reset the next recording', async (t) => {
  const { createApp } = await load()
  const fake = fakeBackend()
  const audio = fakeAudio()
  const { ui, actions } = createApp({ backend: fake, ...audio })
  actions.connect()
  fake.push({ booting: false, mic: 'granted', channels: [channel('a')] })

  await actions.startTalking('a')
  audio.recorder.result = { duration: 120 }
  await actions.stopTalking()
  t.is(ui.getState().recording.phase, 'short')

  await actions.startTalking('a')
  // Past the moment the tap's "hold longer" would have reset the key
  await new Promise((resolve) => setTimeout(resolve, 1500))
  t.is(ui.getState().recording.phase, 'recording', 'the held key is still recording')
  audio.recorder.result = { duration: 1700 }
  await actions.stopTalking()
  t.alike(fake.sent, [['a', 1700]])
})

test('a note ends on the channel it started on, even if another one opened mid-hold', async (t) => {
  const { createApp, SHORTEST } = await load()
  const fake = fakeBackend({ streaming: true })
  const audio = fakeAudio()
  let clock = 0
  const { mirror, actions } = createApp({ backend: fake, ...audio, now: () => clock })
  actions.connect()
  const channels = [channel('a'), channel('b')]
  fake.push({ booting: false, mic: 'granted', channels, activeId: 'a' })

  await actions.startTalking('a')
  clock += SHORTEST
  audio.recorder.data('s1')
  fake.push({ booting: false, mic: 'granted', channels, activeId: 'b' })
  t.is(mirror.getState().activeId, 'b')
  audio.recorder.data('s2')
  await actions.startTalking('b')
  t.is(audio.recorder.starts, 1, 'a second press while held starts nothing')

  audio.recorder.result = { duration: 900, sent: Promise.resolve() }
  await actions.stopTalking()
  t.alike(fake.talked, [
    ['start', 'a', 'audio/test'],
    ['chunk', 'a', 's1'],
    ['chunk', 'a', 's2'],
    ['end', 'a', 900]
  ])

  // Whole notes, as the iPad sends them, go the same way
  const whole = fakeBackend()
  const app = createApp({ backend: whole, ...audio })
  app.actions.connect()
  whole.push({ booting: false, mic: 'granted', channels, activeId: 'a' })
  await app.actions.startTalking('a')
  whole.push({ booting: false, mic: 'granted', channels, activeId: 'b' })
  audio.recorder.result = { duration: 900 }
  await app.actions.stopTalking()
  t.alike(whole.sent, [['a', 900]])
})

test('the key stays down until a whole note is handed over', async (t) => {
  const { createApp } = await load()
  const fake = fakeBackend()
  let deliver
  fake.sendNote = (channel, { duration }) =>
    new Promise((resolve) => (deliver = () => resolve(fake.sent.push([channel, duration]))))
  const audio = fakeAudio()
  const { ui, actions } = createApp({ backend: fake, ...audio })
  actions.connect()
  fake.push({ booting: false, mic: 'granted', channels: [channel('a')] })

  await actions.startTalking('a')
  audio.recorder.result = { duration: 900 }
  const stopped = actions.stopTalking()
  await tick()
  t.is(ui.getState().recording.phase, 'recording', 'still sending')
  deliver()
  await stopped
  t.is(ui.getState().recording.phase, 'idle')
  t.alike(fake.sent, [['a', 900]])
})

test('shared selectors and a store reset', async (t) => {
  const { createApp, mirrorState, selectBoot, selectCounts, selectChannel, selectLive } =
    await load()
  const fake = fakeBackend()
  const { mirror, actions } = createApp({ backend: fake, ...fakeAudio() })
  const off = actions.connect()

  const live = { ...note('n2'), status: 'live' }
  fake.push({
    booting: false,
    mic: 'granted',
    profile: { name: 'Ada' },
    channels: [channel('a', [note('n1'), live]), channel('b', [note('n3')])],
    activeId: 'a'
  })
  const s = mirror.getState()
  t.alike(selectBoot(s), {
    loaded: true,
    crashed: false,
    booting: false,
    signedIn: true,
    mic: 'granted'
  })
  t.alike(selectCounts(s), { channels: 2, notes: 3 })
  t.is(selectChannel('b')(s).id, 'b')
  t.is(selectChannel('zz')(s), null)
  t.is(selectLive(s).id, 'n2')

  off()
  mirror.setState(mirrorState(), true)
  t.alike(selectBoot(mirror.getState()), {
    loaded: false,
    crashed: false,
    booting: true,
    signedIn: false,
    mic: 'unknown'
  })
})

test('on the mock backend: scenarios, playback marks heard, channels created', async (t) => {
  const { createApp, selectActive, unheardCount } = await load()
  const mock = await import('../renderer/mock.js')
  const audio = fakeAudio()
  const { mirror, ui, actions } = createApp({ backend: mock.backend, ...audio })
  const off = actions.connect()
  t.teardown(() => {
    off()
    mock.scenario('loading')
  })
  // The mock boots into first run after 900ms
  while (mirror.getState().booting) await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(mirror.getState().profile, null, 'first run asks for a name')
  actions.scenario('channel-live')

  const site = selectActive(mirror.getState())
  t.is(site.name, 'Site crew')
  const unheard = site.notes.filter((n) => !n.self && !n.heard)
  t.is(unheardCount(site), unheard.length)
  t.ok(unheard.length > 0, 'the scenario has notes to catch up on')

  actions.play(site.id, unheard)
  for (const n of unheard) {
    t.is(ui.getState().playing.id, n.id)
    audio.playing().finish()
    await tick()
  }
  t.is(unheardCount(selectActive(mirror.getState())), 0, 'every missed note is now heard')

  const created = await actions.createChannel('Night crew')
  t.is(selectActive(mirror.getState()).id, created.id, 'a new channel opens')
  t.is(mirror.getState().channels.length, 3)
})

// Fakes

function fakeBackend({ streaming = false } = {}) {
  let listener = null
  const calls = []
  const call =
    (name) =>
    (...args) => {
      calls.push([name, ...args])
      return Promise.resolve({ id: 'c-' + args[0] })
    }
  const backend = {
    started: 0,
    calls,
    heard: [],
    sent: [],
    talked: [],
    subscribe(fn) {
      listener = fn
      fn({
        booting: true,
        crashed: false,
        update: null,
        profile: null,
        mic: 'unknown',
        channels: [],
        activeId: null
      })
      return () => (listener = null)
    },
    start() {
      backend.started++
    },
    push(snapshot) {
      if (listener) listener(snapshot)
    },
    open: call('open'),
    setMic: call('setMic'),
    rename: call('rename'),
    leaveChannel: call('leaveChannel'),
    createChannel: call('createChannel'),
    markHeard(channel, id) {
      backend.heard.push([channel, id])
    },
    sendNote(channel, { duration }) {
      backend.sent.push([channel, duration])
    }
  }
  if (streaming) {
    backend.talk = {
      start: (ch, mime) => backend.talked.push(['start', ch, mime]),
      chunk: (ch, bytes) => backend.talked.push(['chunk', ch, bytes]),
      end: (ch, { duration }) => backend.talked.push(['end', ch, duration])
    }
  }
  return backend
}

function fakeAudio() {
  const played = []
  function playNote(n, onprogress) {
    // The synthesised murmur reports its first frame before it returns
    onprogress(0)
    let finish
    const handle = {
      note: n,
      stopped: false,
      done: new Promise((resolve) => (finish = resolve)),
      progress: onprogress,
      finish: () => finish(),
      stop() {
        handle.stopped = true
        finish()
      }
    }
    played.push(handle)
    return handle
  }
  const recorder = {
    starts: 0,
    fail: false,
    result: null,
    onlevel: null,
    ondata: null,
    start(onlevel, ondata) {
      recorder.starts++
      if (recorder.fail) return Promise.reject(new Error('no microphone'))
      recorder.onlevel = onlevel
      recorder.ondata = ondata
      return Promise.resolve()
    },
    stop() {
      return Promise.resolve(recorder.result)
    },
    level: (l, ms) => recorder.onlevel(l, ms),
    data: (bytes) => recorder.ondata(bytes, 'audio/test')
  }
  return { playNote, recorder, played, playing: () => played.at(-1) }
}

function channel(id, notes = []) {
  return { id, name: id, status: 'live', members: [], notes }
}

function note(id) {
  return {
    id,
    from: 'p',
    name: 'Ada',
    self: false,
    heard: false,
    status: 'done',
    time: 0,
    duration: 1000
  }
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve))
}
