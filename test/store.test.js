// The renderer's Zustand store, in Node: backend snapshots in, actions out,
// playback and the talk key, and selector subscriptions. The audio pieces are
// fakes; one test runs the store on renderer/mock.js, the design backend.

const test = require('brittle')

const load = () => import('../renderer/store.js')

test('backend snapshots are mirrored into the store', async (t) => {
  const { createAppStore, selectActive } = await load()
  const fake = fakeBackend()
  const store = createAppStore({ backend: fake, ...fakeAudio() })
  const { actions } = store.getState()

  t.is(store.getState().loaded, false, 'nothing drawn before the first snapshot')
  const off = actions.connect()
  t.is(fake.started, 1, 'connect starts the backend')
  t.is(store.getState().loaded, true)
  t.is(store.getState().booting, true)

  fake.push({ booting: false, profile: { name: 'Ada' }, channels: [channel('a')], activeId: 'a' })
  t.is(store.getState().profile.name, 'Ada')
  t.is(selectActive(store.getState()).id, 'a')
  t.is(store.getState().network, null, 'a snapshot without network reads as null')

  off()
  fake.push({ booting: false, profile: { name: 'Bayo' } })
  t.is(store.getState().profile.name, 'Ada', 'unsubscribed after disconnect')
})

test('a snapshot replaces the mirrored keys, a new scene closes the sheet', async (t) => {
  const { createAppStore } = await load()
  const fake = fakeBackend()
  const store = createAppStore({ backend: fake, ...fakeAudio() })
  const { actions } = store.getState()
  actions.connect()

  fake.push({ booting: false, profile: { name: 'Ada' }, demo: 'recording', scene: 1 })
  actions.openSheet('settings')
  fake.push({ booting: false, profile: { name: 'Ada' }, demo: 'recording', scene: 1 })
  t.is(store.getState().sheet, 'settings', 'same scene keeps the sheet open')

  fake.push({ booting: false, profile: { name: 'Ada' }, scene: 2 })
  t.is(store.getState().sheet, null, 'new scene closes it')
  t.is(store.getState().demo, undefined, 'a key the backend dropped does not linger')

  actions.openSheet('join')
  actions.closeSheet()
  t.is(store.getState().sheet, null)
})

test('actions go to the backend', async (t) => {
  const { createAppStore } = await load()
  const fake = fakeBackend()
  const { actions } = createAppStore({ backend: fake, ...fakeAudio() }).getState()

  actions.open('a')
  actions.setMic('granted')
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
  const { createAppStore } = await load()
  const store = createAppStore({ backend: fakeBackend(), ...fakeAudio() })
  const { actions } = store.getState()

  actions.say('Invite copied')
  const first = store.getState().toast
  actions.say('Saved', 'good')
  const second = store.getState().toast
  t.is(second.text, 'Saved')
  t.is(second.tone, 'good')
  t.not(second.id, first.id, 'a new id replays the toast animation')
})

test('playback queues notes, reports progress and marks them heard', async (t) => {
  const { createAppStore } = await load()
  const fake = fakeBackend()
  const audio = fakeAudio()
  const store = createAppStore({ backend: fake, ...audio })
  const { actions } = store.getState()

  actions.play('a', [note('n1'), note('n2')])
  t.alike(store.getState().playing, { id: 'n1', progress: 0 })
  audio.playing().progress(0.5)
  t.alike(store.getState().playing, { id: 'n1', progress: 0.5 })

  audio.playing().finish()
  await tick()
  t.alike(fake.heard, [['a', 'n1']])
  t.is(store.getState().playing.id, 'n2', 'the queue moves on')

  audio.playing().finish()
  await tick()
  t.is(store.getState().playing, null, 'idle once the queue is empty')
  t.alike(fake.heard, [
    ['a', 'n1'],
    ['a', 'n2']
  ])
})

test('toggle stops the playing note and clears the queue', async (t) => {
  const { createAppStore } = await load()
  const audio = fakeAudio()
  const store = createAppStore({ backend: fakeBackend(), ...audio })
  const { actions } = store.getState()

  actions.play('a', [note('n1'), note('n2'), note('n3')])
  actions.toggle('a', note('n1'))
  t.ok(audio.playing().stopped, 'the playing note was stopped')
  await tick()
  t.is(store.getState().playing, null, 'nothing queued after it')
  t.is(audio.played.length, 1)

  actions.toggle('a', note('n2'))
  t.is(store.getState().playing.id, 'n2', 'a note that is not playing starts')
})

test('the talk key streams slices once held long enough, then ends the note', async (t) => {
  const { createAppStore, SHORTEST } = await load()
  const fake = fakeBackend({ streaming: true })
  const audio = fakeAudio()
  let clock = 1000
  const store = createAppStore({ backend: fake, ...audio, now: () => clock })
  const { actions } = store.getState()
  actions.connect()
  fake.push({ booting: false, profile: { name: 'Ada' }, mic: 'granted', channels: [channel('a')] })

  actions.play('a', [note('n1')])
  await actions.startTalking('a')
  t.ok(audio.playing().stopped, 'talking stops playback')
  t.is(store.getState().recording.phase, 'recording')

  audio.recorder.level(0.6, 120)
  t.alike(store.getState().recording, { phase: 'recording', level: 0.6, elapsed: 120 })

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
  t.alike(store.getState().recording, { phase: 'idle', level: 0, elapsed: 0 })
})

