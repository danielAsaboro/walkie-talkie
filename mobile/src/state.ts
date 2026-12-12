// The iPad's app state: the store shared with the Mac (src/store.js, copied
// from renderer/store.js) on the worklet backend and expo-audio, and the named
// hooks screens read it through. Screens never select inline; a hook that
// builds an object is wrapped in useShallow.

import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { createApp, selectActive, selectBoot, selectChannel } from './store'
import { backend } from './backend'
import { playNote, recorder } from './audio'

const app = createApp({ backend, playNote, recorder })

export const { actions } = app

// Mirrored from the backend
export const useBoot = () => useStore(app.mirror, useShallow(selectBoot))
export const useProfile = () => useStore(app.mirror, (s) => s.profile)
export const useMic = () => useStore(app.mirror, (s) => s.mic)
export const useChannels = () => useStore(app.mirror, (s) => s.channels)
export const useActiveChannel = () => useStore(app.mirror, selectActive)
export const useChannel = (id: string | null) => useStore(app.mirror, selectChannel(id))

// Owned by this app
export const useSheet = () => useStore(app.ui, (s) => s.sheet)
export const usePlaying = () => useStore(app.ui, (s) => s.playing)
export const useRecording = () => useStore(app.ui, (s) => s.recording)
