// The Mac window's app state: the shared stores (store.js) on this window's
// backend and audio, and the named hooks screens read them through. Screens
// never select inline; a hook that builds an object compares it shallowly.

import { Recorder, playNote } from './audio.js'
import { rtc } from './rtc.js'
import {
  createApp,
  selectActive,
  selectBoot,
  selectCall,
  selectCallDevices,
  selectCallStats,
  selectCounts
} from './store.js'
import { useStore, shallow } from './use-store.js'

// The mock drives design review and the click-through; everything else talks
// to the real P2P worker
const useMock = new URLSearchParams(location.search).has('mock')
export const { backend, SCENARIOS } = await import(useMock ? './mock.js' : './p2p.js')

// Live calls need WebRTC and a backend that signals them; the mock has none
const app = createApp({
  backend,
  playNote,
  recorder: new Recorder(),
  rtc: window.RTCPeerConnection ? rtc : null
})

export const { actions, canCall } = app

if (canCall) rtc.onDeviceChange(() => actions.refreshDevices())

// For the review capture and the console only; screens use the hooks
export const storesForDebugging = { mirror: app.mirror, ui: app.ui }

// Mirrored from the backend
export const useBoot = () => useStore(app.mirror, selectBoot, shallow)
export const useProfile = () => useStore(app.mirror, (s) => s.profile)
export const useMic = () => useStore(app.mirror, (s) => s.mic)
export const useUpdate = () => useStore(app.mirror, (s) => s.update)
export const useNetwork = () => useStore(app.mirror, (s) => s.network)
export const useDemoRecording = () => useStore(app.mirror, (s) => s.demo === 'recording')
export const useChannels = () => useStore(app.mirror, (s) => s.channels)
export const useActiveId = () => useStore(app.mirror, (s) => s.activeId)
export const useActiveChannel = () => useStore(app.mirror, selectActive)
export const useCounts = () => useStore(app.mirror, selectCounts, shallow)

// Owned by this window
export const useSheet = () => useStore(app.ui, (s) => s.sheet)
export const useToast = () => useStore(app.ui, (s) => s.toast)
export const usePlaying = () => useStore(app.ui, (s) => s.playing)
export const useRecording = () => useStore(app.ui, (s) => s.recording)
export const useCall = () => useStore(app.ui, selectCall)
// Only the stats line reads this, so its 2 s tick redraws nothing else
export const useCallStats = () => useStore(app.ui, selectCallStats)
export const useCallDevices = () => useStore(app.ui, selectCallDevices)
