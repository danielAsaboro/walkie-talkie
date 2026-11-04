import {
  html,
  render,
  useEffect,
  useRef,
  useState,
  useCallback
} from '../node_modules/htm/preact/standalone.module.js'
import { waveform } from './mock.js'

// The mock drives design review and the click-through; everything else talks
// to the real P2P worker
const useMock = new URLSearchParams(location.search).has('mock')
const { backend, SCENARIOS } = await import(useMock ? './mock.js' : './p2p.js')
import { Recorder, playNote, requestMicrophone } from './audio.js'
import { Icon, Mark } from './icons.js'
import { buildTrack, playTrack, toWav, formatClock as clock } from './replay.js'

const recorder = new Recorder()
const SHORTEST = 400

function useBackend() {
  const [state, setState] = useState(null)
  useEffect(() => {
    const off = backend.subscribe(setState)
    backend.start()
    return off
  }, [])
  return state
}

// Playback is app-wide: one note at a time, queued like a real radio
const player = { current: null, queue: [], listeners: new Set() }

function notify() {
  for (const fn of player.listeners) fn({ ...player.current })
}

function enqueue(channelId, notes) {
  player.queue.push(...notes.map((note) => ({ channelId, note })))
  if (!player.current) next()
}

function next() {
  const item = player.queue.shift()
  if (!item) {
    player.current = null
    notify()
    return
  }
  const load = backend.loadAudio ? () => backend.loadAudio(item.channelId, item.note) : null
  const handle = playNote(
    item.note,
    (progress) => {
      player.current = { ...player.current, progress }
      notify()
    },
    load
  )
  player.current = { id: item.note.id, progress: 0, handle }
  notify()
  handle.done.then(() => {
    backend.markHeard(item.channelId, item.note.id)
    next()
  })
}

function stopPlayback() {
  player.queue = []
  if (player.current) player.current.handle.stop()
}

function usePlayer() {
  const [current, setCurrent] = useState(null)
  useEffect(() => {
    const fn = (c) => setCurrent(c.id ? c : null)
    player.listeners.add(fn)
    return () => player.listeners.delete(fn)
  }, [])
  return current
}

function App() {
  const state = useBackend()
  const [sheet, setSheet] = useState(null)
  const [toast, setToast] = useState(null)
  const [dev, setDev] = useState(false)

  useEffect(() => {
    const onkey = (e) => {
      if (e.metaKey && e.shiftKey && e.code === 'KeyD') setDev((v) => !v)
      if (e.code === 'Escape') setSheet(null)
    }
    window.addEventListener('keydown', onkey)
    return () => window.removeEventListener('keydown', onkey)
  }, [])

  const say = useCallback((text, tone = 'neutral') => {
    setToast({ text, tone, id: Date.now() })
  }, [])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(null), 2600)
    return () => clearTimeout(t)
  }, [toast])

  // A new scenario (or a fresh start) closes whatever sheet was open
  const scene = state && state.scene
  useEffect(() => setSheet(null), [scene])

  if (state === null) return null

  let screen
  if (state.crashed) screen = html`<${Crashed} />`
  else if (state.booting) screen = html`<${Boot} />`
  else if (state.profile === null) screen = html`<${Onboarding} mic=${state.mic} />`
  else screen = html`<${Shell} state=${state} openSheet=${setSheet} say=${say} />`

  return html`
    ${screen}
    ${
      sheet &&
      state.profile &&
      !state.crashed &&
      html`<${Sheet} kind=${sheet} state=${state} close=${() => setSheet(null)} say=${say} />`
    }
    ${toast && html`<div class=${'toast ' + toast.tone} key=${toast.id}>${toast.text}</div>`}
    ${dev && html`<${DevPanel} close=${() => setDev(false)} />`}
  `
}

// Boot and failure

function Boot() {
  return html`<div class="boot">
    <${Mark} size=${44} />
    <div class="boot-bar"><span /></div>
  </div>`
}

function Crashed() {
  return html`<div class="center-screen">
    <div class="blank">
      <span class="blank-icon"><${Icon} name="alert" size=${20} /></span>
      <h2>Walkie Talkie stopped</h2>
      <p>The background peer exited. Your channels and notes are saved on this Mac.</p>
      <button class="btn primary" onClick=${() => backend.restart()}>
        <${Icon} name="restart" /> Restart
      </button>
    </div>
  </div>`
}

// Onboarding

