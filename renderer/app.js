import {
  html,
  render,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState
} from '../node_modules/htm/preact/standalone.module.js'
import { send, subscribe, applyUpdate } from './worker.js'
import { Recorder, LivePlayer, playBytes } from './audio.js'

const recorder = new Recorder()
const livePlayer = new LivePlayer()

const initial = {
  loaded: false,
  name: null,
  room: null,
  live: {},
  error: null,
  update: null,
  crashed: false
}

function reducer(state, message) {
  switch (message.type) {
    case 'state':
      return {
        ...state,
        loaded: true,
        name: message.name,
        room: message.room && {
          ...message.room,
          members: Object.fromEntries(message.room.members.map((m) => [m.key, m]))
        }
      }
    case 'peers':
      return state.room ? { ...state, room: { ...state.room, peers: message.peers } } : state
    case 'member':
      if (!state.room) return state
      return {
        ...state,
        room: {
          ...state.room,
          members: { ...state.room.members, [message.member.key]: message.member }
        }
      }
    case 'note': {
      if (!state.room) return state
      const notes = state.room.notes.filter((n) => n.id !== message.note.id)
      notes.push(message.note)
      notes.sort((a, b) => a.time - b.time)
      return { ...state, room: { ...state.room, notes } }
    }
    case 'live-start':
      return { ...state, live: { ...state.live, [message.note.id]: message.note } }
    case 'live-end': {
      const live = { ...state.live }
      delete live[message.id]
      return { ...state, live }
    }
    case 'error':
      return { ...state, error: message.message }
    case 'dismiss':
      return { ...state, error: null }
    case 'updating':
    case 'updated':
      return { ...state, update: message.type }
    case 'exit':
      return { ...state, crashed: true }
    default:
      return state
  }
}

// Audio is too big for the reducer, so it goes straight to the players.
const pendingAudio = new Map()

function onAudioMessage(message) {
  if (message.type === 'live-start') livePlayer.start(message.note)
  if (message.type === 'live-chunk') livePlayer.push(message.id, message.data)
  if (message.type === 'live-end') livePlayer.end(message.id)
  if (message.type === 'arrived') autoplay(message.note)
  if (message.type === 'audio') {
    const resolve = pendingAudio.get(message.id)
    pendingAudio.delete(message.id)
    if (resolve) resolve(message)
  }
}

// A note that landed whole (from the iPad) plays the moment it arrives
let autoplaying = Promise.resolve()
function autoplay(note) {
  autoplaying = autoplaying
    .then(async () => {
      const { mime, data } = await fetchAudio(note.id)
      await playBytes(mime, data)
      send({ type: 'heard', id: note.id })
    })
    .catch((err) => console.error(err))
}

function fetchAudio(id) {
  return new Promise((resolve) => {
    pendingAudio.set(id, resolve)
    send({ type: 'play', id })
  })
}

function App() {
  const [state, dispatch] = useReducer(reducer, initial)

  useEffect(() => {
    const off = subscribe((message) => {
      onAudioMessage(message)
      dispatch(message)
    })
    send({ type: 'hello' })
    return off
  }, [])

  if (state.crashed) return html`<${Notice} text="The P2P worker stopped. Restart the app." />`
  if (!state.loaded) return null

  return html`
    ${
      state.error &&
      html`<button class="toast" onClick=${() => dispatch({ type: 'dismiss' })}>
        ${state.error}
      </button>`
    }
    ${
      state.update === 'updated' &&
      html`<button class="toast" onClick=${applyUpdate}>Update ready. Restart</button>`
    }
    ${
      state.name === null || state.room === null
        ? html`<${Lobby} name=${state.name} />`
        : html`<${Channel} name=${state.name} room=${state.room} live=${state.live} />`
    }
  `
}

function Notice({ text }) {
  return html`<div class="center"><p>${text}</p></div>`
}

