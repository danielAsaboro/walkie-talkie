// The iPad app as a user meets it: the real screens, the real shared store
// (src/store.js) and the real src/audio.ts, with only the edges faked: the
// worklet backend (test/fakes/backend.ts) and the native audio and file
// modules. state.ts and App.tsx both import `backend` from ./backend, so
// mocking that one module swaps it for both; no source seam was needed.

import { afterEach, beforeEach, expect, jest, test } from '@jest/globals'
import { act, fireEvent, render, screen, userEvent, waitFor } from '@testing-library/react-native'
import App from '../src/App'
import { actions } from '../src/state'
import { backend, channel, note, resetBackend } from './fakes/backend'
import { createAudioPlayer, players, resetAudio } from './fakes/expo-audio'

jest.mock('../src/backend', () => require('./fakes/backend'))
jest.mock('expo-audio', () => require('./fakes/expo-audio'))
jest.mock('expo-file-system', () => require('./fakes/expo-file-system'))
jest.mock('expo-haptics', () => require('./fakes/expo-haptics'))

const siteCrew = () =>
  channel({
    id: 'site',
    name: 'Site crew',
    notes: [
      note({ id: 'ada:1', heard: false }),
      note({ id: 'me:1', from: 'self', name: 'Daniel', self: true, deliveredTo: 1 })
    ]
  })

const nightShift = () =>
  channel({
    id: 'night',
    name: 'Night shift',
    status: 'offline',
    members: [{ id: 'p-bayo', name: 'Bayo Adeyemi', online: false }],
    notes: [note({ id: 'bayo:1', from: 'p-bayo', name: 'Bayo Adeyemi' })]
  })

beforeEach(() => {
  jest.clearAllMocks()
  resetAudio()
  resetBackend({ channels: [siteCrew(), nightShift()] })
})

// The store is a module singleton that outlives each render: leave it idle
afterEach(async () => {
  await act(async () => {
    actions.stopPlayback()
    for (const player of players) player.finish()
    await actions.stopTalking()
  })
})

test('lists the channels and opens the first one', async () => {
  await render(<App />)

  expect(screen.getByRole('button', { name: 'Site crew, 1 unheard' })).toBeSelected()
  expect(screen.getByRole('button', { name: 'Night shift' })).not.toBeSelected()
  expect(screen.getByRole('header', { name: 'Site crew' })).toBeOnTheScreen()
  // In the header and on the radio's readout
  expect(screen.getAllByText('1 of 1 in reach')).toHaveLength(2)
  expect(screen.getByRole('button', { name: 'Play Ada Okafor' })).toBeOnTheScreen()
  expect(screen.getByText(/Delivered to 1/)).toBeOnTheScreen()
})

test('switches to another channel', async () => {
  const user = userEvent.setup()
  await render(<App />)

  await user.press(screen.getByRole('button', { name: 'Night shift' }))

  expect(backend.open).toHaveBeenCalledWith('night')
  expect(screen.getByRole('header', { name: 'Night shift' })).toBeOnTheScreen()
  expect(screen.getByRole('button', { name: 'Night shift' })).toBeSelected()
  expect(screen.getAllByText('Offline · nobody in reach').length).toBeGreaterThan(0)
  expect(screen.getByRole('button', { name: 'Play Bayo Adeyemi' })).toBeOnTheScreen()
  expect(screen.queryByRole('button', { name: 'Play Ada Okafor' })).not.toBeOnTheScreen()
})

test('plays a note to the end and marks it heard', async () => {
  const user = userEvent.setup()
  await render(<App />)

  await user.press(screen.getByRole('button', { name: 'Play Ada Okafor' }))
  expect(screen.getByRole('button', { name: 'Stop Ada Okafor' })).toBeOnTheScreen()
  expect(backend.loadAudio).toHaveBeenCalledWith('site', expect.objectContaining({ id: 'ada:1' }))
  await waitFor(() => expect(players).toHaveLength(1))
  expect(players[0].play).toHaveBeenCalled()

  await act(() => players[0].finish())

  expect(await screen.findByRole('button', { name: 'Play Ada Okafor' })).toBeOnTheScreen()
  expect(backend.markHeard).toHaveBeenCalledWith('site', 'ada:1')
  expect(screen.getByRole('button', { name: 'Site crew' })).toBeOnTheScreen()
})

test('tapping the playing note stops it', async () => {
  const user = userEvent.setup()
  await render(<App />)

  await user.press(screen.getByRole('button', { name: 'Play Ada Okafor' }))
  await waitFor(() => expect(players).toHaveLength(1))
  await user.press(screen.getByRole('button', { name: 'Stop Ada Okafor' }))

  expect(await screen.findByRole('button', { name: 'Play Ada Okafor' })).toBeOnTheScreen()
  expect(players[0].remove).toHaveBeenCalled()
  expect(players).toHaveLength(1)
})

