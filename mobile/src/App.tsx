import { useCallback, useEffect, useRef, useState } from 'react'
import {
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  useColorScheme,
  useWindowDimensions
} from 'react-native'
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context'
import { StatusBar } from 'expo-status-bar'
import { LinearGradient } from 'expo-linear-gradient'
import { GlassView, isLiquidGlassAvailable } from 'expo-glass-effect'
import { BlurView } from 'expo-blur'
import * as Clipboard from 'expo-clipboard'
import * as Haptics from 'expo-haptics'
import {
  RecordingPresets,
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder
} from 'expo-audio'
import { File, Paths } from 'expo-file-system'
import { backend, type Channel, type Note, type State } from './backend'
import { Icon } from './Icon'

const SHORTEST = 400
const MIME = 'audio/mp4'

// Palette shared with the desktop app (renderer/styles.css)
function useTheme() {
  const dark = useColorScheme() === 'dark'
  return dark
    ? {
        dark,
        bg: '#161617',
        surface: '#1f1f21',
        surface2: '#2a2a2c',
        text: '#f2f2f0',
        text2: '#a9a9ad',
        text3: '#747478',
        line: 'rgba(242,242,240,0.08)',
        lineStrong: 'rgba(242,242,240,0.14)',
        metal: ['#3a3a3d', '#262628'] as const,
        accent: '#ff5a1f',
        accentInk: '#ff7a45',
        live: '#30b34f',
        queued: '#e8a100',
        danger: '#ff453a'
      }
    : {
        dark,
        bg: '#f5f5f4',
        surface: '#ffffff',
        surface2: '#efefed',
        text: '#1c1c1e',
        text2: '#5d5d62',
        text3: '#8e8e93',
        line: 'rgba(28,28,30,0.08)',
        lineStrong: 'rgba(28,28,30,0.14)',
        metal: ['#f4f4f2', '#d8d7d3'] as const,
        accent: '#ff5a1f',
        accentInk: '#c2410c',
        live: '#30b34f',
        queued: '#e8a100',
        danger: '#d93025'
      }
}
type Theme = ReturnType<typeof useTheme>

function Glass({ style, children }: { style?: any; children?: any }) {
  const t = useTheme()
  if (isLiquidGlassAvailable()) {
    return (
      <GlassView style={style} glassEffectStyle='regular'>
        {children}
      </GlassView>
    )
  }
  return (
    <BlurView style={style} intensity={60} tint={t.dark ? 'dark' : 'light'}>
      {children}
    </BlurView>
  )
}

// Playback: one note at a time, like a real radio

let queue: Promise<void> = Promise.resolve()
let stopCurrent: (() => void) | null = null

function play(channel: string, note: Note, onstate: (id: string | null, progress: number) => void) {
  queue = queue.then(async () => {
    onstate(note.id, 0)
    try {
      const { mime, bytes } = await backend.audio(channel, note.id)
      const ext = mime.includes('webm') ? 'webm' : mime.includes('aac') ? 'aac' : 'm4a'
      const file = new File(Paths.cache, `${note.id.replace(':', '-')}.${ext}`)
      if (!file.exists) file.create()
      file.write(bytes)
      await new Promise<void>((resolve) => {
        const player = createAudioPlayer(file.uri)
        let finished = false
        const finish = () => {
          if (finished) return
          finished = true
          sub.remove()
          player.remove()
          stopCurrent = null
          resolve()
        }
        const sub = player.addListener('playbackStatusUpdate', (s) => {
          if (s.duration > 0) onstate(note.id, s.currentTime / s.duration)
          if (s.didJustFinish) finish()
        })
        stopCurrent = finish
        // A note this device can't decode must not hold up the queue
        const limit = setTimeout(finish, Math.max(4000, (note.duration || 0) + 4000))
        const done = finish
        stopCurrent = () => {
          clearTimeout(limit)
          done()
        }
        player.play()
      })
      backend.heard(channel, note.id)
    } catch (err) {
      console.error(err)
    }
    onstate(null, 0)
  })
  return queue
}

// App

