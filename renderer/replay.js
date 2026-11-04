// Replay: a channel's notes stitched into one continuous track, oldest first,
// with a short pause between speakers. Built with Web Audio: each note is
// decoded (AAC from the Mac, M4A from the iPad, or the mock's murmur) and laid
// into one AudioBuffer, so it plays as a single track and exports as one file.

const RATE = 48000
const GAP = 0.4 // seconds of silence between notes

let context = null
const ctx = () => (context ??= new window.AudioContext({ sampleRate: RATE }))

// `load(note)` returns a URL for the note's audio, or null for the mock
export async function buildTrack(notes, load, onprogress = () => {}) {
  const decoded = []
  for (let i = 0; i < notes.length; i++) {
    const note = notes[i]
    let buffer = null
    try {
      const url = load ? await load(note) : null
      buffer = url
        ? await ctx().decodeAudioData(await (await fetch(url)).arrayBuffer())
        : murmur(note)
    } catch {
      buffer = null // a note this device can't decode is skipped, not fatal
    }
    if (buffer) decoded.push({ note, buffer })
    onprogress((i + 1) / notes.length)
  }

  const seconds = decoded.reduce((s, d) => s + d.buffer.duration + GAP, 0)
  const track = ctx().createBuffer(1, Math.max(1, Math.ceil(seconds * RATE)), RATE)
  const out = track.getChannelData(0)
  const marks = [] // where each note starts in the track, for "who's talking"
  let at = 0
  for (const { note, buffer } of decoded) {
    marks.push({ id: note.id, name: note.self ? 'You' : note.name, start: at / RATE })
    mixInto(out, at, buffer)
    at += Math.round((buffer.duration + GAP) * RATE)
  }
  return { buffer: track, marks, skipped: notes.length - decoded.length }
}

// Down-mix any channel count and sample rate into the mono track
function mixInto(out, at, buffer) {
  const ratio = buffer.sampleRate / RATE
  const length = Math.floor(buffer.length / ratio)
  const channels = []
  for (let c = 0; c < buffer.numberOfChannels; c++) channels.push(buffer.getChannelData(c))
  for (let i = 0; i < length && at + i < out.length; i++) {
    const src = Math.floor(i * ratio)
    let v = 0
    for (const data of channels) v += data[src]
    out[at + i] = v / channels.length
  }
}

// The mock's peers have no audio: a soft tone shaped by their waveform
function murmur(note) {
  const seconds = Math.max(0.5, note.duration / 1000)
  const buffer = ctx().createBuffer(1, Math.ceil(seconds * RATE), RATE)
  const data = buffer.getChannelData(0)
  const bars = note.waveform && note.waveform.length ? note.waveform : [0.3]
  for (let i = 0; i < data.length; i++) {
    const level = bars[Math.floor((i / data.length) * bars.length)] || 0
    data[i] = Math.sin((2 * Math.PI * (140 + level * 80) * i) / RATE) * level * 0.15
  }
  return buffer
}

// Plays the track and reports the position; returns a handle to stop it
export function playTrack(track, onprogress) {
  const c = ctx()
  const source = c.createBufferSource()
  source.buffer = track.buffer
  source.connect(c.destination)
  const startedAt = c.currentTime
  let frame = 0
  const tick = () => {
    const t = c.currentTime - startedAt
    let current = track.marks[0]
    for (const m of track.marks) if (m.start <= t) current = m
    onprogress(Math.min(1, t / track.buffer.duration), current, t)
    frame = requestAnimationFrame(tick)
  }
  const done = new Promise((resolve) => (source.onended = resolve)).then(() =>
    cancelAnimationFrame(frame)
  )
  c.resume().then(() => {
    source.start()
    tick()
  })
  return {
    done,
    stop() {
      cancelAnimationFrame(frame)
      try {
        source.stop()
      } catch {} // not started yet
    }
  }
}

// 16-bit PCM WAV: plays everywhere, needs no encoder
export function toWav(buffer) {
  const data = buffer.getChannelData(0)
  const bytes = new DataView(new ArrayBuffer(44 + data.length * 2))
  const text = (at, s) => [...s].forEach((ch, i) => bytes.setUint8(at + i, ch.charCodeAt(0)))
  text(0, 'RIFF')
  bytes.setUint32(4, 36 + data.length * 2, true)
  text(8, 'WAVEfmt ')
  bytes.setUint32(16, 16, true)
  bytes.setUint16(20, 1, true) // PCM
  bytes.setUint16(22, 1, true) // mono
  bytes.setUint32(24, buffer.sampleRate, true)
  bytes.setUint32(28, buffer.sampleRate * 2, true)
  bytes.setUint16(32, 2, true)
  bytes.setUint16(34, 16, true)
  text(36, 'data')
  bytes.setUint32(40, data.length * 2, true)
  for (let i = 0; i < data.length; i++) {
    const v = Math.max(-1, Math.min(1, data[i]))
    bytes.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true)
  }
  return new Blob([bytes.buffer], { type: 'audio/wav' })
}

export function formatClock(seconds) {
  const s = Math.floor(seconds)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}