function Onboarding({ mic }) {
  const [step, setStep] = useState(0)
  const [name, setName] = useState('')
  const [asking, setAsking] = useState(false)

  async function allow() {
    setAsking(true)
    const result = await requestMicrophone()
    backend.setMic(result)
    setAsking(false)
  }

  return html`<div class="onboarding">
    <div class="drag" />
    <div class="onboarding-art">
      <${Radio} size="hero" status=${step === 2 && mic === 'granted' ? 'live' : 'idle'} />
    </div>
    <div class="onboarding-copy">
      <div class="steps">
        ${[0, 1, 2].map((i) => html`<span class=${i <= step ? 'on' : ''} />`)}
      </div>

      ${
        step === 0 &&
        html`<div class="step" key="0">
          <h1>Talk to your crew, even when the network drops</h1>
          <p>
            Hold the key and talk. Anyone out of range gets your message the next time any two of
            you are in reach, with no server in between.
          </p>
          <div class="actions">
            <button class="btn primary" onClick=${() => setStep(1)}>Get started</button>
          </div>
        </div>`
      }
      ${
        step === 1 &&
        html`<form
          class="step"
          key="1"
          onSubmit=${(e) => (e.preventDefault(), name.trim() && setStep(2))}
        >
          <h1>What should your crew call you?</h1>
          <label class="field">
            <span>Name</span>
            <input
              value=${name}
              onInput=${(e) => setName(e.target.value)}
              maxlength="40"
              placeholder="Daniel"
              autofocus
            />
          </label>
          <div class="actions">
            <button class="btn primary" disabled=${!name.trim()}>Continue</button>
            <button type="button" class="btn ghost" onClick=${() => setStep(0)}>Back</button>
          </div>
        </form>`
      }
      ${
        step === 2 &&
        html`<div class="step" key="2">
          ${
            mic === 'granted'
              ? html`<h1>You're on the air</h1>
                  <p>The microphone only listens while you hold the key.</p>
                  <div class="actions">
                    <button
                      class="btn primary"
                      onClick=${() => backend.finishOnboarding(name.trim())}
                    >
                      Open Walkie Talkie
                    </button>
                  </div>`
              : mic === 'denied'
                ? html`<h1>The microphone is off</h1>
                    <p>
                      You can still listen. To talk, turn on Walkie Talkie under Privacy & Security,
                      Microphone.
                    </p>
                    <div class="actions">
                      <button
                        class="btn primary"
                        onClick=${() => window.bridge?.openMicSettings?.()}
                      >
                        Open System Settings
                      </button>
                      <button
                        class="btn ghost"
                        onClick=${() => backend.finishOnboarding(name.trim())}
                      >
                        Continue without it
                      </button>
                    </div>`
                : html`<h1>Allow the microphone</h1>
                    <p>It only listens while you hold the key. Nothing is recorded otherwise.</p>
                    <div class="actions">
                      <button class="btn primary" disabled=${asking} onClick=${allow}>
                        ${asking ? html`<span class="spinner" /> Waiting for macOS` : 'Allow microphone'}
                      </button>
                      <button type="button" class="btn ghost" onClick=${() => setStep(1)}>
                        Back
                      </button>
                    </div>`
          }
        </div>`
      }
    </div>
  </div>`
}

// Main shell: sidebar and channel

function Shell({ state, openSheet, say }) {
  const active = state.channels.find((c) => c.id === state.activeId) || null
  return html`<div class="shell">
    <${Sidebar} state=${state} openSheet=${openSheet} />
    <main class="main">
      ${
        state.update === 'ready' &&
        html`<div class="banner">
          <span>A new version is ready</span>
          <button class="btn small" onClick=${() => backend.applyUpdate()}>
            Restart to update
          </button>
        </div>`
      }
      ${
        active
          ? html`<${Channel}
              key=${active.id}
              channel=${active}
              mic=${state.mic}
              openSheet=${openSheet}
              say=${say}
              demo=${state.demo === 'recording'}
            />`
          : html`<${NoChannels} openSheet=${openSheet} />`
      }
    </main>
  </div>`
}

function Sidebar({ state, openSheet }) {
  return html`<aside class="sidebar">
    <div class="drag sidebar-top" />
    <div class="brand"><${Mark} size=${20} /><span>Walkie Talkie</span></div>
    <div class="section-label">Channels</div>
    <nav class="channel-list">
      ${state.channels.map((ch) => {
        const unheard = ch.notes.filter((n) => !n.self && !n.heard && n.status !== 'live').length
        return html`<button
          class=${'channel-row' + (ch.id === state.activeId ? ' active' : '')}
          onClick=${() => backend.open(ch.id)}
        >
          <${Led} status=${ledFor(ch)} />
          <span class="channel-name">${ch.name}</span>
          ${unheard > 0 && html`<span class="count">${unheard}</span>`}
        </button>`
      })}
    </nav>
    <div class="sidebar-actions">
      <button class="side-action" onClick=${() => openSheet('create')}>
        <${Icon} name="plus" /> New channel
      </button>
      <button class="side-action" onClick=${() => openSheet('join')}>
        <${Icon} name="link" /> Join with invite
      </button>
    </div>
    <button class="profile" onClick=${() => openSheet('settings')}>
      <${Avatar} name=${state.profile.name} src=${state.profile.avatar} />
      <span>${state.profile.name}</span>
      <${Icon} name="settings" />
    </button>
  </aside>`
}

function NoChannels({ openSheet }) {
  return html`<div class="center-screen">
    <div class="drag main-drag" />
    <div class="blank">
      <${Radio} size="small" status="idle" />
      <h2>No channels yet</h2>
      <p>Start one for your crew, or join theirs with an invite.</p>
      <div class="actions center">
        <button class="btn primary" onClick=${() => openSheet('create')}>New channel</button>
        <button class="btn" onClick=${() => openSheet('join')}>Join with invite</button>
      </div>
    </div>
  </div>`
}