export default function App() {
  const [state, setState] = useState<State>({ booting: true, profile: null, channels: [] })
  const [activeId, setActiveId] = useState<string | null>(null)
  const [sheet, setSheet] = useState<string | null>(null)
  const [mic, setMic] = useState<'unknown' | 'granted' | 'denied'>('unknown')
  const [playing, setPlaying] = useState<{ id: string | null; progress: number }>({
    id: null,
    progress: 0
  })
  const t = useTheme()

  useEffect(() => backend.subscribe(setState), [])
  useEffect(() => {
    setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true })
  }, [])

  const onplay = useCallback(
    (id: string | null, progress: number) => setPlaying({ id, progress }),
    []
  )

  // A note that streamed live from the Mac, or landed whole, plays right away
  useEffect(() => {
    const live = new Set<string>()
    return backend.onEvent((m) => {
      if (m.type === 'live-start') live.add(m.note.id)
      if (m.type === 'arrived') play(m.channel, m.note, onplay)
      if (m.type === 'live-end' && live.has(m.id)) {
        live.delete(m.id)
        setTimeout(() => {
          const note = { id: m.id } as Note
          play(m.channel, note, onplay)
        }, 300)
      }
    })
  }, [onplay])

  const channels = state.channels
  const active = channels.find((c) => c.id === activeId) || channels[0] || null

  let screen
  if (state.booting) screen = <Boot />
  else if (state.profile === null) screen = <Onboarding mic={mic} setMic={setMic} />
  else {
    screen = (
      <Shell
        state={state}
        active={active}
        open={setActiveId}
        openSheet={setSheet}
        mic={mic}
        setMic={setMic}
        playing={playing}
        onplay={onplay}
      />
    )
  }

  return (
    <SafeAreaProvider>
      <View style={[styles.fill, { backgroundColor: t.bg }]}>
        <StatusBar style='auto' />
        {screen}
        <Modal
          visible={sheet !== null}
          presentationStyle='formSheet'
          animationType='slide'
          onRequestClose={() => setSheet(null)}
        >
          <View style={[styles.fill, { backgroundColor: t.bg }]}>
            {sheet === 'create' && (
              <CreateSheet close={() => setSheet(null)} open={setActiveId} state={state} />
            )}
            {sheet === 'join' && <JoinSheet close={() => setSheet(null)} open={setActiveId} />}
            {sheet === 'info' && active && (
              <InfoSheet channel={active} close={() => setSheet(null)} />
            )}
            {sheet === 'settings' && state.profile && (
              <SettingsSheet name={state.profile.name} mic={mic} close={() => setSheet(null)} />
            )}
          </View>
        </Modal>
      </View>
    </SafeAreaProvider>
  )
}

function Boot() {
  const t = useTheme()
  return (
    <View style={[styles.fill, styles.center]}>
      <Mark size={48} />
      <View style={[styles.bootBar, { backgroundColor: t.lineStrong }]} />
    </View>
  )
}

// Onboarding

function Onboarding({ mic, setMic }: { mic: string; setMic: (m: any) => void }) {
  const t = useTheme()
  const { width } = useWindowDimensions()
  const [step, setStep] = useState(0)
  const [name, setName] = useState('')
  const wide = width >= 700

  async function allow() {
    const { granted } = await requestRecordingPermissionsAsync()
    setMic(granted ? 'granted' : 'denied')
  }

  return (
    <SafeAreaView style={[styles.fill, wide && styles.row]}>
      <View style={[styles.onboardArt, !wide && { flex: 0, paddingTop: 48 }]}>
        <Handset
          size={wide ? 'hero' : 'small'}
          status={step === 2 && mic === 'granted' ? 'live' : 'idle'}
        />
      </View>
      <View style={styles.onboardCopy}>
        <View style={styles.steps}>
          {[0, 1, 2].map((i) => (
            <View
              key={i}
              style={[styles.stepDot, { backgroundColor: i <= step ? t.accent : t.lineStrong }]}
            />
          ))}
        </View>
        {step === 0 && (
          <>
            <Text style={[styles.h1, { color: t.text }]}>
              Talk to your crew, even when the network drops
            </Text>
            <Text style={[styles.body, { color: t.text2 }]}>
              Hold the key and talk. Anyone out of range gets your message the next time any two of
              you are in reach, with no server in between.
            </Text>
            <Button title='Get started' onPress={() => setStep(1)} />
          </>
        )}
        {step === 1 && (
          <>
            <Text style={[styles.h1, { color: t.text }]}>What should your crew call you?</Text>
            <Field
              label='Name'
              value={name}
              onChangeText={setName}
              autoFocus
              placeholder='Daniel'
            />
            <View style={styles.actions}>
              <Button title='Continue' disabled={!name.trim()} onPress={() => setStep(2)} />
              <Button title='Back' ghost onPress={() => setStep(0)} />
            </View>
          </>
        )}
        {step === 2 && (
          <>
            <Text style={[styles.h1, { color: t.text }]}>
              {mic === 'granted'
                ? "You're on the air"
                : mic === 'denied'
                  ? 'The microphone is off'
                  : 'Allow the microphone'}
            </Text>
            <Text style={[styles.body, { color: t.text2 }]}>
              {mic === 'denied'
                ? 'You can still listen. To talk, turn on Walkie Talkie in Settings, Privacy & Security, Microphone.'
                : 'It only listens while you hold the key. Nothing is recorded otherwise.'}
            </Text>
            <View style={styles.actions}>
              {mic === 'unknown' ? (
                <Button title='Allow microphone' onPress={allow} />
              ) : (
                <Button
                  title={mic === 'granted' ? 'Open Walkie Talkie' : 'Continue without it'}
                  onPress={() => backend.setProfile(name.trim())}
                />
              )}
            </View>
          </>
        )}
      </View>
    </SafeAreaView>
  )
}

// Shell: channel list and the open channel

