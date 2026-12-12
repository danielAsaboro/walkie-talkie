// The iPad's audio pieces for the shared store, the counterparts of
// renderer/audio.js: playNote plays one note, the recorder records one.
// Players, the recorder and the meter timer stay here, never in state.

import * as Haptics from 'expo-haptics'
import { createAudioPlayer, requestRecordingPermissionsAsync, type AudioRecorder } from 'expo-audio'
import { File, Paths } from 'expo-file-system'
import type { Recording } from './backend'
import type { PlayNote, Recorder } from './store'

export const MIME = 'audio/mp4'

// Fetches the note's audio, writes it to the cache and plays it. A note this
// device can't decode must not hold up the queue, so it gives up after a while.
export const playNote: PlayNote = (note, onprogress, load) => {
  let stopped = false
  let finish: (() => void) | null = null
  // Stop ends the note even while its audio is still loading: the worklet
  // fetches it block by block from peers, which can take many seconds
  let cancel!: () => void
  const cancelled = new Promise<void>((resolve) => (cancel = resolve))
  const playing = (async () => {
    try {
      const { mime, bytes } = await load!()
      if (stopped) return
      const ext = mime.includes('webm') ? 'webm' : mime.includes('aac') ? 'aac' : 'm4a'
      const file = new File(Paths.cache, `${note.id.replace(':', '-')}.${ext}`)
      if (!file.exists) file.create()
      file.write(bytes)
      await new Promise<void>((resolve) => {
        const player = createAudioPlayer(file.uri)
        let finished = false
        const end = () => {
          if (finished) return
          finished = true
          clearTimeout(limit)
          sub.remove()
          player.remove()
          resolve()
        }
        const limit = setTimeout(end, Math.max(4000, (note.duration || 0) + 4000))
        const sub = player.addListener('playbackStatusUpdate', (s) => {
          if (s.duration > 0) onprogress(s.currentTime / s.duration)
          if (s.didJustFinish) end()
        })
        finish = end
        player.play()
      })
    } catch (err) {
      console.error(err)
    }
  })()
  return {
    done: Promise.race([playing, cancelled]),
    stop() {
      stopped = true
      finish?.()
      cancel()
    }
  }
}

// expo-audio makes its recorder in a hook (useAudioRecorder); the app hands
// it over with recorder.attach once mounted.
let device: AudioRecorder | null = null
let session: {
  startedAt: number
  samples: number[]
  timer: ReturnType<typeof setInterval>
} | null = null

export const recorder: Recorder & { attach(r: AudioRecorder): () => void } = {
  attach(r) {
    device = r
    return () => {
      if (device === r) device = null
    }
  },

  // Throws when the microphone is refused; the store records that as denied
  async start(onlevel) {
    const { granted } = await requestRecordingPermissionsAsync()
    if (!granted || !device) throw new Error('No microphone')
    const rec = device
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    const startedAt = Date.now()
    await rec.prepareToRecordAsync()
    rec.record()
    const s = {
      startedAt,
      samples: [] as number[],
      timer: setInterval(() => {
        const db = rec.getStatus().metering ?? -60
        const level = Math.max(0, Math.min(1, (db + 60) / 60))
        s.samples.push(level)
        onlevel(level, Date.now() - s.startedAt)
      }, 80)
    }
    session = s
  },

  async stop(): Promise<Recording | null> {
    const s = session
    if (!s || !device) return null
    session = null
    clearInterval(s.timer)
    await device.stop()
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    if (!device.uri) return null
    return {
      uri: device.uri,
      mime: MIME,
      duration: Date.now() - s.startedAt,
      waveform: bucket(s.samples, 48)
    }
  }
}

function bucket(samples: number[], n: number) {
  if (samples.length === 0) return Array(n).fill(0.08)
  const out = []
  for (let i = 0; i < n; i++) {
    const from = Math.floor((i / n) * samples.length)
    const to = Math.max(from + 1, Math.floor(((i + 1) / n) * samples.length))
    let peak = 0
    for (let j = from; j < to && j < samples.length; j++) peak = Math.max(peak, samples[j])
    out.push(Math.max(0.08, peak))
  }
  return out
}
