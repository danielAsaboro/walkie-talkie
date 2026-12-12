// Types for src/store.js, the shared store copied from renderer/store.js by
// `npm run sync`, as the iPad uses it. Behaviour is tested on the Mac side in
// test/store.test.js; keep this in step when renderer/store.js changes.

import type { StoreApi } from 'zustand/vanilla'
import type { Backend, Channel, Mic, Note, Recording, Snapshot } from './backend'

export const SHORTEST: number

export type MirrorState = Snapshot & { loaded: boolean; scene?: unknown; demo?: unknown }

export type Sheet = 'create' | 'join' | 'info' | 'settings'
export type Talk = { phase: 'idle' | 'recording' | 'short'; level: number; elapsed: number }
// A live call (src/call.js, from renderer/call.js). The iPad passes no `rtc`
// to createApp, so these stay null there until it has react-native-webrtc.
export type CallPhase =
  'ringing' | 'incoming' | 'connecting' | 'connected' | 'reconnecting' | 'ended'
export type Call = {
  id: string
  channelId: string
  peer: string
  name: string
  direction: 'outgoing' | 'incoming'
  phase: CallPhase
  muted: boolean
  input: string | null
  output: string | null
  connectedAt: number | null
  reason: string | null
}
export type CallStats = {
  rtt: number | null
  loss: number
  kbpsIn: number | null
  kbpsOut: number | null
  bytesIn: number
  level: number | null
  inLevel: number | null
}
export type Device = { id: string; label: string }
export type UiState = {
  sheet: Sheet | null
  toast: { text: string; tone: string; id: number } | null
  playing: { id: string; progress: number } | null
  recording: Talk
  call: Call | null
  callStats: CallStats | null
  callDevices: { inputs: Device[]; outputs: Device[] } | null
}

export type Audio = Awaited<ReturnType<Backend['loadAudio']>>
export type PlayNote = (
  note: Note,
  onprogress: (progress: number) => void,
  load: (() => Promise<Audio>) | null
) => { done: Promise<unknown>; stop(): void }
export type Recorder = {
  start(onlevel: (level: number, elapsed: number) => void, ondata: null): Promise<void>
  stop(): Promise<Recording | null>
}

export type Actions = {
  connect(): () => void
  openSheet(sheet: Sheet): void
  closeSheet(): void
  say(text: string, tone?: string): void
  play(channelId: string, notes: Note[]): void
  stopPlayback(): void
  toggle(channelId: string, note: Note): void
  startTalking(channelId: string): Promise<void>
  stopTalking(): Promise<void>
  open(id: string): void
  micAnswered(mic: Mic): void
  finishOnboarding(name: string): void
  rename(name: string): void
  createChannel(name: string): Promise<{ id: string }>
  joinChannel(invite: string): Promise<{ id: string }>
  leaveChannel(id: string): void
  call(channelId: string, memberId: string): Promise<void> | undefined
  acceptCall(): Promise<void> | undefined
  declineCall(): void
  hangUp(): void
  toggleMute(): void
  pickInput(deviceId: string): Promise<void> | undefined
  pickOutput(deviceId: string): Promise<void> | undefined
  refreshDevices(): void
}

export function mirrorState(): MirrorState
export function uiState(): UiState

export function createApp(options: {
  backend: Backend
  playNote: PlayNote
  recorder: Recorder
  now?: () => number
  rtc?: null
}): { mirror: StoreApi<MirrorState>; ui: StoreApi<UiState>; actions: Actions; canCall: boolean }

export function isCallActive(call: Call | null): boolean
export function selectCall(s: UiState): Call | null
export function selectCallStats(s: UiState): CallStats | null
export function selectCallDevices(s: UiState): UiState['callDevices']

export function selectActive(s: MirrorState): Channel | null
export function selectChannel(id: string | null): (s: MirrorState) => Channel | null
export function selectLive(s: MirrorState): Note | null
export function selectBoot(s: MirrorState): {
  loaded: boolean
  crashed: boolean
  booting: boolean
  signedIn: boolean
  mic: Mic
}
export function selectCounts(s: MirrorState): { channels: number; notes: number }
export function unheardCount(ch: Channel): number
export function noteCount(s: MirrorState): number