// The worklet fetches a note block by block from peers, each with a 10s
// timeout, so loading can take a while. Stop must not wait for it.
test('tapping a note that is still loading stops it at once', async () => {
  backend.loadAudio.mockImplementationOnce(() => new Promise(() => {}))
  const user = userEvent.setup()
  await render(<App />)

  await user.press(screen.getByRole('button', { name: 'Play Ada Okafor' }))
  await user.press(screen.getByRole('button', { name: 'Stop Ada Okafor' }))

  expect(await screen.findByRole('button', { name: 'Play Ada Okafor' })).toBeOnTheScreen()
  expect(createAudioPlayer).not.toHaveBeenCalled()
})

test('a note whose audio fails to load is skipped and marked heard', async () => {
  const error = jest.spyOn(console, 'error').mockImplementation(() => {})
  backend.loadAudio.mockRejectedValueOnce(new Error('No peer has this note'))
  const user = userEvent.setup()
  await render(<App />)

  await user.press(screen.getByRole('button', { name: 'Play Ada Okafor' }))

  expect(await screen.findByRole('button', { name: 'Site crew' })).toBeOnTheScreen()
  expect(backend.markHeard).toHaveBeenCalledWith('site', 'ada:1')
  expect(screen.getByRole('button', { name: 'Play Ada Okafor' })).toBeOnTheScreen()
  expect(createAudioPlayer).not.toHaveBeenCalled()
  error.mockRestore()
})

test('plays missed notes one after another', async () => {
  resetBackend({
    channels: [
      channel({
        id: 'site',
        name: 'Site crew',
        notes: [
          note({ id: 'ada:1', heard: false }),
          note({ id: 'bayo:1', from: 'p-bayo', name: 'Bayo Adeyemi', heard: false })
        ]
      })
    ]
  })
  const user = userEvent.setup()
  await render(<App />)

  await user.press(screen.getByRole('button', { name: 'Play 2 missed' }))
  expect(screen.getByRole('button', { name: 'Stop Ada Okafor' })).toBeOnTheScreen()
  await waitFor(() => expect(players).toHaveLength(1))

  await act(() => players[0].finish())
  expect(await screen.findByRole('button', { name: 'Stop Bayo Adeyemi' })).toBeOnTheScreen()
  await waitFor(() => expect(players).toHaveLength(2))

  await act(() => players[1].finish())
  expect(await screen.findByRole('button', { name: 'Play Bayo Adeyemi' })).toBeOnTheScreen()
  expect(backend.markHeard.mock.calls).toEqual([
    ['site', 'ada:1'],
    ['site', 'bayo:1']
  ])
})

test('holding the talk key shows it recording, a quick tap asks for longer', async () => {
  await render(<App />)
  const key = screen.getByRole('button', { name: 'Hold to talk' })

  await fireEvent(key, 'pressIn')
  expect(await screen.findByText('Release to send')).toBeOnTheScreen()
  expect(screen.getByText('0:00.0')).toBeOnTheScreen()

  await fireEvent(key, 'pressOut')
  expect(await screen.findByText('Hold the key a little longer')).toBeOnTheScreen()
  expect(screen.getByText('Hold the key to talk')).toBeOnTheScreen()
  expect(backend.sendNote).not.toHaveBeenCalled()
})

test('a long enough hold sends the note to the open channel', async () => {
  const user = userEvent.setup()
  await render(<App />)

  await user.longPress(screen.getByRole('button', { name: 'Hold to talk' }), { duration: 600 })

  await waitFor(() => expect(backend.sendNote).toHaveBeenCalledTimes(1))
  const [channelId, recording] = backend.sendNote.mock.calls[0]
  expect(channelId).toBe('site')
  expect(recording).toMatchObject({ uri: 'file:///cache/recording.m4a', mime: 'audio/mp4' })
  expect(recording.duration).toBeGreaterThanOrEqual(400)
  expect(recording.waveform).toHaveLength(48)
  expect(await screen.findByText('Hold the key to talk')).toBeOnTheScreen()
})

test('with the microphone off the talk key is disabled', async () => {
  resetBackend({ channels: [siteCrew()], mic: 'denied' })
  await render(<App />)

  expect(screen.getByRole('button', { name: 'Hold to talk' })).toBeDisabled()
  expect(screen.getByText('Microphone off')).toBeOnTheScreen()
})