function ledFor(ch) {
  if (ch.status === 'searching') return 'searching'
  if (ch.notes.some((n) => n.status === 'queued')) return 'queued'
  return ch.status
}

function statusText(ch) {
  const online = ch.members.filter((m) => m.online).length
  const queued = ch.notes.filter((n) => n.status === 'queued').length
  if (ch.status === 'searching') return 'Looking for peers'
  if (ch.status === 'offline') {
    return queued ? `Offline · ${queued} waiting to send` : 'Offline · nobody in reach'
  }
  return `${online} of ${ch.members.length} in reach`
}

// A courier's channel: it holds the crew's encrypted logs and passes them on,
// but has no key to play them, so there's no timeline and no talk key
function Carrying({ channel, openSheet }) {
  const c = channel.carrying || { logs: 0, blocks: 0, bytes: 0 }
  return html`<div class="channel">
    <header class="bar glass">
      <div class="drag bar-drag" />
      <div class="bar-title">
        <h1>${channel.name}</h1>
        <span class="bar-status"
          ><${Led} status=${ledFor(channel)} />
          ${channel.status === 'live' ? 'Passing notes on' : statusText(channel)}</span
        >
      </div>
      <div class="bar-end">
        <button class="icon-btn" title="Channel info" onClick=${() => openSheet('info')}>
          <${Icon} name="info" size=${18} />
        </button>
      </div>
    </header>
    <div class="center-screen">
      <div class="blank">
        <${Radio} size="small" status=${ledFor(channel)} />
        <h2>You're carrying this crew's notes</h2>
        <p>
          They stay encrypted on this Mac. You pass them on to anyone in the crew you meet, but you
          can't play them.
        </p>
        <dl class="facts carried">
          <dt>Members' logs</dt>
          <dd class="mono">${c.logs}</dd>
          <dt>Blocks held</dt>
          <dd class="mono">${c.blocks}</dd>
          <dt>Size</dt>
          <dd class="mono">${formatBytes(c.bytes)}</dd>
        </dl>
      </div>
    </div>
  </div>`
}

function formatBytes(n) {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

function Channel({ channel, mic, openSheet, say, demo }) {
  if (channel.courier) return html`<${Carrying} channel=${channel} openSheet=${openSheet} />`
  const list = useRef(null)
  const current = usePlayer()
  const live = channel.notes.find((n) => n.status === 'live')
  const unheard = channel.notes.filter((n) => !n.self && !n.heard && n.status === 'done')
  const [replay, setReplay] = useState(null)

  useEffect(() => {
    const el = list.current
    if (el) el.scrollTop = el.scrollHeight
  }, [channel.notes.length])

  // A note that just finished arriving while you watch plays by itself
  const seen = useRef(new Set(channel.notes.map((n) => n.id)))
  useEffect(() => {
    for (const n of channel.notes) {
      if (seen.current.has(n.id) || n.self) continue
      seen.current.add(n.id)
      // Live notes play as they stream in; the mock voices them in full
      if (n.status === 'live') {
        if (!backend.playsLive) enqueue(channel.id, [{ ...n, waveform: waveform() }])
      } else if (Date.now() - n.time - n.duration < 6000) enqueue(channel.id, [n])
    }
  }, [channel.notes])

  return html`<div class=${'channel' + (replay ? ' replaying' : '')}>
    <header class="bar glass">
      <div class="drag bar-drag" />
      <div class="bar-title">
        <h1>${channel.name}</h1>
        <span class="bar-status"><${Led} status=${ledFor(channel)} /> ${statusText(channel)}</span>
      </div>
      <div class="bar-end">
        <div class="faces">
          ${channel.members.slice(0, 4).map((m) => html`<${Avatar} name=${m.name} online=${m.online} src=${m.avatar} short />`)}
        </div>
        <button
          class="icon-btn"
          title="Replay the conversation"
          disabled=${replay !== null || !channel.notes.some(isDone)}
          onClick=${() => setReplay({ phase: 'preparing', progress: 0 })}
        >
          <${Icon} name="replay" size=${18} />
        </button>
        <button class="icon-btn" title="Channel info" onClick=${() => openSheet('info')}>
          <${Icon} name="info" size=${18} />
        </button>
      </div>
    </header>

    ${
      replay &&
      html`<${ReplayBar} channel=${channel} replay=${replay} setReplay=${setReplay} say=${say} />`
    }

    <div class="timeline" ref=${list}>
      ${
        channel.notes.length === 0
          ? html`<div class="timeline-empty">
              ${
                channel.status === 'searching'
                  ? html`<span class="spinner" />
                      <p>Looking for peers on this channel</p>`
                  : html`<p>No messages yet</p>`
              }
              <button class="btn small" onClick=${() => openSheet('info')}>
                <${Icon} name="copy" /> Share invite
              </button>
            </div>`
          : groupByDay(channel.notes).map(
              ([day, notes]) =>
                html`<div class="day" key=${day}>
                  <div class="day-label">${day}</div>
                  ${notes.map(
                    (n) =>
                      html`<${Note}
                        key=${n.id}
                        note=${n}
                        avatar=${channel.members.find((m) => m.id === n.from)?.avatar}
                        playing=${current && current.id === n.id ? current.progress : null}
                        replaying=${replay && replay.current === n.id}
                        onPlay=${() =>
                          current && current.id === n.id
                            ? stopPlayback()
                            : enqueue(channel.id, [n])}
                      />`
                  )}
                </div>`
            )
      }
    </div>

    ${
      unheard.length > 1 &&
      !current &&
      !replay &&
      html`<button class="catch-up glass" onClick=${() => enqueue(channel.id, unheard)}>
        <${Icon} name="play" size=${12} /> Play ${unheard.length} missed
      </button>`
    }

    <${Dock} channel=${channel} mic=${mic} live=${live} say=${say} demo=${demo} />
  </div>`
}

function groupByDay(notes) {
  const groups = new Map()
  for (const n of notes) {
    const d = new Date(n.time)
    const today = new Date()
    const yesterday = new Date(Date.now() - 86400000)
    const label =
      d.toDateString() === today.toDateString()
        ? 'Today'
        : d.toDateString() === yesterday.toDateString()
          ? 'Yesterday'
          : d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })
    if (!groups.has(label)) groups.set(label, [])
    groups.get(label).push(n)
  }
  return [...groups]
}

