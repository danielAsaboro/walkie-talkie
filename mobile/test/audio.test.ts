// src/audio.ts against fake expo-audio and expo-file-system: one note played
// from fetch to finish, and the ways it must end without holding the queue.

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import { playNote, recorder } from '../src/audio'
import {
  createAudioPlayer,
  device,
  players,
  requestRecordingPermissionsAsync,
  resetAudio
} from './fakes/expo-audio'
import { files } from './fakes/expo-file-system'
import { note } from './fakes/backend'
import type { Note } from '../src/backend'

jest.mock('expo-audio', () => require('./fakes/expo-audio'))
jest.mock('expo-file-system', () => require('./fakes/expo-file-system'))
jest.mock('expo-haptics', () => require('./fakes/expo-haptics'))

const audio = { mime: 'audio/mp4', bytes: new Uint8Array([1, 2, 3]) }
const load = () => Promise.resolve(audio)

// Lets the load and the cache write run up to the player starting
async function started() {
  for (let i = 0; i < 10 && players.length === 0; i++) await Promise.resolve()
  expect(players).toHaveLength(1)
  return players[0]
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.useRealTimers()
  resetAudio()
  files.clear()
})

// A test that leaves a note playing would leave its give-up timer behind
afterEach(() => {
  for (const player of players) player.finish()
})

describe('playNote', () => {
  test('caches the audio, plays it and resolves when it finishes', async () => {
    const { done } = playNote(note({ id: 'ada:1' }), () => {}, load)
    const player = await started()

    expect(createAudioPlayer).toHaveBeenCalledWith('file:///cache/ada-1.m4a')
    expect(files.get('file:///cache/ada-1.m4a')).toEqual(audio.bytes)
    expect(player.play).toHaveBeenCalled()

    player.finish()
    await done
    expect(player.remove).toHaveBeenCalledTimes(1)
    expect(player.listeners.size).toBe(0)
  })

  test('names the cache file after the mime type', async () => {
    playNote(
      note({ id: 'ada:2' }),
      () => {},
      () => Promise.resolve({ ...audio, mime: 'audio/webm' })
    )
    expect((await started()).uri).toBe('file:///cache/ada-2.webm')
  })

  test('reports progress as a fraction of the duration', async () => {
    const onprogress = jest.fn()
    playNote(note({ id: 'ada:1' }), onprogress, load)
    const player = await started()

    player.emit({ currentTime: 0, duration: 0 }) // not loaded yet
    player.emit({ currentTime: 1, duration: 4 })
    player.emit({ currentTime: 3, duration: 4 })
    expect(onprogress.mock.calls).toEqual([[0.25], [0.75]])
  })

  test('stop() before the audio has loaded plays nothing', async () => {
    let arrive!: (a: typeof audio) => void
    const { done, stop } = playNote(
      note({ id: 'ada:1' }),
      () => {},
      () => new Promise((resolve) => (arrive = resolve))
    )
    stop()
    arrive(audio)
    await done

    expect(createAudioPlayer).not.toHaveBeenCalled()
    expect(files.size).toBe(0)
  })

  test('stop() while the audio is loading ends the note without waiting', async () => {
    const { done, stop } = playNote(
      note({ id: 'ada:1' }),
      () => {},
      () => new Promise(() => {})
    )
    stop()
    await expect(done).resolves.toBeUndefined()
  })

  test('stop() while playing ends it early', async () => {
    const { done, stop } = playNote(note({ id: 'ada:1' }), () => {}, load)
    const player = await started()

    stop()
    await done
    expect(player.remove).toHaveBeenCalledTimes(1)
  })

  test('gives up 4s past the note length when the player never finishes', async () => {
    jest.useFakeTimers()
    const settled = jest.fn()
    const { done } = playNote(note({ id: 'ada:1', duration: 10000 }), () => {}, load)
    done.then(settled)
    const player = await started()

    await jest.advanceTimersByTimeAsync(13999)
    expect(settled).not.toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalled()
    expect(player.remove).toHaveBeenCalledTimes(1)
  })

  // A note that streamed live is played from just its id (App.tsx, live-end)
  test('waits 4s for a note whose length is not known yet', async () => {
    jest.useFakeTimers()
    const settled = jest.fn()
    const { done } = playNote({ id: 'ada:1' } as Note, () => {}, load)
    done.then(settled)
    await started()

    await jest.advanceTimersByTimeAsync(3999)
    expect(settled).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalled()
  })

  test('a failed load resolves done instead of rejecting', async () => {
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})
    const { done } = playNote(
      note({ id: 'ada:1' }),
      () => {},
      () => Promise.reject(new Error('peer went away'))
    )

    await expect(done).resolves.toBeUndefined()
    expect(createAudioPlayer).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith(new Error('peer went away'))
    error.mockRestore()
  })
})

describe('recorder', () => {
  let detach: () => void
  beforeEach(() => {
    detach = recorder.attach(device as any)
  })
  afterEach(() => detach())

  test('refuses to start without the microphone', async () => {
    requestRecordingPermissionsAsync.mockImplementation(() => Promise.resolve({ granted: false }))
    await expect(recorder.start(() => {}, null)).rejects.toThrow('No microphone')
    expect(device.record).not.toHaveBeenCalled()
  })

  test('meters while recording and returns the note with a 48-bar waveform', async () => {
    jest.useFakeTimers()
    const onlevel = jest.fn()
    await recorder.start(onlevel, null)
    expect(device.record).toHaveBeenCalled()

    await jest.advanceTimersByTimeAsync(800)
    expect(onlevel).toHaveBeenCalledTimes(10)
    expect(onlevel).toHaveBeenLastCalledWith(0.5, 800) // -30 dB on a -60..0 scale

    const recording = await recorder.stop()
    expect(device.stop).toHaveBeenCalled()
    expect(recording).toEqual({
      uri: 'file:///cache/recording.m4a',
      mime: 'audio/mp4',
      duration: 800,
      waveform: Array(48).fill(0.5)
    })
    expect(await recorder.stop()).toBeNull()
  })
})
