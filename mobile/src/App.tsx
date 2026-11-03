import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import {
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useColorScheme
} from 'react-native'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { StatusBar } from 'expo-status-bar'
import * as Clipboard from 'expo-clipboard'
import {
  RecordingPresets,
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder
} from 'expo-audio'
import { File, Paths } from 'expo-file-system'
import { Worklet } from 'react-native-bare-kit'
import FramedStream from 'framed-stream'
import b4a from 'b4a'
import bundle from './worklet.bundle.js'

type Note = {
  id: string
  from: string
  name: string | null
  self: boolean
  time: number
  mime: string
  parts: number
  duration: number
  ended: boolean
  heard: boolean
}
type Member = { key: string; name: string | null; self: boolean }
type Room = { invite: string; peers: number; members: Record<string, Member>; notes: Note[] }
type State = { loaded: boolean; name: string | null; room: Room | null; error: string | null }
type Message = { type: string; [key: string]: any }

const CHUNK = 16 * 1024
const MIME = 'audio/mp4'

// One worklet for the app's lifetime: it owns the Corestore and the swarm.
const worklet = new Worklet()
worklet.start('/worklet.bundle', bundle, [Paths.document.uri.replace('file://', '')])
const pipe = new FramedStream(worklet.IPC)
const listeners = new Set<(message: Message) => void>()
const audioWaiters = new Map<string, (message: Message) => void>()

pipe.on('data', (data: Uint8Array) => {
  const message = JSON.parse(b4a.toString(data))
  if (message.type === 'audio') {
    audioWaiters.get(message.id)?.(message)
    audioWaiters.delete(message.id)
    return
  }
  for (const fn of listeners) fn(message)
})

function send(message: Message) {
  pipe.write(JSON.stringify(message))
}

function fetchAudio(id: string): Promise<Message> {
  return new Promise((resolve) => {
    audioWaiters.set(id, resolve)
    send({ type: 'play', id })
  })
}

// Notes play one after another, like a real walkie-talkie
let queue = Promise.resolve()
function play(note: Note, onstart?: () => void): Promise<void> {
  queue = queue
    .then(async () => {
      onstart?.()
      const { data, mime } = await fetchAudio(note.id)
      const ext = mime.includes('webm') ? 'webm' : 'm4a'
      const file = new File(Paths.cache, `${note.id.replace(':', '-')}.${ext}`)
      if (!file.exists) file.create()
      file.write(b4a.from(data, 'base64'))
      await playFile(file.uri)
      send({ type: 'heard', id: note.id })
    })
    .catch((err) => console.error(err))
  return queue
}

function playFile(uri: string): Promise<void> {
  return new Promise((resolve) => {
    const player = createAudioPlayer(uri)
    const sub = player.addListener('playbackStatusUpdate', (status) => {
      if (!status.didJustFinish) return
      sub.remove()
      player.remove()
      resolve()
    })
    player.play()
  })
}

function reducer(state: State, message: Message): State {
  switch (message.type) {
    case 'state':
      return {
        ...state,
        loaded: true,
        name: message.name,
        room: message.room && {
          ...message.room,
          members: Object.fromEntries(message.room.members.map((m: Member) => [m.key, m]))
        }
      }
    case 'peers':
      return state.room ? { ...state, room: { ...state.room, peers: message.peers } } : state
    case 'member':
      if (!state.room) return state
      return {
        ...state,
        room: {
          ...state.room,
          members: { ...state.room.members, [message.member.key]: message.member }
        }
      }
    case 'note': {
      if (!state.room) return state
      const notes = state.room.notes.filter((n) => n.id !== message.note.id)
      notes.push(message.note)
      notes.sort((a, b) => a.time - b.time)
      return { ...state, room: { ...state.room, notes } }
    }
    case 'error':
      return { ...state, error: message.message }
    case 'dismiss':
      return { ...state, error: null }
    default:
      return state
  }
}

export default function App() {
  const [state, dispatch] = useReducer(reducer, {
    loaded: false,
    name: null,
    room: null,
    error: null
  })
  const colors = useColors()

  useEffect(() => {
    // A note that streamed live from the Mac, or landed whole, plays right away
    const live = new Set<string>()
    const fn = (message: Message) => {
      if (message.type === 'live-start') live.add(message.note.id)
      if (message.type === 'arrived') play(message.note)
      if (message.type === 'note' && live.has(message.note.id) && message.note.ended) {
        live.delete(message.note.id)
        play(message.note)
      }
      dispatch(message)
    }
    listeners.add(fn)
    setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true })
    send({ type: 'hello' })
    return () => {
      listeners.delete(fn)
    }
  }, [])

  return (
    <SafeAreaProvider>
      <SafeAreaView style={[styles.screen, { backgroundColor: colors.bg }]}>
        <StatusBar style='auto' />
        {state.error && (
          <Pressable
            style={[styles.toast, { backgroundColor: colors.text }]}
            onPress={() => dispatch({ type: 'dismiss' })}
          >
            <Text style={{ color: colors.bg }}>{state.error}</Text>
          </Pressable>
        )}
        {!state.loaded ? null : state.name === null || state.room === null ? (
          <Lobby name={state.name} />
        ) : (
          <Channel room={state.room} />
        )}
      </SafeAreaView>
    </SafeAreaProvider>
  )
}