// Finished notes: the backend marks them ended, the mock marks them done
const isDone = (n) => n.ended || n.status === 'done'

// The whole channel as one track: built, then played, then savable as a file
function ReplayBar({ channel, replay, setReplay, say }) {
  const handle = useRef(null)
  const track = useRef(null)

  useEffect(() => {
    let cancelled = false
    stopPlayback()
    const notes = channel.notes.filter(isDone)
    const load = backend.loadAudio ? (note) => backend.loadAudio(channel.id, note) : null
    buildTrack(notes, load, (progress) => !cancelled && setReplay({ phase: 'preparing', progress }))
      .then((built) => {
        if (cancelled) return
        track.current = built
        if (built.skipped) say(`${built.skipped} notes couldn't be decoded and were skipped`)
        handle.current = playTrack(built, (progress, mark, t) => {
          // A last frame can land after Close; it must not reopen the bar
          if (cancelled) return
          setReplay({ phase: 'playing', progress, current: mark?.id, name: mark?.name, t })
        })
        handle.current.done.then(() => {
          if (!cancelled) setReplay((r) => r && { ...r, phase: 'done', progress: 1, current: null })
        })
      })
      .catch(() => {
        say("Couldn't build the replay")
        setReplay(null)
      })
    return () => {
      cancelled = true
      if (handle.current) handle.current.stop()
    }
  }, [])

  function save() {
    const url = URL.createObjectURL(toWav(track.current.buffer))
    const a = document.createElement('a')
    a.href = url
    a.download = `${channel.name} ${new Date().toISOString().slice(0, 10)}.wav`
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 10000)
  }

  const total = track.current ? track.current.buffer.duration : 0
  return html`<div class="replay glass">
    <div class="replay-text">
      ${
        replay.phase === 'preparing'
          ? html`<span class="spinner" /> Stitching ${channel.notes.filter((n) => n.ended).length}
              notes`
          : replay.phase === 'done'
            ? html`Replayed ${track.current.marks.length} notes · ${clock(total)}`
            : html`<strong>${replay.name}</strong>
                <span class="mono">${clock(replay.t || 0)} / ${clock(total)}</span>`
      }
    </div>
    <div class="replay-track"><span style=${`transform: scaleX(${replay.progress})`} /></div>
    <div class="replay-actions">
      <button class="btn small" disabled=${!track.current} onClick=${save}>
        <${Icon} name="download" /> Save as audio
      </button>
      <button class="icon-btn" title="Close" onClick=${() => setReplay(null)}>
        <${Icon} name="x" />
      </button>
    </div>
  </div>`
}

