// AAC in MP4 first: the iPad can play it, and it cannot play WebM.
const MIME = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus'].find((type) =>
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
export class Recorder {
  constructor() {
    this.stream = null
    this.recorder = null
    this.analyser = null
    this.samples = []
    this.chunks = []
    this.startedAt = 0
    this.frame = 0
  }

  async start(onlevel) {
    if (this.recorder) return
    if (this.stream === null) {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      })
    }

    const ctx = audioContext()
    const source = ctx.createMediaStreamSource(this.stream)
    this.analyser = ctx.createAnalyser()
    this.analyser.fftSize = 512
    source.connect(this.analyser)
    const buffer = new Uint8Array(this.analyser.fftSize)

    const tick = () => {
      this.analyser.getByteTimeDomainData(buffer)
      let sum = 0
      for (const v of buffer) sum += ((v - 128) / 128) ** 2
      const level = Math.min(1, Math.sqrt(sum / buffer.length) * 4)
      this.samples.push(level)
      onlevel(level, Date.now() - this.startedAt)
      this.frame = requestAnimationFrame(tick)
    }

    this.samples = []
    this.chunks = []
    this.recorder = new window.MediaRecorder(this.stream, {
      mimeType: MIME,
      audioBitsPerSecond: 32000
    })
    this.recorder.ondataavailable = (e) => e.data.size > 0 && this.chunks.push(e.data)
    this.startedAt = Date.now()
    this.recorder.start(250)
    tick()
  }

  stop() {
    const recorder = this.recorder
    if (recorder === null) return Promise.resolve(null)
    this.recorder = null
    cancelAnimationFrame(this.frame)
    const duration = Date.now() - this.startedAt

    return new Promise((resolve) => {
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        const blob = new Blob(this.chunks, { type: recorder.mimeType || MIME })
        resolve({
          duration,
          waveform: bucket(this.samples, 48),
          url: URL.createObjectURL(blob),
          mime: blob.type
        })
      }
      recorder.onstop = finish
      // Chromium can drop the stop event when the window is hidden; don't hang
      setTimeout(finish, 1500)
      if (recorder.state !== 'inactive') recorder.stop()
      else finish()
    })
  }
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
export function playNote(note, onprogress) {
  return note.url ? playUrl(note.url, onprogress) : playMurmur(note, onprogress)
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