function ledFor(ch: Channel) {
  if (ch.status === 'searching') return 'searching'
  if (ch.notes.some((n) => n.status === 'queued')) return 'queued'
  return ch.status
}

function statusText(ch: Channel) {
  const online = ch.members.filter((m) => m.online).length
  const queued = ch.notes.filter((n) => n.status === 'queued').length
  if (ch.status === 'searching') return 'Looking for peers'
  if (ch.status === 'offline') {
    return queued ? `Offline · ${queued} waiting to send` : 'Offline · nobody in reach'
  }
  return `${online} of ${ch.members.length} in reach`
}

function Shell(props: {
  state: State
  active: Channel | null
  open: (id: string) => void
  openSheet: (s: string) => void
  mic: string
  setMic: (m: any) => void
  playing: { id: string | null; progress: number }
  onplay: (id: string | null, p: number) => void
}) {
  const t = useTheme()
  const { state, active } = props
  return (
    <SafeAreaView style={[styles.fill, styles.row]} edges={['top', 'bottom', 'left', 'right']}>
      <View style={[styles.sidebar, { borderColor: t.line, backgroundColor: t.surface2 }]}>
        <View style={styles.brand}>
          <Mark size={22} />
          <Text style={[styles.brandText, { color: t.text }]}>Walkie Talkie</Text>
        </View>
        <Text style={[styles.sectionLabel, { color: t.text3 }]}>Channels</Text>
        {state.channels.map((ch) => {
          const unheard = ch.notes.filter((n) => !n.self && !n.heard && n.status === 'done').length
          const selected = active && active.id === ch.id
          return (
            <Pressable
              key={ch.id}
              onPress={() => props.open(ch.id)}
              style={[styles.channelRow, selected && { backgroundColor: t.lineStrong }]}
            >
              <Led status={ledFor(ch)} />
              <Text style={[styles.channelName, { color: t.text }]} numberOfLines={1}>
                {ch.name}
              </Text>
              {unheard > 0 && <Text style={[styles.count, { color: t.accentInk }]}>{unheard}</Text>}
            </Pressable>
          )
        })}
        <View style={{ height: 16 }} />
        <Pressable style={styles.channelRow} onPress={() => props.openSheet('create')}>
          <Icon name='plus' color={t.text2} />
          <Text style={[styles.sideAction, { color: t.text2 }]}>New channel</Text>
        </Pressable>
        <Pressable style={styles.channelRow} onPress={() => props.openSheet('join')}>
          <Icon name='link' color={t.text2} />
          <Text style={[styles.sideAction, { color: t.text2 }]}>Join with invite</Text>
        </Pressable>
        <View style={styles.fill} />
        <Pressable style={styles.profile} onPress={() => props.openSheet('settings')}>
          <Avatar name={state.profile!.name} />
          <Text style={[styles.channelName, { color: t.text }]}>{state.profile!.name}</Text>
          <Icon name='settings' color={t.text3} />
        </Pressable>
      </View>
      <View style={styles.fill}>
        {active ? (
          <ChannelView
            key={active.id}
            channel={active}
            mic={props.mic}
            setMic={props.setMic}
            openSheet={props.openSheet}
            playing={props.playing}
            onplay={props.onplay}
          />
        ) : (
          <View style={[styles.fill, styles.center, { padding: 32 }]}>
            <Handset size='small' status='idle' />
            <Text style={[styles.h2, { color: t.text, marginTop: 24 }]}>No channels yet</Text>
            <Text style={[styles.body, { color: t.text2, textAlign: 'center' }]}>
              Start one for your crew, or join theirs with an invite.
            </Text>
            <View style={[styles.actions, { marginTop: 16 }]}>
              <Button title='New channel' onPress={() => props.openSheet('create')} />
              <Button title='Join with invite' secondary onPress={() => props.openSheet('join')} />
            </View>
          </View>
        )}
      </View>
    </SafeAreaView>
  )
}

