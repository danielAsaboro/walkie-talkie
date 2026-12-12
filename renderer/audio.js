import { fromBase64 } from './bytes.js'

// The fallback format: Chromium's MediaRecorder emits no MP4 slices while
// recording, which a streaming note depends on, so Opus in WebM
const MIME = ['audio/webm;codecs=opus', 'audio/mp4'].find((type) =>
  window.MediaRecorder.isTypeSupported(type)
)

let context = null
function audioContext() {
  if (context === null) context = new window.AudioContext()
  return context
}

export async function requestMicrophone() {
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    for (const track of stream.getTracks()) track.stop()
    return 'granted'
  } catch {
    return 'denied'
  }
}

// Records while the talk key is held. Reports the input level as it goes and
// returns the note's waveform (48 bars) when it stops.
// Records while the talk key is held. Reports the input level as it goes,
// hands each ~250ms of encoded audio to `ondata(bytes, mime)` in order, and
// returns the note's waveform (48 bars) when it stops.
//
// Notes are AAC in ADTS frames, encoded with WebCodecs, because every device
// can play AAC: Chromium (live through MediaSource, or as a file) and iPadOS.
// Where WebCodecs can't encode AAC, it falls back to MediaRecorder and Opus.
export class Recorder {
  constructor() {
    this.stream = null
    this.session = null
  }

  async start(onlevel, ondata = null) {
    if (this.session) return
    if (this.stream === null) {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      })
    }

    const session = {
      startedAt: Date.now(),
      samples: [],
      chunks: [],
      frame: 0,
      sending: Promise.resolve(),
      stop: null
    }
    this.session = session

    // Input level for the meter and the waveform
    const ctx = audioContext()
    const source = ctx.createMediaStreamSource(this.stream)
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    source.connect(analyser)
    const buffer = new Uint8Array(analyser.fftSize)
    const tick = () => {
      analyser.getByteTimeDomainData(buffer)
      let sum = 0
      for (const v of buffer) sum += ((v - 128) / 128) ** 2
      const level = Math.min(1, Math.sqrt(sum / buffer.length) * 4)
      session.samples.push(level)
      onlevel(level, Date.now() - session.startedAt)
      session.frame = requestAnimationFrame(tick)
    }
    tick()

    const emit = (bytes, mime) => {
      session.chunks.push(bytes)
      if (ondata) session.sending = session.sending.then(() => ondata(bytes, mime))
    }

    if (await canEncodeAac()) startAac(this.stream, session, emit)
    else startMediaRecorder(this.stream, session, emit)
  }

  async stop() {
    const session = this.session
    if (session === null) return null
    this.session = null
    cancelAnimationFrame(session.frame)
    const duration = Date.now() - session.startedAt
    const mime = await session.stop()
    const blob = new Blob(session.chunks, { type: mime })
    return {
      sent: session.sending,
      duration,
      waveform: bucket(session.samples, 48),
      url: URL.createObjectURL(blob),
      mime
    }
  }
}

const AAC = { codec: 'mp4a.40.2', bitrate: 48000, aac: { format: 'adts' } }
let aacSupport = null

function canEncodeAac() {
  if (aacSupport) return aacSupport
  aacSupport =
    typeof window.AudioEncoder === 'undefined' ||
    typeof window.MediaStreamTrackProcessor === 'undefined'
      ? Promise.resolve(false)
      : window.AudioEncoder.isConfigSupported({ ...AAC, sampleRate: 48000, numberOfChannels: 1 })
          .then((r) => r.supported)
          .catch(() => false)
  return aacSupport
}

function startAac(stream, session, emit) {
  const track = stream.getAudioTracks()[0].clone()
  const reader = new window.MediaStreamTrackProcessor({ track }).readable.getReader()
  let pending = []
  let encoder = null

  const flush = () => {
    if (pending.length === 0) return
    const total = pending.reduce((n, b) => n + b.byteLength, 0)
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const b of pending) {
      bytes.set(b, offset)
      offset += b.byteLength
    }
    pending = []
    emit(bytes, 'audio/aac')
  }
  const timer = setInterval(flush, 250)

  const reading = (async () => {
    while (true) {
      const { value: frame, done } = await reader.read()
      if (done) break
      if (encoder === null) {
        // Configure from the first frame so the rate and channels match the mic
        encoder = new window.AudioEncoder({
          output: (chunk) => {
            const bytes = new Uint8Array(chunk.byteLength)
            chunk.copyTo(bytes)
            pending.push(bytes)
          },
          error: (err) => console.error('[recorder]', err)
        })
        encoder.configure({
          ...AAC,
          sampleRate: frame.sampleRate,
          numberOfChannels: frame.numberOfChannels
        })
      }
      encoder.encode(frame)
      frame.close()
    }
  })()

  session.stop = async () => {
    await reader.cancel()
    await reading
    track.stop()
    if (encoder) {
      await encoder.flush()
      encoder.close()
    }
    clearInterval(timer)
    flush()
    return 'audio/aac'
  }
}

function startMediaRecorder(stream, session, emit) {
  const recorder = new window.MediaRecorder(stream, { mimeType: MIME, audioBitsPerSecond: 32000 })
  const mime = recorder.mimeType || MIME
  recorder.ondataavailable = async (e) => {
    if (e.data.size > 0) emit(new Uint8Array(await e.data.arrayBuffer()), mime)
  }
  recorder.start(250)

  session.stop = () =>
    new Promise((resolve) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        resolve(mime)
      }
      recorder.onstop = finish
      // Chromium can drop the stop event when the window is hidden; don't hang
      setTimeout(finish, 1500)
      if (recorder.state !== 'inactive') recorder.stop()
      else finish()
    })
}