function Lobby({ name }) {
  const [draft, setDraft] = useState(name || '')
  const [invite, setInvite] = useState('')
  const ready = draft.trim().length > 0

  async function enter(message) {
    if (draft.trim() !== name) await send({ type: 'set-name', name: draft.trim() })
    send(message)
  }

  return html`
    <form class="lobby" onSubmit=${(e) => e.preventDefault()}>
      <h1>Walkie Talkie</h1>
      <label>
        Your name
        <input value=${draft} onInput=${(e) => setDraft(e.target.value)} maxlength="40" autofocus />
      </label>
      <button disabled=${!ready} onClick=${() => enter({ type: 'create-room' })}>
        New channel
      </button>
      <div class="divider">or</div>
      <label>
        Invite
        <input
          value=${invite}
          onInput=${(e) => setInvite(e.target.value.trim())}
          spellcheck="false"
        />
      </label>
      <button
        class="secondary"
        disabled=${!ready || invite.length === 0}
        onClick=${() => enter({ type: 'join-room', invite })}
      >
        Join
      </button>
    </form>
  `
}

function Channel({ room, live }) {
  const [copied, setCopied] = useState(false)
  const talkers = Object.values(live)
  const unheard = room.notes.filter((n) => n.ended && !n.heard)

  async function copy() {
    await navigator.clipboard.writeText(room.invite)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  return html`
    <header>
      <span class=${'status ' + (room.peers > 0 ? 'online' : 'offline')}>
        ${room.peers > 0 ? `${room.peers} connected` : 'Offline'}
      </span>
      <div class="actions">
        <button class="ghost" onClick=${copy}>${copied ? 'Copied' : 'Copy invite'}</button>
        <button class="ghost" onClick=${() => send({ type: 'leave-room' })}>Leave</button>
      </div>
    </header>
    <${Notes} room=${room} unheard=${unheard} />
    <footer>
      <div class="live">
        ${talkers.map((n) => html`<span key=${n.id}>${n.name} is talking</span>`)}
      </div>
      <${TalkButton} />
    </footer>
  `
}

function Notes({ room, unheard }) {
  const [playing, setPlaying] = useState(null)
  const list = useRef(null)
  const count = room.notes.length

  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight
  }, [count])

  const play = useCallback(async (note) => {
    setPlaying(note.id)
    try {
      const { mime, data } = await fetchAudio(note.id)
      await playBytes(mime, data)
      send({ type: 'heard', id: note.id })
    } finally {
      setPlaying(null)
    }
  }, [])

  async function playUnheard() {
    for (const note of unheard) await play(note)
  }

  if (count === 0) return html`<div class="notes empty"><p>No messages yet</p></div>`

  return html`
    <ol class="notes" ref=${list}>
      ${room.notes.map((note) => {
        const name = note.self ? 'You' : room.members[note.from]?.name || note.name || 'Unknown'
        return html`
          <li key=${note.id} class=${note.self ? 'mine' : ''}>
            <button
              class=${'note' + (note.heard ? '' : ' unheard')}
              disabled=${!note.ended || playing !== null}
              onClick=${() => play(note)}
            >
              <span class="who">${name}</span>
              <span class="meta">
                ${
                  playing === note.id
                    ? 'Playing'
                    : note.ended
                      ? formatDuration(note.duration)
                      : 'Recording'
                }
                · ${formatTime(note.time)}
              </span>
            </button>
          </li>
        `
      })}
    </ol>
    ${
      unheard.length > 0 &&
      html`<button class="catch-up" disabled=${playing !== null} onClick=${playUnheard}>
        Play ${unheard.length} missed
      </button>`
    }
  `
}

function TalkButton() {
  const [talking, setTalking] = useState(false)
  const [denied, setDenied] = useState(false)

  const start = useCallback(async () => {
    setTalking(true)
    try {
      await recorder.start()
    } catch {
      setDenied(true)
      setTalking(false)
    }
  }, [])

  const stop = useCallback(() => {
    recorder.stop()
    setTalking(false)
  }, [])

  // Hold space to talk, like the button
  useEffect(() => {
    function down(e) {
      if (e.code !== 'Space' || e.repeat || e.target.tagName === 'INPUT') return
      e.preventDefault()
      start()
    }
    function up(e) {
      if (e.code === 'Space') stop()
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
    }
  }, [start, stop])

  if (denied) return html`<p class="denied">Allow microphone access in System Settings</p>`

  return html`
    <button
      class=${'talk' + (talking ? ' talking' : '')}
      onPointerDown=${start}
      onPointerUp=${stop}
      onPointerLeave=${() => talking && stop()}
      onPointerCancel=${stop}
      aria-pressed=${talking}
    >
      ${talking ? 'Release to send' : 'Hold to talk'}
    </button>
  `
}

function formatDuration(ms) {
  const s = Math.max(1, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function formatTime(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

render(html`<${App} />`, document.getElementById('app'))