function ChannelView(props: {
  channel: Channel
  mic: string
  setMic: (m: any) => void
  openSheet: (s: string) => void
  playing: { id: string | null; progress: number }
  onplay: (id: string | null, p: number) => void
}) {
  const t = useTheme()
  const { channel, playing } = props
  const list = useRef<FlatList<Note>>(null)
  const live = channel.notes.find((n) => n.status === 'live' && !n.self)
  const unheard = channel.notes.filter((n) => !n.self && !n.heard && n.status === 'done')

  return (
    <View style={styles.fill}>
      <View style={[styles.header, { borderColor: t.line }]}>
        <View>
          <Text style={[styles.h3, { color: t.text }]}>{channel.name}</Text>
          <View style={styles.statusRow}>
            <Led status={ledFor(channel)} />
            <Text style={[styles.small, { color: t.text2 }]}>{statusText(channel)}</Text>
          </View>
        </View>
        <View style={styles.row}>
          <Pressable
            accessibilityLabel='Replay the conversation'
            onPress={() =>
              channel.notes.filter((n) => n.ended).forEach((n) => play(channel.id, n, props.onplay))
            }
            style={styles.headerButton}
          >
            <Icon name='replay' size={22} color={t.text2} />
          </Pressable>
          <Pressable onPress={() => props.openSheet('info')} style={styles.headerButton}>
            <Icon name='info' size={22} color={t.text2} />
          </Pressable>
        </View>
      </View>

      <FlatList
        ref={list}
        style={styles.fill}
        contentContainerStyle={[styles.timeline, channel.notes.length === 0 && styles.center]}
        data={channel.notes}
        keyExtractor={(n) => n.id}
        onContentSizeChange={() => list.current?.scrollToEnd({ animated: true })}
        ListEmptyComponent={
          <Text style={{ color: t.text2 }}>
            {channel.status === 'searching'
              ? 'Looking for peers on this channel'
              : 'No messages yet'}
          </Text>
        }
        renderItem={({ item }) => (
          <NoteRow
            note={item}
            progress={playing.id === item.id ? playing.progress : -1}
            onPress={() =>
              playing.id === item.id ? stopCurrent?.() : play(channel.id, item, props.onplay)
            }
          />
        )}
      />

      {unheard.length > 1 && playing.id === null && (
        <Pressable
          style={styles.catchUpWrap}
          onPress={() => unheard.forEach((n) => play(channel.id, n, props.onplay))}
        >
          <Glass style={styles.catchUp}>
            <View style={styles.actions}>
              <Icon name='play' size={12} color={t.accentInk} />
              <Text style={{ color: t.accentInk, fontWeight: '600' }}>
                Play {unheard.length} missed
              </Text>
            </View>
          </Glass>
        </Pressable>
      )}

      <Dock channel={channel} mic={props.mic} setMic={props.setMic} live={live} />
    </View>
  )
}

function NoteRow({
  note,
  progress,
  onPress
}: {
  note: Note
  progress: number
  onPress: () => void
}) {
  const t = useTheme()
  const isLive = note.status === 'live'
  // 48 bars as hex bytes, read without building an intermediate list
  const bars = new Float32Array(48)
  for (let i = 0; i < 48 && note.wave; i++) bars[i] = parseInt(note.wave.substr(i * 2, 2), 16) / 255
  const meta = [formatTime(note.time)]
  if (note.relayed) meta.push('relayed')
  if (note.self) {
    meta.push(
      note.status === 'sending'
        ? 'Sending'
        : note.status === 'queued'
          ? 'Waiting for a peer'
          : note.deliveredTo
            ? `Delivered to ${note.deliveredTo}`
            : 'Sent'
    )
  }
  return (
    <View style={[styles.note, note.self && styles.mine]}>
      {!note.self && (
        <Text style={[styles.noteName, { color: t.text2 }]}>{note.name || 'Unknown'}</Text>
      )}
      <Pressable
        disabled={isLive || !note.ended}
        onPress={onPress}
        style={[
          styles.bubble,
          {
            backgroundColor: note.self ? t.surface2 : t.surface,
            borderColor: isLive ? t.live : t.line
          }
        ]}
      >
        <View style={[styles.playButton, { backgroundColor: t.line }]}>
          <Icon
            name={progress >= 0 ? 'pause' : 'play'}
            size={14}
            color={isLive ? t.live : t.text}
          />
        </View>
        <View style={styles.wave}>
          {Array.from(bars, (v, i) => (
            <View
              key={i}
              style={[
                styles.bar,
                {
                  height: `${Math.max(8, v * 100)}%`,
                  backgroundColor:
                    progress >= 0 && i / bars.length <= progress
                      ? t.accent
                      : isLive
                        ? t.live
                        : t.text3
                }
              ]}
            />
          ))}
        </View>
        <Text style={[styles.mono, { color: t.text2 }]}>
          {isLive ? 'Live' : formatDuration(note.duration)}
        </Text>
        {!note.heard && !note.self && !isLive && (
          <View style={[styles.unheard, { backgroundColor: t.accent }]} />
        )}
      </Pressable>
      <Text style={[styles.meta, { color: note.status === 'queued' ? t.queued : t.text3 }]}>
        {meta.join(' · ')}
      </Text>
    </View>
  )
}

// The radio face with the talk key