function Lobby({ name }: { name: string | null }) {
  const colors = useColors()
  const [draft, setDraft] = useState(name ?? '')
  const [invite, setInvite] = useState('')
  const ready = draft.trim().length > 0

  function enter(message: Message) {
    if (draft.trim() !== name) send({ type: 'set-name', name: draft.trim() })
    send(message)
  }

  return (
    <View style={styles.lobby}>
      <Text style={[styles.title, { color: colors.text }]}>Walkie Talkie</Text>
      <Text style={[styles.label, { color: colors.muted }]}>Your name</Text>
      <TextInput
        style={[styles.input, { color: colors.text, borderColor: colors.line }]}
        value={draft}
        onChangeText={setDraft}
        maxLength={40}
        autoFocus
      />
      <Button
        title='New channel'
        disabled={!ready}
        onPress={() => enter({ type: 'create-room' })}
      />
      <Text style={[styles.divider, { color: colors.muted }]}>or</Text>
      <Text style={[styles.label, { color: colors.muted }]}>Invite</Text>
      <View style={styles.row}>
        <TextInput
          style={[styles.input, styles.grow, { color: colors.text, borderColor: colors.line }]}
          value={invite}
          onChangeText={(text) => setInvite(text.trim())}
          autoCapitalize='none'
          autoCorrect={false}
        />
        <Button
          title='Paste'
          secondary
          onPress={async () => setInvite((await Clipboard.getStringAsync()).trim())}
        />
      </View>
      <Button
        title='Join'
        secondary
        disabled={!ready || invite.length === 0}
        onPress={() => enter({ type: 'join-room', invite })}
      />
    </View>
  )
}

function Channel({ room }: { room: Room }) {
  const colors = useColors()
  const [copied, setCopied] = useState(false)
  const [playing, setPlaying] = useState<string | null>(null)
  const list = useRef<FlatList<Note>>(null)
  const unheard = room.notes.filter((n) => n.ended && !n.heard)

  async function copy() {
    await Clipboard.setStringAsync(room.invite)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  async function playNote(note: Note) {
    await play(note, () => setPlaying(note.id))
    setPlaying(null)
  }

  return (
    <View style={styles.grow}>
      <View style={[styles.header, { borderColor: colors.line }]}>
        <View style={styles.row}>
          <View
            style={[styles.dot, { backgroundColor: room.peers > 0 ? colors.online : colors.muted }]}
          />
          <Text style={[styles.status, { color: colors.text }]}>
            {room.peers > 0 ? `${room.peers} connected` : 'Offline'}
          </Text>
        </View>
        <View style={styles.row}>
          <Button small secondary title={copied ? 'Copied' : 'Copy invite'} onPress={copy} />
          <Button small secondary title='Leave' onPress={() => send({ type: 'leave-room' })} />
        </View>
      </View>

      <FlatList
        ref={list}
        style={styles.grow}
        contentContainerStyle={[styles.notes, room.notes.length === 0 && styles.empty]}
        data={room.notes}
        keyExtractor={(note) => note.id}
        onContentSizeChange={() => list.current?.scrollToEnd({ animated: true })}
        ListEmptyComponent={<Text style={{ color: colors.muted }}>No messages yet</Text>}
        renderItem={({ item: note }) => {
          const name = note.self ? 'You' : room.members[note.from]?.name || note.name || 'Unknown'
          return (
            <Pressable
              disabled={!note.ended}
              onPress={() => playNote(note)}
              style={[
                styles.note,
                note.self && styles.mine,
                {
                  backgroundColor: note.self ? colors.mine : colors.surface,
                  borderColor: colors.line
                }
              ]}
            >
              <Text style={[styles.who, { color: colors.text }]}>{name}</Text>
              <Text style={{ color: colors.muted, fontSize: 12 }}>
                {playing === note.id
                  ? 'Playing'
                  : note.ended
                    ? formatDuration(note.duration)
                    : 'Recording'}{' '}
                · {formatTime(note.time)}
              </Text>
              {!note.heard && <View style={[styles.unheard, { backgroundColor: colors.accent }]} />}
            </Pressable>
          )
        }}
      />

      {unheard.length > 0 && (
        <View style={styles.catchUp}>
          <Button
            title={`Play ${unheard.length} missed`}
            onPress={() => unheard.forEach((note) => playNote(note))}
          />
        </View>
      )}

      <View style={[styles.footer, { borderColor: colors.line }]}>
        <TalkButton />
      </View>
    </View>
  )
}

function TalkButton() {
  const colors = useColors()
  const recorder = useAudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    numberOfChannels: 1,
    bitRate: 64000
  })
  const [talking, setTalking] = useState(false)
  const [denied, setDenied] = useState(false)
  const startedAt = useRef(0)

  const start = useCallback(async () => {
    const { granted } = await requestRecordingPermissionsAsync()
    if (!granted) {
      setDenied(true)
      return
    }
    setTalking(true)
    startedAt.current = Date.now()
    await recorder.prepareToRecordAsync()
    recorder.record()
  }, [recorder])

  // The iPad records the whole note, then appends it in 16KB blocks
  const stop = useCallback(async () => {
    setTalking(false)
    await recorder.stop()
    const duration = Date.now() - startedAt.current
    if (!recorder.uri) return
    const bytes = await new File(recorder.uri).bytes()
    send({ type: 'talk-start', mime: MIME })
    for (let i = 0; i < bytes.byteLength; i += CHUNK) {
      send({ type: 'talk-chunk', data: b4a.toString(bytes.subarray(i, i + CHUNK), 'base64') })
    }
    send({ type: 'talk-end', duration })
  }, [recorder])

  if (denied) {
    return <Text style={{ color: colors.muted }}>Allow microphone access in Settings</Text>
  }

  return (
    <Pressable
      onPressIn={start}
      onPressOut={stop}
      style={[
        styles.talk,
        { backgroundColor: colors.accent, transform: [{ scale: talking ? 0.94 : 1 }] }
      ]}
    >
      <Text style={styles.talkText}>{talking ? 'Release to send' : 'Hold to talk'}</Text>
    </Pressable>
  )
}

