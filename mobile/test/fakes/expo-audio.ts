// expo-audio without the native module: players and the recorder are plain
// objects the tests drive by hand (finish a note, fail a permission).

import { jest } from '@jest/globals'

type Status = { currentTime: number; duration: number; didJustFinish: boolean }

export class FakePlayer {
  listeners = new Set<(s: Status) => void>()
  play = jest.fn()
  remove = jest.fn()
  constructor(public uri: string) {}
  addListener(_event: 'playbackStatusUpdate', fn: (s: Status) => void) {
    this.listeners.add(fn)
    return { remove: () => this.listeners.delete(fn) }
  }
  emit(status: Partial<Status>) {
    const s = { currentTime: 0, duration: 0, didJustFinish: false, ...status }
    for (const fn of [...this.listeners]) fn(s)
  }
  finish() {
    this.emit({ currentTime: 1, duration: 1, didJustFinish: true })
  }
}

export const players: FakePlayer[] = []

export const createAudioPlayer = jest.fn((uri: string) => {
  const player = new FakePlayer(uri)
  players.push(player)
  return player
})

export const device = {
  uri: 'file:///cache/recording.m4a' as string | null,
  prepareToRecordAsync: jest.fn(() => Promise.resolve()),
  record: jest.fn(),
  stop: jest.fn(() => Promise.resolve()),
  getStatus: jest.fn(() => ({ metering: -30 }))
}

export const RecordingPresets = { HIGH_QUALITY: {} }
export const useAudioRecorder = () => device
export const setAudioModeAsync = jest.fn(() => Promise.resolve())
export const requestRecordingPermissionsAsync = jest.fn(() => Promise.resolve({ granted: true }))

export function resetAudio() {
  players.length = 0
  device.uri = 'file:///cache/recording.m4a'
  requestRecordingPermissionsAsync.mockImplementation(() => Promise.resolve({ granted: true }))
}