function Dock({
  channel,
  mic,
  setMic,
  live
}: {
  channel: Channel
  mic: string
  setMic: (m: any) => void
  live?: Note
}) {
  const t = useTheme()
  const recorder = useAudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    numberOfChannels: 1,
    bitRate: 64000,
    isMeteringEnabled: true
  })
  const [phase, setPhase] = useState<'idle' | 'recording' | 'short'>('idle')
  const [elapsed, setElapsed] = useState(0)
  const [level, setLevel] = useState(0)
  const samples = useRef<number[]>([])
  const startedAt = useRef(0)
  const timer = useRef<any>(null)

  const start = useCallback(async () => {
    if (live) return
    const { granted } = await requestRecordingPermissionsAsync()
    if (!granted) {
      setMic('denied')
      return
    }
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)
    setPhase('recording')
    samples.current = []
    startedAt.current = Date.now()
    await recorder.prepareToRecordAsync()
    recorder.record()
    timer.current = setInterval(() => {
      const status = recorder.getStatus()
      const db = status.metering ?? -60
      const l = Math.max(0, Math.min(1, (db + 60) / 60))
      samples.current.push(l)
      setLevel(l)
      setElapsed(Date.now() - startedAt.current)
    }, 80)
  }, [recorder, live])

  const stop = useCallback(async () => {
    clearInterval(timer.current)
    if (phase !== 'recording' && !recorder.isRecording) return
    await recorder.stop()
    const duration = Date.now() - startedAt.current
    setLevel(0)
    setElapsed(0)
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)
    if (duration < SHORTEST || !recorder.uri) {
      setPhase('short')
      setTimeout(() => setPhase('idle'), 1400)
      return
    }
    setPhase('idle')
    const bytes = await new File(recorder.uri).bytes()
    backend.sendNote(channel.id, bytes, MIME, duration, bucket(samples.current, 48))
  }, [recorder, phase, channel.id])

  let status = ledFor(channel)
  let readout = statusText(channel)
  if (mic === 'denied') readout = 'Microphone off'
  if (live) {
    status = 'live'
    readout = `${(live.name || 'Someone').split(' ')[0]} is talking`
  }
  if (phase === 'recording') {
    status = 'recording'
    readout = formatClock(elapsed)
  }
  if (phase === 'short') readout = 'Hold the key a little longer'

  return (
    <View style={[styles.dock, { borderColor: t.line }]}>
      <LinearGradient colors={t.metal} style={[styles.radioFace, { borderColor: t.lineStrong }]}>
        <View style={styles.grilleRow}>
          <View style={styles.grille}>
            {[0, 1, 2, 3, 4].map((i) => (
              <View key={i} style={styles.grilleLine} />
            ))}
          </View>
          <Led status={status} />
        </View>
        <Pressable
          onPressIn={start}
          onPressOut={stop}
          disabled={!!live || mic === 'denied'}
          style={({ pressed }) => [
            styles.key,
            { backgroundColor: t.accent, opacity: live || mic === 'denied' ? 0.45 : 1 },
            (pressed || phase === 'recording') && { transform: [{ scale: 0.95 }] }
          ]}
          accessibilityLabel='Hold to talk'
        >
          <Icon name='mic' size={26} color='#fff' />
        </Pressable>
        <View style={styles.readout}>
          <Text style={styles.readoutText} numberOfLines={1}>
            {readout}
          </Text>
          <View style={styles.meter}>
            {Array.from({ length: 12 }, (_, i) => (
              <View key={i} style={[styles.meterBar, i / 12 < level && styles.meterOn]} />
            ))}
          </View>
        </View>
      </LinearGradient>
      <Text style={[styles.hint, { color: t.text3 }]}>
        {phase === 'recording'
          ? 'Release to send'
          : live
            ? 'You can talk when they finish'
            : 'Hold the key to talk'}
      </Text>
    </View>
  )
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

// Sheets

function SheetFrame({
  title,
  close,
  children
}: {
  title: string
  close: () => void
  children: any
}) {
  const t = useTheme()
  return (
    <View style={styles.sheet}>
      <View style={styles.sheetHead}>
        <Text style={[styles.h2, { color: t.text }]}>{title}</Text>
        <Button title='Close' ghost onPress={close} />
      </View>
      {children}
    </View>
  )
}

function CreateSheet({
  close,
  open
}: {
  close: () => void
  open: (id: string) => void
  state: State
}) {
  const t = useTheme()
  const [name, setName] = useState('')
  const [phase, setPhase] = useState<'form' | 'creating' | 'done'>('form')
  const [invite, setInvite] = useState('')

  async function create() {
    setPhase('creating')
    const id = await backend.create(name.trim())
    open(id)
    setPhase('done')
    setTimeout(() => {
      // the state snapshot carrying the new channel arrives right after
      setInvite('')
    }, 0)
  }

  if (phase === 'done') {
    return (
      <SheetFrame title={`${name.trim()} is ready`} close={close}>
        <Text style={[styles.body, { color: t.text2 }]}>
          Send this invite to your crew. Anyone with it can join and hear the channel.
        </Text>
        <InviteFor name={name.trim()} invite={invite} />
        <Button title='Done' onPress={close} />
      </SheetFrame>
    )
  }

  return (
    <SheetFrame title='New channel' close={close}>
      <Field
        label='Channel name'
        value={name}
        onChangeText={setName}
        placeholder='Site crew'
        autoFocus
      />
      <Button
        title={phase === 'creating' ? 'Creating' : 'Create channel'}
        disabled={!name.trim() || phase === 'creating'}
        onPress={create}
      />
    </SheetFrame>
  )
}

