import { send } from './worker.js'

// AAC in MP4 first: the iPad can play it, and it cannot play WebM.
const MIME = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/webm;codecs=opus'].find((type) =>
  window.MediaRecorder.isTypeSupported(type)
)
const TIMESLICE = 250

export function toBase64(bytes) {
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary)
}

export function fromBase64(text) {
  const binary = atob(text)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

// Records while the talk button is held. Each 250ms slice goes straight to the
// worker, which appends it to this device's voice log as one Hypercore block.
export class Recorder {
  constructor() {
    this.stream = null
    this.recorder = null
    this.startedAt = 0
  }

  async start() {
    if (this.recorder) return
    if (this.stream === null) {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      })
    }

    const recorder = new window.MediaRecorder(this.stream, {
      mimeType: MIME,
      audioBitsPerSecond: 24000
    })
    let sending = Promise.resolve()

    recorder.ondataavailable = (e) => {
      if (e.data.size === 0) return
      sending = sending.then(async () => {
        const bytes = new Uint8Array(await e.data.arrayBuffer())
        await send({ type: 'talk-chunk', data: toBase64(bytes) })
      })
    }
    recorder.onstop = () => {
      const duration = Date.now() - this.startedAt
      sending = sending.then(() => send({ type: 'talk-end', duration }))
    }

    this.recorder = recorder
    this.startedAt = Date.now()
    await send({ type: 'talk-start', mime: recorder.mimeType || MIME })
    recorder.start(TIMESLICE)
  }

  stop() {
    if (this.recorder === null) return
    this.recorder.stop()
    this.recorder = null
  }
}

// Plays a note while it is still being recorded, by feeding each chunk into a
// MediaSource as it arrives from the network.
export class LivePlayer {
  constructor() {
    this.notes = new Map()
  }

  start(note) {
    if (!MediaSource.isTypeSupported(note.mime)) return
    const source = new MediaSource()
    const audio = new Audio(URL.createObjectURL(source))
    const live = { source, audio, buffer: null, queue: [], ended: false }

    source.addEventListener('sourceopen', () => {
      live.buffer = source.addSourceBuffer(note.mime)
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
      live.buffer.appendBuffer(live.queue.shift())
      return
    }
    if (live.ended && live.source.readyState === 'open') live.source.endOfStream()
  }
}

// Plays a finished note from bytes the worker read out of a voice log.
export function playBytes(mime, data) {
  const blob = new Blob([fromBase64(data)], { type: mime })
  const url = URL.createObjectURL(blob)
  const audio = new Audio(url)
  return new Promise((resolve, reject) => {
    audio.onended = () => {
      URL.revokeObjectURL(url)
      resolve()
    }
    audio.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('Could not play this note'))
    }
    audio.play().catch(reject)
  })
}