function Button(props: {
  title: string
  onPress: () => void
  disabled?: boolean
  secondary?: boolean
  small?: boolean
}) {
  const colors = useColors()
  return (
    <Pressable
      disabled={props.disabled}
      onPress={props.onPress}
      style={[
        styles.button,
        props.small && styles.small,
        props.secondary
          ? { borderWidth: 1, borderColor: colors.line }
          : { backgroundColor: colors.accent },
        props.disabled && { opacity: 0.45 }
      ]}
    >
      <Text
        style={{
          color: props.secondary ? colors.text : '#fff',
          fontWeight: props.small ? '500' : '600',
          fontSize: props.small ? 13 : 15
        }}
      >
        {props.title}
      </Text>
    </Pressable>
  )
}

function useColors() {
  const dark = useColorScheme() === 'dark'
  return dark
    ? {
        bg: '#151513',
        surface: '#1f1e1b',
        text: '#efede7',
        muted: '#9a968c',
        line: '#2e2c28',
        accent: '#ef5a3c',
        online: '#2f8f4e',
        mine: '#262521'
      }
    : {
        bg: '#f6f5f1',
        surface: '#ffffff',
        text: '#1c1b18',
        muted: '#6f6c64',
        line: '#e4e1d8',
        accent: '#d6452b',
        online: '#2f8f4e',
        mine: '#efece4'
      }
}

function formatDuration(ms: number) {
  const s = Math.max(1, Math.round(ms / 1000))
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function formatTime(ms: number) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  grow: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  lobby: {
    flex: 1,
    justifyContent: 'center',
    padding: 28,
    gap: 12,
    maxWidth: 420,
    width: '100%',
    alignSelf: 'center'
  },
  title: { fontSize: 26, fontWeight: '700', marginBottom: 16 },
  label: { fontSize: 13 },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 15
  },
  divider: { textAlign: 'center', fontSize: 13, marginVertical: 8 },
  button: { borderRadius: 10, paddingVertical: 12, paddingHorizontal: 16, alignItems: 'center' },
  small: { paddingVertical: 6, paddingHorizontal: 10 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    borderBottomWidth: 1
  },
  dot: { width: 8, height: 8, borderRadius: 4 },
  status: { fontSize: 13, fontWeight: '600' },
  notes: { padding: 16, gap: 8 },
  empty: { flexGrow: 1, alignItems: 'center', justifyContent: 'center' },
  note: {
    minWidth: 160,
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    gap: 2
  },
  mine: { alignSelf: 'flex-end' },
  who: { fontWeight: '600' },
  unheard: { position: 'absolute', top: 12, right: 12, width: 8, height: 8, borderRadius: 4 },
  catchUp: { paddingHorizontal: 16, paddingBottom: 8 },
  footer: { alignItems: 'center', paddingTop: 12, paddingBottom: 24, borderTopWidth: 1 },
  talk: {
    width: 132,
    height: 132,
    borderRadius: 66,
    alignItems: 'center',
    justifyContent: 'center'
  },
  talkText: { color: '#fff', fontWeight: '600', fontSize: 15 },
  toast: {
    position: 'absolute',
    top: 60,
    alignSelf: 'center',
    zIndex: 1,
    borderRadius: 10,
    padding: 12
  }
})