// The created channel's invite comes from the next state snapshot
function InviteFor({ name }: { name: string; invite: string }) {
  const [state, setState] = useState<State | null>(null)
  useEffect(() => backend.subscribe(setState), [])
  const channel = state?.channels.filter((c) => c.name === name).pop()
  return channel ? <Invite code={channel.invite} /> : null
}

function Invite({ code }: { code: string }) {
  const t = useTheme()
  const [copied, setCopied] = useState(false)
  return (
    <View style={[styles.invite, { backgroundColor: t.surface, borderColor: t.line }]}>
      <Text selectable style={[styles.mono, { color: t.text, fontSize: 14, lineHeight: 22 }]}>
        {code.match(/.{1,4}/g)!.join(' ')}
      </Text>
      <Button
        title={copied ? 'Copied' : 'Copy invite'}
        secondary
        onPress={async () => {
          await Clipboard.setStringAsync(code)
          setCopied(true)
          setTimeout(() => setCopied(false), 1600)
        }}
      />
    </View>
  )
}

function JoinSheet({ close, open }: { close: () => void; open: (id: string) => void }) {
  const t = useTheme()
  const [code, setCode] = useState('')
  const [phase, setPhase] = useState<'form' | 'joining'>('form')
  const [error, setError] = useState<string | null>(null)

  async function join() {
    setError(null)
    setPhase('joining')
    try {
      open(await backend.join(code.replace(/\s/g, '')))
      close()
    } catch (err: any) {
      setError(err.message)
      setPhase('form')
    }
  }

  return (
    <SheetFrame title='Join a channel' close={close}>
      <Field
        label='Invite'
        value={code}
        onChangeText={(v: string) => (setCode(v.trim()), setError(null))}
        autoCapitalize='none'
        autoCorrect={false}
        mono
        invalid={!!error}
      />
      {error && <Text style={{ color: t.danger, fontSize: 13 }}>{error}</Text>}
      <View style={styles.actions}>
        <Button
          title='Paste'
          secondary
          onPress={async () => setCode((await Clipboard.getStringAsync()).trim())}
        />
        <Button
          title={phase === 'joining' ? 'Checking invite' : 'Join'}
          disabled={!code || phase === 'joining'}
          onPress={join}
        />
      </View>
    </SheetFrame>
  )
}

function InfoSheet({ channel, close }: { channel: Channel; close: () => void }) {
  const t = useTheme()
  const [leaving, setLeaving] = useState(false)
  return (
    <SheetFrame title={channel.name} close={close}>
      <View style={styles.statusRow}>
        <Led status={ledFor(channel)} />
        <Text style={[styles.small, { color: t.text2 }]}>{statusText(channel)}</Text>
      </View>
      <Text style={[styles.label, { color: t.text2 }]}>Invite</Text>
      <Invite code={channel.invite} />
      <Text style={[styles.label, { color: t.text2 }]}>Members</Text>
      <View style={[styles.members, { backgroundColor: t.surface, borderColor: t.line }]}>
        <MemberRow name='You' detail='This iPad' />
        {channel.members.map((m) => (
          <MemberRow
            key={m.id}
            name={m.name}
            detail={m.online ? 'In reach' : 'Away'}
            online={m.online}
          />
        ))}
      </View>
      {leaving ? (
        <View style={styles.actions}>
          <Button title='Keep' ghost onPress={() => setLeaving(false)} />
          <Button
            title='Leave'
            danger
            onPress={() => {
              backend.leave(channel.id)
              close()
            }}
          />
        </View>
      ) : (
        <Button title='Leave channel' ghost dangerText onPress={() => setLeaving(true)} />
      )}
    </SheetFrame>
  )
}

function MemberRow({ name, detail, online }: { name: string; detail: string; online?: boolean }) {
  const t = useTheme()
  return (
    <View style={styles.memberRow}>
      <Avatar name={name} away={online === false} />
      <Text style={[styles.channelName, { color: t.text }]}>{name}</Text>
      {online !== undefined && <Led status={online ? 'live' : 'offline'} />}
      <Text style={[styles.small, { color: t.text3 }]}>{detail}</Text>
    </View>
  )
}

function SettingsSheet({ name, mic, close }: { name: string; mic: string; close: () => void }) {
  const t = useTheme()
  const [draft, setDraft] = useState(name)
  return (
    <SheetFrame title='Settings' close={close}>
      <Field label='Your name' value={draft} onChangeText={setDraft} />
      <Text style={[styles.body, { color: t.text2 }]}>
        Microphone: {mic === 'denied' ? 'off in Settings' : 'on while you hold the key'}
      </Text>
      <Button
        title='Save'
        disabled={!draft.trim()}
        onPress={() => {
          backend.setProfile(draft.trim())
          close()
        }}
      />
    </SheetFrame>
  )
}

// Small pieces