test('a quick tap sends nothing and says to hold longer', async (t) => {
  const { createAppStore } = await load()
  const fake = fakeBackend()
  const audio = fakeAudio()
  const store = createAppStore({ backend: fake, ...audio })
  const { actions } = store.getState()
  actions.connect()
  fake.push({ booting: false, mic: 'granted', channels: [channel('a')] })

  await actions.startTalking('a')
  audio.recorder.result = { duration: 120 }
  await actions.stopTalking()
  t.is(store.getState().recording.phase, 'short')
  t.alike(fake.sent, [])

  // Pressing again cancels the pending reset to idle
  await actions.startTalking('a')
  audio.recorder.result = { duration: 900 }
  await actions.stopTalking()
  t.alike(fake.sent, [['a', 900]], 'without streaming the whole note is sent')
  t.is(store.getState().recording.phase, 'idle')
})

test('the talk key stays off with the mic denied, during a live note, or if the mic fails', async (t) => {
  const { createAppStore } = await load()
  const fake = fakeBackend()
  const audio = fakeAudio()
  const store = createAppStore({ backend: fake, ...audio })
  const { actions } = store.getState()
  actions.connect()

  fake.push({ booting: false, mic: 'denied', channels: [channel('a')] })
  await actions.startTalking('a')
  t.is(store.getState().recording.phase, 'idle')
  t.is(store.getState().toast.text, 'Turn on the microphone in System Settings to talk')

  const live = { ...note('n9'), status: 'live' }
  fake.push({ booting: false, mic: 'granted', channels: [channel('a', [live])] })
  await actions.startTalking('a')
  t.is(audio.recorder.starts, 0, 'someone else is talking')

  fake.push({ booting: false, mic: 'granted', channels: [channel('a')] })
  audio.recorder.fail = true
  await actions.startTalking('a')
  t.is(store.getState().recording.phase, 'idle')
  t.alike(fake.calls.at(-1), ['setMic', 'denied'], 'a failed microphone is recorded as denied')
})

test('a selector subscription fires only when its slice changes', async (t) => {
  const { createAppStore } = await load()
  const { shallow } = await import('../node_modules/zustand/esm/vanilla/shallow.mjs')
  const fake = fakeBackend()
  const audio = fakeAudio()
  const store = createAppStore({ backend: fake, ...audio })
  const { actions } = store.getState()
  actions.connect()
  const channels = [channel('a')]
  fake.push({ booting: false, mic: 'granted', channels, activeId: 'a' })

  const recording = []
  store.subscribe(
    (s) => s.recording,
    (r) => recording.push(r.phase)
  )
  const sidebar = []
  store.subscribe(
    (s) => ({ channels: s.channels, activeId: s.activeId }),
    (v) => sidebar.push(v.activeId),
    { equalityFn: shallow }
  )

  actions.openSheet('info')
  actions.play('a', [note('n1')])
  audio.playing().progress(0.3)
  t.alike(recording, [], 'sheet and playback changes leave the recording slice alone')
  t.alike(sidebar, [], 'and the sidebar slice')

  fake.push({ booting: false, mic: 'granted', channels, activeId: 'a', update: 'ready' })
  t.alike(sidebar, [], 'a new snapshot with the same channels and active id does not notify')

  fake.push({
    booting: false,
    mic: 'granted',
    channels: [...channels, channel('b')],
    activeId: 'b'
  })
  t.alike(sidebar, ['b'])

  await actions.startTalking('a')
  audio.recorder.level(0.2, 60)
  t.alike(recording, ['recording', 'recording'])
  t.alike(sidebar, ['b'], 'level ticks do not reach the sidebar')
  audio.recorder.result = { duration: 100 }
  await actions.stopTalking()
  store.setState({ recording: { phase: 'idle', level: 0, elapsed: 0 } })
})

test('on the mock backend: scenarios, playback marks heard, channels created', async (t) => {
  const { createAppStore, selectActive, unheardCount } = await load()
  const mock = await import('../renderer/mock.js')
  const audio = fakeAudio()
  const store = createAppStore({ backend: mock.backend, ...audio })
  const { actions } = store.getState()
  const off = actions.connect()
  t.teardown(() => {
    off()
    mock.scenario('loading')
  })
  // The mock boots into first run after 900ms
  while (store.getState().booting) await new Promise((resolve) => setTimeout(resolve, 50))
  t.is(store.getState().profile, null, 'first run asks for a name')
  actions.scenario('channel-live')

  const site = selectActive(store.getState())
  t.is(site.name, 'Site crew')
  const unheard = site.notes.filter((n) => !n.self && !n.heard)
  t.is(unheardCount(site), unheard.length)
  t.ok(unheard.length > 0, 'the scenario has notes to catch up on')

  actions.play(site.id, unheard)
  for (const n of unheard) {
    t.is(store.getState().playing.id, n.id)
    audio.playing().finish()
    await tick()
  }
  t.is(unheardCount(selectActive(store.getState())), 0, 'every missed note is now heard')

  const created = await actions.createChannel('Night crew')
  t.is(selectActive(store.getState()).id, created.id, 'a new channel opens')
  t.is(store.getState().channels.length, 3)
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