function bucket(samples, n) {
  if (samples.length === 0) return new Array(n).fill(0.08)
  const out = []
  for (let i = 0; i < n; i++) {
    const from = Math.floor((i / n) * samples.length)
    const to = Math.max(from + 1, Math.floor(((i + 1) / n) * samples.length))
    let peak = 0
    for (let j = from; j < to && j < samples.length; j++) peak = Math.max(peak, samples[j])
    out.push(Math.max(0.08, Math.round(peak * 100) / 100))
  }
  return out
}

// Plays a note and reports progress from 0 to 1. Notes recorded here have a
// real URL; the mock's peers are voiced by a soft synthesised murmur that
// follows their waveform.
// `load` fetches the note's audio from the backend when it has no URL yet
export function playNote(note, onprogress, load = null) {
  if (note.url) return playUrl(note.url, onprogress)
  if (!load) return playMurmur(note, onprogress)
  let inner = null
  let stopped = false
  // Stop ends the note even while its audio is still loading from peers
  let cancel
  const cancelled = new Promise((resolve) => (cancel = resolve))
  const done = load().then((url) => {
    if (stopped) return
    inner = playUrl(url, onprogress)
    return inner.done
  })
  return {
    done: Promise.race([done.catch(() => {}), cancelled]),
    stop() {
      stopped = true
      if (inner) inner.stop()
      cancel()
    }
  }
}

function playUrl(url, onprogress) {
  const audio = new Audio(url)
  let frame = 0
  const done = new Promise((resolve) => {
    audio.onended = resolve
    audio.onerror = resolve
  })
  const tick = () => {
    if (audio.duration && isFinite(audio.duration)) onprogress(audio.currentTime / audio.duration)
    frame = requestAnimationFrame(tick)
  }
  audio.play().then(tick, () => {})
  return {
    done: done.then(() => cancelAnimationFrame(frame)),
    stop() {
      audio.pause()
      cancelAnimationFrame(frame)
      audio.onended?.()
    }
  }
}

function playMurmur(note, onprogress) {
  const ctx = audioContext()
  const seconds = note.duration / 1000
  const start = ctx.currentTime + 0.05
  const gain = ctx.createGain()
  const filter = ctx.createBiquadFilter()
  const osc = ctx.createOscillator()
  filter.type = 'bandpass'
  filter.frequency.value = 900
  filter.Q.value = 1.2
  osc.type = 'sawtooth'
  osc.frequency.value = 140
  osc.connect(filter).connect(gain).connect(ctx.destination)

  const bars = note.waveform.length ? note.waveform : [0.3]
  gain.gain.setValueAtTime(0, start)
  bars.forEach((v, i) => {
    const t = start + (i / bars.length) * seconds
    gain.gain.linearRampToValueAtTime(v * 0.08, t)
    osc.frequency.linearRampToValueAtTime(120 + v * 80, t)
    filter.frequency.linearRampToValueAtTime(700 + v * 900, t)
  })
  gain.gain.linearRampToValueAtTime(0, start + seconds)
  osc.start(start)
  osc.stop(start + seconds + 0.05)

  let frame = 0
  const tick = () => {
    onprogress(Math.min(1, (ctx.currentTime - start) / seconds))
    frame = requestAnimationFrame(tick)
  }
  tick()
  const done = new Promise((resolve) => (osc.onended = resolve))
  return {
    done: done.then(() => cancelAnimationFrame(frame)),
    stop() {
      osc.stop()
    }
  }
}

// Plays a note while it is still being recorded, by feeding each chunk into a
// MediaSource as it arrives from the network
export class LivePlayer {
  constructor() {
    this.notes = new Map()
  }

  start(note) {
    const type = note.mime.includes('codecs')
      ? note.mime
      : note.mime === 'audio/mp4'
        ? 'audio/mp4; codecs="mp4a.40.2"'
        : note.mime
    if (!window.MediaSource || !window.MediaSource.isTypeSupported(type)) return
    const source = new window.MediaSource()
    const audio = new Audio(URL.createObjectURL(source))
    const live = { source, audio, buffer: null, queue: [], ended: false }

    source.addEventListener('sourceopen', () => {
      live.buffer = source.addSourceBuffer(type)
      live.buffer.addEventListener('updateend', () => this._flush(live))
      this._flush(live)
    })
    audio.addEventListener('ended', () => URL.revokeObjectURL(audio.src))
    audio.play().catch(() => {})
    this.notes.set(note.id, live)
  }

  push(id, data) {
    const live = this.notes.get(id)
    if (!live) return
    live.queue.push(fromBase64(data))
    this._flush(live)
  }

  end(id) {
    const live = this.notes.get(id)
    if (!live) return
    live.ended = true
    this.notes.delete(id)
    this._flush(live)
  }

  _flush(live) {
    if (live.buffer === null || live.buffer.updating) return
    if (live.queue.length > 0) {
      try {
        live.buffer.appendBuffer(live.queue.shift())
      } catch {
        live.queue = []
      }
      return
    }
    if (live.ended && live.source.readyState === 'open') live.source.endOfStream()
  }
}