function Field(props: any) {
  const t = useTheme()
  const { label, mono, invalid, ...rest } = props
  return (
    <View style={{ gap: 6 }}>
      <Text style={[styles.label, { color: t.text2 }]}>{label}</Text>
      <TextInput
        autoCorrect={false}
        {...rest}
        placeholderTextColor={t.text3}
        style={[
          styles.input,
          mono && styles.mono,
          {
            color: t.text,
            backgroundColor: t.surface,
            borderColor: invalid ? t.danger : t.lineStrong
          }
        ]}
      />
    </View>
  )
}

function Button(props: {
  title: string
  onPress: () => void
  disabled?: boolean
  secondary?: boolean
  ghost?: boolean
  danger?: boolean
  dangerText?: boolean
}) {
  const t = useTheme()
  const filled = !props.secondary && !props.ghost
  return (
    <Pressable
      disabled={props.disabled}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.button,
        filled && { backgroundColor: props.danger ? t.danger : t.accent },
        props.secondary && {
          borderWidth: 1,
          borderColor: t.lineStrong,
          backgroundColor: t.surface
        },
        props.disabled && { opacity: 0.45 },
        pressed && { transform: [{ scale: 0.98 }] }
      ]}
    >
      <Text
        style={{
          color: filled ? '#fff' : props.dangerText ? t.danger : props.ghost ? t.text2 : t.text,
          fontWeight: '600',
          fontSize: 15
        }}
      >
        {props.title}
      </Text>
    </Pressable>
  )
}

function Led({ status }: { status: string }) {
  const t = useTheme()
  const color =
    status === 'live'
      ? t.live
      : status === 'queued'
        ? t.queued
        : status === 'recording'
          ? t.accent
          : t.text3
  return (
    <View
      style={[styles.led, { backgroundColor: color, opacity: status === 'searching' ? 0.5 : 1 }]}
    />
  )
}

function Avatar({ name, away }: { name: string; away?: boolean }) {
  const tones = ['#5b6b7a', '#7a6a58', '#5f7563', '#6e5f7a', '#7a5f62', '#586f78']
  const tone = tones[[...name].reduce((h, c) => h + c.charCodeAt(0), 0) % tones.length]
  const initials = name
    .split(' ')
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
  return (
    <View style={[styles.avatar, { backgroundColor: tone, opacity: away ? 0.45 : 1 }]}>
      <Text style={styles.avatarText}>{initials}</Text>
    </View>
  )
}

function Mark({ size }: { size: number }) {
  const t = useTheme()
  const s = size / 32
  return (
    <View style={{ width: size, height: size }}>
      <View
        style={{
          position: 'absolute',
          left: 9 * s,
          top: 2 * s,
          width: 2.25 * s,
          height: 7 * s,
          borderRadius: 2,
          backgroundColor: t.text
        }}
      />
      <View
        style={{
          position: 'absolute',
          left: 6 * s,
          top: 8 * s,
          width: 20 * s,
          height: 21 * s,
          borderRadius: 5.5 * s,
          backgroundColor: t.text
        }}
      />
      <View
        style={{
          position: 'absolute',
          left: 12 * s,
          top: 17.5 * s,
          width: 8 * s,
          height: 8 * s,
          borderRadius: 4 * s,
          backgroundColor: t.accent
        }}
      />
    </View>
  )
}

function Handset({ size, status }: { size: 'hero' | 'small'; status: string }) {
  const t = useTheme()
  const hero = size === 'hero'
  const w = hero ? 196 : 96
  const h = hero ? 284 : 136
  return (
    <View style={{ alignItems: 'center' }}>
      <View
        style={{
          position: 'absolute',
          left: hero ? 44 : 22,
          top: hero ? -64 : -30,
          width: hero ? 14 : 7,
          height: hero ? 84 : 40,
          borderRadius: 8,
          backgroundColor: '#7c7c80'
        }}
      />
      <LinearGradient
        colors={t.metal}
        style={{
          width: w,
          height: h,
          borderRadius: hero ? 48 : 24,
          padding: hero ? 32 : 16,
          justifyContent: 'space-between',
          alignItems: 'center',
          borderWidth: 1,
          borderColor: t.lineStrong,
          shadowColor: '#000',
          shadowOpacity: 0.25,
          shadowRadius: 24,
          shadowOffset: { width: 0, height: 12 }
        }}
      >
        <View style={[styles.grilleRow, { width: '100%' }]}>
          <View style={[styles.grille, { width: hero ? 100 : 44 }]}>
            {[0, 1, 2, 3, 4].map((i) => (
              <View key={i} style={[styles.grilleLine, { height: hero ? 5 : 2 }]} />
            ))}
          </View>
          <Led status={status} />
        </View>
        <View
          style={{
            width: hero ? 104 : 48,
            height: hero ? 104 : 48,
            borderRadius: 60,
            backgroundColor: t.accent,
            shadowColor: t.accent,
            shadowOpacity: 0.4,
            shadowRadius: 12,
            shadowOffset: { width: 0, height: 6 }
          }}
        />
      </LinearGradient>
    </View>
  )
}

