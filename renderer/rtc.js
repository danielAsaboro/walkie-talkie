// The browser half of a live call (call.js holds the logic): the peer
// connection class, ICE servers, the microphone, device lists and the
// <audio> element the other side's voice plays through.
//
// ICE servers: host candidates always; one STUN server unless calls are set
// to LAN only. No TURN, so two peers behind NATs that won't map a UDP port
// for each other can't connect (see README, Live calls). The setting lives in
// localStorage; WT_STUN=off|<stun url> (passed in as ?stun=) overrides it.

export const DEFAULT_STUN = 'stun:stun.l.google.com:19302'

const forced = new URLSearchParams(location.search).get('stun')

export function stunSetting() {
  if (forced) return { value: forced, forced: true }
  let value = null
  try {
    value = localStorage.getItem('wt:stun')
  } catch {}
  return { value: value || DEFAULT_STUN, forced: false }
}

export function setStun(value) {
  try {
    if (value === DEFAULT_STUN) localStorage.removeItem('wt:stun')
    else localStorage.setItem('wt:stun', value)
  } catch {}
}

const VOICE = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }

export const rtc = {
  PeerConnection: window.RTCPeerConnection,

  iceServers() {
    const { value } = stunSetting()
    return value === 'off' ? [] : [{ urls: value }]
  },

  getMic(deviceId = null) {
    return navigator.mediaDevices.getUserMedia({
      audio: deviceId ? { ...VOICE, deviceId: { exact: deviceId } } : VOICE
    })
  },

  async devices() {
    const all = await navigator.mediaDevices.enumerateDevices()
    const list = (kind, fallback) =>
      all
        .filter((d) => d.kind === kind && d.deviceId !== 'communications')
        .map((d, i) => ({ id: d.deviceId, label: d.label || `${fallback} ${i + 1}` }))
    return { inputs: list('audioinput', 'Microphone'), outputs: list('audiooutput', 'Speaker') }
  },

  canPickOutput: typeof window.HTMLMediaElement.prototype.setSinkId === 'function',

  onDeviceChange(fn) {
    navigator.mediaDevices.addEventListener('devicechange', fn)
    return () => navigator.mediaDevices.removeEventListener('devicechange', fn)
  },

  // Chromium only plays remote WebRTC audio through a media element
  play(source) {
    const audio = new Audio()
    audio.autoplay = true
    audio.srcObject =
      source instanceof window.MediaStream ? source : new window.MediaStream([source])
    audio.play().catch(() => {})
    return {
      setSink: (id) => audio.setSinkId(id).catch(() => {}),
      stop() {
        audio.pause()
        audio.srcObject = null
      }
    }
  }
}