function Note({ note, playing, onPlay, avatar, replaying }) {
  const el = useRef(null)
  // Follow the replay down the conversation
  useEffect(() => {
    if (replaying && el.current) el.current.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [replaying])
  const isLive = note.status === 'live'
  const progress = playing ?? -1
  const bars = isLive && note.waveform ? padBars(note.waveform) : levels(note)
  return html`<div ref=${el} class=${'note' + (note.self ? ' mine' : '')}>
    ${!note.self && html`<${Avatar} name=${note.name} src=${avatar} />`}
    <div class="note-body">
      ${!note.self && html`<span class="note-name">${note.name}</span>`}
      <div
        class=${
          'bubble' +
          (isLive ? ' live' : '') +
          (note.heard || isLive ? '' : ' unheard') +
          (replaying ? ' replaying' : '')
        }
      >
        <button
          class="play"
          disabled=${isLive}
          onClick=${onPlay}
          aria-label=${playing !== null ? 'Stop' : 'Play'}
        >
          <${Icon} name=${playing !== null ? 'pause' : 'play'} size=${14} />
        </button>
        <${Wave} bars=${bars} progress=${progress} />
        <span class="duration">${isLive ? 'Live' : formatDuration(note.duration)}</span>
      </div>
      <span class="note-meta">
        ${formatTime(note.time)}
        ${note.relayed && html` · <span title="Passed on by another member">relayed</span>`}
        ${note.self && html` · <${Delivery} note=${note} />`}
      </span>
    </div>
  </div>`
}

// A note's 48 bar heights, 0 to 1: from the backend's hex bytes, or the mock's
// arrays. Read straight into a typed array, no intermediate list.
function levels(note) {
  const out = new Float32Array(48)
  if (typeof note.wave === 'string') {
    for (let i = 0; i < 48; i++) out[i] = parseInt(note.wave.substr(i * 2, 2), 16) / 255
  } else if (note.waveform) {
    for (let i = 0; i < 48 && i < note.waveform.length; i++) out[i] = note.waveform[i]
  }
  return out
}

// One SVG with two paths, played and not yet, instead of 48 DOM nodes a note
function Wave({ bars, progress }) {
  const H = 28
  let played = ''
  let rest = ''
  for (let i = 0; i < bars.length; i++) {
    const h = Math.max(2, bars[i] * H)
    const bar = `M${i * 4 + 1} ${(H - h) / 2}v${h}`
    if (progress >= 0 && i / bars.length <= progress) played += bar
    else rest += bar
  }
  return html`<svg class="wave" viewBox=${`0 0 ${bars.length * 4} ${H}`} preserveAspectRatio="none">
    <path class="rest" d=${rest} />
    <path class="played" d=${played} />
  </svg>`
}

function padBars(bars) {
  const out = bars.slice(-48)
  while (out.length < 48) out.push(0.04)
  return out
}

function Delivery({ note }) {
  if (note.status === 'sending') return html`<span>Sending</span>`
  if (note.status === 'queued') {
    return html`<span class="queued"><${Icon} name="clock" size=${12} /> Waiting for a peer</span>`
  }
  return html`<span
    ><${Icon} name="checks" size=${12} />
    ${note.deliveredTo ? `Delivered to ${note.deliveredTo}` : 'Sent'}</span
  >`
}

// The radio face: the one rich object on the screen

function Dock({ channel, mic, live, say, demo }) {
  const [phase, setPhase] = useState('idle')
  const [level, setLevel] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const holding = useRef(false)
  const starting = useRef(null)
  const streaming = useRef(null)

  // The review scenario fakes a held key with a moving level
  useEffect(() => {
    if (!demo) return
    setPhase('recording')
    const startedAt = Date.now()
    const t = setInterval(() => {
      setElapsed(Date.now() - startedAt + 4200)
      setLevel(0.35 + Math.abs(Math.sin(Date.now() / 180)) * 0.5)
    }, 60)
    return () => clearInterval(t)
  }, [demo])

  const start = useCallback(async () => {
    if (holding.current || live) return
    if (mic === 'denied') {
      say('Turn on the microphone in System Settings to talk')
      return
    }
    holding.current = true
    stopPlayback()
    setPhase('recording')
    // With a streaming backend, slices go out live once the key has been held
    // long enough to count as a note; a quick tap sends nothing
    const stream = backend.talk ? { started: false, held: [], mime: null } : null
    streaming.current = stream
    const begin = Date.now()
    const ondata = stream
      ? (bytes, mime) => {
          stream.mime = mime
          stream.held.push(bytes)
          if (Date.now() - begin >= SHORTEST) flush(stream)
        }
      : null
    try {
      starting.current = recorder.start((l, ms) => {
        setLevel(l)
        setElapsed(ms)
      }, ondata)
      await starting.current
    } catch {
      holding.current = false
      setPhase('idle')
      backend.setMic('denied')
    }
  }, [live, mic])

  const stop = useCallback(async () => {
    if (!holding.current) return
    holding.current = false
    // Released before the microphone opened: wait for it, then stop
    await starting.current?.catch(() => {})
    const result = await recorder.stop()
    setLevel(0)
    setElapsed(0)
    if (!result || result.duration < SHORTEST) {
      setPhase('short')
      setTimeout(() => setPhase('idle'), 1400)
      return
    }
    const stream = streaming.current
    if (stream) {
      await result.sent
      flush(stream)
      if (stream.started) backend.talk.end(channel.id, result)
    } else {
      backend.sendNote(channel.id, result)
    }
    setPhase('idle')
  }, [channel.id])

  function flush(stream) {
    if (!stream.started && stream.held.length) {
      stream.started = true
      backend.talk.start(channel.id, stream.mime)
    }
    for (const bytes of stream.held.splice(0)) backend.talk.chunk(channel.id, bytes)
  }

  useEffect(() => {
    const down = (e) => {
      if (e.code !== 'Space' || e.repeat || e.target.closest?.('input, textarea, button')) return
      e.preventDefault()
      start()
    }
    const up = (e) => e.code === 'Space' && stop()
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [start, stop])

  let status = ledFor(channel)
  let readout = statusText(channel)
  if (mic === 'denied') readout = 'Microphone off'
  if (live) {
    status = 'live'
    readout = `${live.name.split(' ')[0]} is talking`
  }
  if (phase === 'recording') {
    status = 'recording'
    readout = formatClock(elapsed)
  }
  if (phase === 'short') readout = 'Hold the key a little longer'

  return html`<div class="dock">
    <${Radio}
      size="dock"
      status=${status}
      readout=${readout}
      level=${level}
      pressed=${phase === 'recording'}
      disabled=${mic === 'denied' || !!live}
      onDown=${start}
      onUp=${stop}
      hint=${
        mic === 'denied'
          ? null
          : phase === 'recording'
            ? 'Release to send'
            : live
              ? 'You can talk when they finish'
              : 'Hold Space or the key to talk'
      }
    />
  </div>`
}

function Radio({
  size,
  status = 'idle',
  readout,
  level = 0,
  pressed,
  disabled,
  onDown,
  onUp,
  hint
}) {
  const meter = Array.from({ length: 12 }, (_, i) => i / 12 < level)
  return html`<div class=${`radio radio-${size}` + (pressed ? ' pressed' : '')}>
    <div class="radio-antenna" />
    <div class="radio-face">
      <div class="radio-top">
        <div class="grille">${Array.from({ length: 5 }, () => html`<i />`)}</div>
        <div class="radio-led"><${Led} status=${status} /></div>
      </div>
      ${
        size !== 'hero' &&
        size !== 'small' &&
        html`<div class="readout">
          <span class="readout-text">${readout}</span>
          <span class="meter">${meter.map((on) => html`<i class=${on ? 'on' : ''} />`)}</span>
        </div>`
      }
      <button
        class=${'key' + (disabled ? ' off' : '')}
        disabled=${disabled}
        tabindex=${onDown ? 0 : -1}
        onPointerDown=${(e) => (e.currentTarget.setPointerCapture(e.pointerId), onDown && onDown())}
        onPointerUp=${() => onUp && onUp()}
        onPointerCancel=${() => onUp && onUp()}
        aria-label="Hold to talk"
        aria-pressed=${!!pressed}
      >
        ${size === 'dock' && html`<${Icon} name=${disabled && status !== 'live' ? 'micOff' : 'mic'} size=${22} />`}
      </button>
    </div>
    ${hint && html`<span class="radio-hint">${hint}</span>`}
  </div>`
}

function Led({ status }) {
  return html`<span class=${'led ' + status} aria-hidden="true" />`
}

function Avatar({ name, online, short, src }) {
  if (src) {
    return html`<img
      class=${'avatar photo' + (online === false ? ' away' : '')}
      src=${src}
      alt=""
      title=${name}
    />`
  }
  const initials = (short ? name.slice(0, 1) : name)
    .split(' ')
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
  const hue = [...name].reduce((h, c) => h + c.charCodeAt(0), 0) % 6
  return html`<span class=${'avatar tone-' + hue + (online === false ? ' away' : '')} title=${name}>
    ${initials}
  </span>`
}

// Sheets

function Sheet({ kind, state, close, say }) {
  const active = state.channels.find((c) => c.id === state.activeId)
  return html`<div class="scrim" onPointerDown=${(e) => e.target === e.currentTarget && close()}>
    <div class="sheet glass" role="dialog">
      <button class="icon-btn sheet-close" onClick=${close} aria-label="Close">
        <${Icon} name="x" />
      </button>
      ${kind === 'create' && html`<${CreateSheet} close=${close} say=${say} />`}
      ${kind === 'join' && html`<${JoinSheet} close=${close} />`}
      ${kind === 'info' && active && html`<${InfoSheet} channel=${active} close=${close} say=${say} state=${state} />`}
      ${kind === 'settings' && html`<${SettingsSheet} state=${state} close=${close} />`}
    </div>
  </div>`
}

function CreateSheet({ close, say }) {
  const [name, setName] = useState('')
  const [phase, setPhase] = useState('form')
  const [channel, setChannel] = useState(null)

  async function create(e) {
    e.preventDefault()
    setPhase('creating')
    setChannel(await backend.createChannel(name.trim()))
    setPhase('done')
  }

  if (phase === 'done') {
    return html`<div class="sheet-body">
      <h2>${channel.name} is ready</h2>
      <p>Send this invite to your crew. Anyone with it can join and hear the channel.</p>
      <${InviteCode} code=${channel.invite} say=${say} />
      <div class="actions end"><button class="btn primary" onClick=${close}>Done</button></div>
    </div>`
  }

  return html`<form class="sheet-body" onSubmit=${create}>
    <h2>New channel</h2>
    <label class="field">
      <span>Channel name</span>
      <input
        value=${name}
        onInput=${(e) => setName(e.target.value)}
        placeholder="Site crew"
        maxlength="40"
        autofocus
        disabled=${phase === 'creating'}
      />
    </label>
    <div class="actions end">
      <button type="button" class="btn ghost" onClick=${close}>Cancel</button>
      <button class="btn primary" disabled=${!name.trim() || phase === 'creating'}>
        ${phase === 'creating' ? html`<span class="spinner" /> Creating` : 'Create channel'}
      </button>
    </div>
  </form>`
}

function JoinSheet({ close }) {
  const [code, setCode] = useState('')
  const [phase, setPhase] = useState('form')
  const [error, setError] = useState(null)

  async function join(e) {
    e.preventDefault()
    setError(null)
    setPhase('joining')
    try {
      await backend.joinChannel(code.replace(/\s/g, ''))
      close()
    } catch (err) {
      setError(err.message)
      setPhase('form')
    }
  }

  async function paste() {
    setCode((await readClipboard()).trim())
    setError(null)
  }

  return html`<form class="sheet-body" onSubmit=${join}>
    <h2>Join a channel</h2>
    <label class=${'field' + (error ? ' invalid' : '')}>
      <span>Invite</span>
      <div class="input-row">
        <input
          class="mono"
          value=${code}
          onInput=${(e) => (setCode(e.target.value.trim()), setError(null))}
          spellcheck="false"
          autofocus
          disabled=${phase === 'joining'}
        />
        <button type="button" class="btn" onClick=${paste}><${Icon} name="paste" /> Paste</button>
      </div>
      ${error && html`<em class="field-error">${error}</em>`}
    </label>
    <div class="actions end">
      <button type="button" class="btn ghost" onClick=${close}>Cancel</button>
      <button class="btn primary" disabled=${!code || phase === 'joining'}>
        ${phase === 'joining' ? html`<span class="spinner" /> Checking invite` : 'Join'}
      </button>
    </div>
  </form>`
}

function InviteCode({ code, say, label = 'Copy invite' }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    await writeClipboard(code)
    setCopied(true)
    say('Invite copied')
    setTimeout(() => setCopied(false), 1600)
  }
  return html`<div class="invite">
    <code
      >${(code.startsWith('carry-') ? 'carry- ' + code.slice(6) : code).match(/.{1,4}/g).join(' ')}</code
    >
    <button class="btn" onClick=${copy}>
      <${Icon} name=${copied ? 'check' : 'copy'} /> ${copied ? 'Copied' : label}
    </button>
  </div>`
}

function InfoSheet({ channel, close, say, state }) {
  const [leaving, setLeaving] = useState(false)
  return html`<div class="sheet-body">
    <h2>${channel.name}</h2>
    <span class="bar-status"><${Led} status=${ledFor(channel)} /> ${statusText(channel)}</span>
    <div class="group">
      <div class="group-label">${channel.courier ? 'Carry invite' : 'Invite'}</div>
      <${InviteCode} code=${channel.invite} say=${say} />
    </div>
    ${
      channel.carry &&
      html`<div class="group">
        <div class="group-label">Carry invite · relays this channel, can't listen</div>
        <${InviteCode} code=${channel.carry} say=${say} label="Copy carry invite" />
      </div>`
    }
    <div class="group">
      <div class="group-label">Members</div>
      <ul class="members">
        <li>
          <${Avatar} name="You" src=${state.profile && state.profile.avatar} /><span>You</span
          ><span class="muted">This Mac</span>
        </li>
        ${channel.members.map(
          (m) =>
            html`<li>
              <${Avatar} name=${m.name} online=${m.online} src=${m.avatar} />
              <span>${m.name}</span>
              <span class="muted"
                ><${Led} status=${m.online ? 'live' : 'offline'} />
                ${m.online ? 'In reach' : 'Away'}</span
              >
            </li>`
        )}
        ${channel.members.length === 0 && html`<li class="muted">Nobody else has joined yet</li>`}
      </ul>
    </div>
    <div class="actions between">
      ${
        leaving
          ? html`<span class="confirm">Leave and delete this channel's notes from this Mac?</span>
              <span class="actions">
                <button class="btn ghost" onClick=${() => setLeaving(false)}>Keep</button>
                <button
                  class="btn danger"
                  onClick=${() => (backend.leaveChannel(channel.id), close())}
                >
                  Leave
                </button>
              </span>`
          : html`<button class="btn ghost danger-text" onClick=${() => setLeaving(true)}>
                <${Icon} name="leave" /> Leave channel
              </button>
              <button class="btn primary" onClick=${close}>Done</button>`
      }
    </div>
  </div>`
}

function SettingsSheet({ state, close }) {
  const [name, setName] = useState(state.profile.name)
  const notes = state.channels.reduce((n, c) => n + c.notes.length, 0)
  return html`<form
    class="sheet-body"
    onSubmit=${(e) => (e.preventDefault(), backend.rename(name.trim()), close())}
  >
    <h2>Settings</h2>
    <div class="photo-row">
      <${Avatar} name=${state.profile.name} src=${state.profile.avatar} />
      <label class="btn small">
        ${state.profile.avatar ? 'Change photo' : 'Add photo'}
        <input type="file" accept="image/*" hidden onChange=${pickPhoto} />
      </label>
    </div>
    <label class="field">
      <span>Your name</span>
      <input value=${name} onInput=${(e) => setName(e.target.value)} maxlength="40" />
    </label>
    <dl class="facts">
      <dt>Microphone</dt>
      <dd>${state.mic === 'denied' ? 'Off in System Settings' : 'On while you hold the key'}</dd>
      <dt>Notes kept for relaying</dt>
      <dd class="mono">${notes} across ${state.channels.length} channels</dd>
      ${
        state.network &&
        html`<dt>Network</dt>
          <dd>
            ${
              state.network.firewalled
                ? state.network.randomized
                  ? 'Behind a strict NAT, holepunching may fail'
                  : 'Behind a firewall, reached by holepunching'
                : 'Reachable directly'
            }
          </dd>
          <dt>Connections</dt>
          <dd class="mono">${state.network.connections}</dd>`
      }
      <dt>Version</dt>
      <dd class="mono">${window.bridge?.pkg?.().version || '0.1.0'}</dd>
    </dl>
    ${
      state.network &&
      state.network.local &&
      html`<div class="local-net">
        <div>
          <strong>Local network</strong>
          <span class="muted">
            ${
              state.network.local.role === 'host'
                ? `Hosting on ${state.network.local.host} · ${state.network.local.connections} connected`
                : state.network.local.role === 'member'
                  ? `Joined ${state.network.local.host} · ${state.network.local.connections} connected`
                  : 'For crews on one Wi-Fi or hotspot with no internet'
            }
          </span>
        </div>
        ${
          state.network.local.role === 'host'
            ? html`<button type="button" class="btn small" onClick=${() => backend.localStop()}>
                Stop
              </button>`
            : state.network.local.role === null &&
              html`<button type="button" class="btn small" onClick=${() => backend.localHost()}>
                Host
              </button>`
        }
      </div>`
    }
    <div class="actions end">
      <button type="button" class="btn ghost" onClick=${close}>Cancel</button>
      <button class="btn primary" disabled=${!name.trim()}>Save</button>
    </div>
  </form>`
}

// The photo is shrunk to 128px before it goes into the profile Hyperdrive
async function pickPhoto(e) {
  const file = e.target.files && e.target.files[0]
  if (!file || !backend.setAvatar) return
  const bitmap = await window.createImageBitmap(file)
  const size = 128
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const scale = Math.max(size / bitmap.width, size / bitmap.height)
  const w = bitmap.width * scale
  const h = bitmap.height * scale
  canvas.getContext('2d').drawImage(bitmap, (size - w) / 2, (size - h) / 2, w, h)
  const url = canvas.toDataURL('image/jpeg', 0.8)
  backend.setAvatar(url.slice(url.indexOf(',') + 1))
}

function DevPanel({ close }) {
  return html`<div class="dev glass">
    <div class="dev-head">
      <span>States</span>
      <button class="icon-btn" onClick=${close}><${Icon} name="x" /></button>
    </div>
    ${SCENARIOS.map(
      ([id, label]) =>
        html`<button class="dev-row" onClick=${() => backend.scenario(id)}>${label}</button>`
    )}
  </div>`
}

// Electron's clipboard works whether or not the window has focus
function writeClipboard(text) {
  return window.bridge?.writeClipboard
    ? window.bridge.writeClipboard(text)
    : navigator.clipboard.writeText(text)
}

function readClipboard() {
  return window.bridge?.readClipboard
    ? window.bridge.readClipboard()
    : navigator.clipboard.readText()
}

function formatDuration(ms) {
  const s = Math.max(1, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function formatClock(ms) {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}.${Math.floor((ms % 1000) / 100)}`
}

function formatTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

// Screens the review capture walks through (see captureStates in electron/main.js)
const click = (sel, after = 300) =>
  `setTimeout(() => document.querySelector(${JSON.stringify(sel)})?.click(), ${after})`
const s = (id) => `window.__mock.scenario('${id}')`
window.__mock = backend
window.__captures = [
  ['01-boot', s('loading'), 400],
  ['02-onboarding-intro', s('first-run'), 600],
  ['03-onboarding-name', click('.step .btn.primary', 0), 500],
  [
    '04-onboarding-mic',
    `(${setInput})('.step input','Daniel');` + click('.step .btn.primary', 100),
    600
  ],
  ['05-no-channels', s('no-channels'), 600],
  ['06-channel-live', s('channel-live'), 800],
  ['07-peer-talking', s('peer-talking'), 3200],
  ['08-channel-empty', s('channel-empty'), 600],
  ['09-channel-searching', s('channel-searching'), 600],
  ['10-channel-offline', s('channel-offline'), 600],
  ['11-mic-denied', s('mic-denied'), 600],
  ['11b-recording', s('recording'), 900],
  ['12-sheet-create', s('channel-live') + ';' + click('.side-action'), 900],
  [
    '13-sheet-join-error',
    s('channel-live') +
      ';' +
      click('.side-action:nth-child(2)') +
      `;setTimeout(()=>{(${setInput})('.sheet input','not-a-real-invite');setTimeout(()=>document.querySelector('.sheet form').requestSubmit(),50)},600)`,
    1800
  ],
  ['14-sheet-info', s('channel-live') + ';' + click('[title="Channel info"]'), 900],
  ['15-sheet-settings', s('channel-live') + ';' + click('.profile'), 900],
  ['15b-replay', s('channel-live') + ';' + click('[title="Replay the conversation"]', 400), 3000],
  ['16-update-ready', s('update-ready'), 600],
  ['17-crashed', s('crashed'), 600]
]

function setInput(sel, value) {
  const el = document.querySelector(sel)
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  set.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

render(html`<${App} />`, document.getElementById('app'))