function formatDuration(ms: number) {
  const s = Math.max(1, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

function formatClock(ms: number) {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}.${Math.floor((ms % 1000) / 100)}`
}

function formatTime(ms: number) {
  return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: { flexDirection: 'row' },
  center: { alignItems: 'center', justifyContent: 'center' },
  bootBar: { width: 96, height: 3, borderRadius: 2, marginTop: 24 },
  onboardArt: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingTop: 64 },
  onboardCopy: { flex: 1, justifyContent: 'center', padding: 48, gap: 16, maxWidth: 520 },
  steps: { flexDirection: 'row', gap: 6, marginBottom: 16 },
  stepDot: { width: 20, height: 3, borderRadius: 2 },
  h1: { fontSize: 30, lineHeight: 36, fontWeight: '600', letterSpacing: -0.4 },
  h2: { fontSize: 20, fontWeight: '600' },
  h3: { fontSize: 17, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 22 },
  small: { fontSize: 13 },
  label: { fontSize: 13, fontWeight: '500' },
  mono: { fontFamily: 'Menlo', fontSize: 12 },
  actions: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  button: {
    height: 44,
    borderRadius: 12,
    paddingHorizontal: 18,
    alignItems: 'center',
    justifyContent: 'center'
  },
  input: { height: 44, borderWidth: 1, borderRadius: 12, paddingHorizontal: 14, fontSize: 16 },
  sidebar: {
    width: 288,
    borderRightWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingTop: 8,
    paddingBottom: 12
  },
  brand: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 16
  },
  brandText: { fontSize: 17, fontWeight: '600' },
  sectionLabel: { fontSize: 12, fontWeight: '500', paddingHorizontal: 8, paddingBottom: 6 },
  channelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    height: 44,
    paddingHorizontal: 10,
    borderRadius: 10
  },
  channelName: { flex: 1, fontSize: 15, fontWeight: '500' },
  count: { fontFamily: 'Menlo', fontSize: 12, fontWeight: '600' },
  sideAction: { fontSize: 15 },
  profile: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 52,
    paddingHorizontal: 8
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 24,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth
  },
  headerButton: { padding: 8 },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 },
  timeline: { padding: 24, gap: 14, flexGrow: 1 },
  note: { alignSelf: 'flex-start', gap: 4, maxWidth: 520 },
  mine: { alignSelf: 'flex-end', alignItems: 'flex-end' },
  noteName: { fontSize: 13, fontWeight: '500', paddingLeft: 4 },
  bubble: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    height: 50,
    paddingLeft: 6,
    paddingRight: 14,
    borderRadius: 16,
    borderWidth: 1,
    minWidth: 280
  },
  playButton: {
    width: 38,
    height: 38,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center'
  },
  wave: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 2, height: 30 },
  bar: { flex: 1, maxWidth: 3, borderRadius: 2 },
  unheard: { position: 'absolute', top: -3, right: -3, width: 11, height: 11, borderRadius: 6 },
  meta: { fontFamily: 'Menlo', fontSize: 11, paddingHorizontal: 4 },
  catchUpWrap: { position: 'absolute', bottom: 200, alignSelf: 'center' },
  catchUp: {
    height: 40,
    paddingHorizontal: 18,
    borderRadius: 20,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden'
  },
  dock: {
    alignItems: 'center',
    paddingTop: 12,
    paddingBottom: 16,
    paddingHorizontal: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8
  },
  radioFace: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 20,
    width: '100%',
    maxWidth: 600,
    height: 128,
    paddingHorizontal: 24,
    borderRadius: 24,
    borderWidth: 1
  },
  grilleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 16
  },
  grille: { width: 72, gap: 4 },
  grilleLine: { height: 3, borderRadius: 2, backgroundColor: 'rgba(0,0,0,0.18)' },
  key: {
    width: 84,
    height: 84,
    borderRadius: 42,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#ff5a1f',
    shadowOpacity: 0.35,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 6 }
  },
  keyText: { color: '#fff', fontSize: 26 },
  readout: { width: 180, padding: 10, borderRadius: 12, backgroundColor: '#1f2420', gap: 6 },
  readoutText: { fontFamily: 'Menlo', fontSize: 12, color: '#b9f5c6' },
  meter: { flexDirection: 'row', gap: 2 },
  meterBar: { flex: 1, height: 4, borderRadius: 1, backgroundColor: 'rgba(185,245,198,0.15)' },
  meterOn: { backgroundColor: '#b9f5c6' },
  hint: { fontSize: 12 },
  sheet: { padding: 28, gap: 16 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  invite: { padding: 16, borderRadius: 16, borderWidth: 1, gap: 12, alignItems: 'flex-start' },
  members: { borderRadius: 16, borderWidth: 1, paddingHorizontal: 12 },
  memberRow: { flexDirection: 'row', alignItems: 'center', gap: 10, height: 48 },
  led: { width: 9, height: 9, borderRadius: 5 },
  avatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center'
  },
  avatarText: { color: '#fff', fontSize: 11, fontWeight: '600' }
})
