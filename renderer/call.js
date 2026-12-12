// Live 1:1 calls over WebRTC, signalled over the channel's own P2P
// connection (workers/lib/room.js `signal`). No signalling server.
//
// The call's state lives in the ui store (store.js) as the result of events
// run through `reduceCall`: callRequested, callAccepted, callConnected,
// callReconnecting, callEnded, callCleared, muteToggled, deviceChanged. The
// RTCPeerConnection, the microphone stream, the remote player and every
// timer stay in this closure, never in state.
//
// Like store.js this file has no DOM imports, so the same machine runs in
// Node (test/store.test.js) with a fake RTCPeerConnection. The browser parts
// come in as `rtc` (renderer/rtc.js on the Mac).
//
// Flow (signal kinds in quotes, all addressed to one member of one channel):
//
//   caller                                  callee
//   mic on, 'ring'  ───────────────────▶    incoming
//                   ◀───────────────────    'accept' (mic on, peer connection ready)
//   'offer'         ───────────────────▶    'answer'
//   'candidate' ◀──────────────────────▶    'candidate'   (trickled both ways)
//   connected  ...  ICE disconnected/failed:
//   restartIce, new 'offer' ◀── 'restart'   (the callee asks, the caller offers)
//   'hangup' ◀─────────────────────────▶    'hangup', or 'decline' / 'busy'
//
// The caller is always the one making offers, ICE restarts included, so the
// two sides never offer at once. Two members calling each other at the same
// moment (glare) is settled by comparing member ids: the higher id's call
// goes ahead and the other side takes it as if it had been answered.

export const CALL_TIMING = {
  ringMs: 30000, // unanswered ringing ends as "no answer"
  connectMs: 20000, // accepted but never connected
  graceMs: 2000, // ICE "disconnected" often heals by itself; wait before restarting
  reconnectMs: 15000, // reconnecting this long ends the call
  statsMs: 2000, // the stats line
  endedMs: 2500 // how long "Call ended" stays up
}

const ACTIVE = new Set(['ringing', 'incoming', 'connecting', 'connected', 'reconnecting'])

export const isCallActive = (call) => call !== null && ACTIVE.has(call.phase)

// Events in, the next `call` slice out. Every event but callRequested names
// the call it belongs to; one for another call changes nothing.
export function reduceCall(call, event) {
  if (event.type === 'callRequested') {
    return {
      id: event.id,
      channelId: event.channelId,
      peer: event.peer,
      name: event.name,
      direction: event.direction,
      phase: event.direction === 'outgoing' ? 'ringing' : 'incoming',
      muted: false,
      input: null,
      output: null,
      connectedAt: null,
      reason: null
    }
  }
  if (call === null || call.id !== event.id) return call
  switch (event.type) {
    case 'callAccepted':
      return { ...call, phase: 'connecting' }
    case 'callConnected':
      return { ...call, phase: 'connected', connectedAt: call.connectedAt ?? event.at }
    case 'callReconnecting':
      return { ...call, phase: 'reconnecting' }
    case 'callEnded':
      return { ...call, phase: 'ended', reason: event.reason }
    case 'callCleared':
      return null
    case 'muteToggled':
      return { ...call, muted: event.muted }
    case 'deviceChanged':
      return { ...call, [event.kind]: event.deviceId }
    default:
      return call
  }
}

// RTT, packet loss, bitrate and audio levels from one getStats() report and
// the sample before it. Bitrates, loss and levels are over the interval
// between the two; a level is the RMS of what was sent (`level`) or received
// (`inLevel`) from totalAudioEnergy, so a muted microphone reads 0.
export function readStats(report, previous, at) {
  let rtt = null
  const n = { lost: 0, received: 0, bytesIn: 0, bytesOut: 0, eOut: 0, dOut: 0, eIn: 0, dIn: 0 }
  report.forEach((r) => {
    if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') {
      if (typeof r.currentRoundTripTime === 'number') rtt = r.currentRoundTripTime
    } else if (r.type === 'inbound-rtp' && r.kind === 'audio') {
      n.lost += r.packetsLost || 0
      n.received += r.packetsReceived || 0
      n.bytesIn += r.bytesReceived || 0
      n.eIn += r.totalAudioEnergy || 0
      n.dIn += r.totalSamplesDuration || 0
    } else if (r.type === 'outbound-rtp' && r.kind === 'audio') {
      n.bytesOut += r.bytesSent || 0
    } else if (r.type === 'media-source' && r.kind === 'audio') {
      n.eOut += r.totalAudioEnergy || 0
      n.dOut += r.totalSamplesDuration || 0
    }
  })
  const sample = { at, ...n }
  const p = previous
  const seconds = p ? (at - p.at) / 1000 : 0
  const kbps = (key) =>
    p && seconds > 0 ? Math.max(0, Math.round(((n[key] - p[key]) * 8) / seconds / 1000)) : null
  const rms = (e, d) => {
    if (!p || n[d] - p[d] <= 0) return null
    return Math.round(Math.sqrt(Math.max(0, n[e] - p[e]) / (n[d] - p[d])) * 1000) / 1000
  }
  const newLost = p ? n.lost - p.lost : n.lost
  const newReceived = p ? n.received - p.received : n.received
  return {
    sample,
    stats: {
      rtt: rtt === null ? null : Math.round(rtt * 1000),
      loss:
        newLost + newReceived > 0
          ? Math.round((Math.max(0, newLost) / (newLost + newReceived)) * 1000) / 10
          : 0,
      kbpsIn: kbps('bytesIn'),
      kbpsOut: kbps('bytesOut'),
      bytesIn: n.bytesIn,
      level: rms('eOut', 'dOut'),
      inLevel: rms('eIn', 'dIn')
    }
  }
}

// `ui` is the ui store, `mirror` the mirrored one (for channels, members and
// our own member id), `signaling` the backend's call door: send(channelId,
// to, { call, kind, data }) and subscribe(fn). `hooks.before()` runs before a
// call takes the microphone (store.js stops the talk key and playback there).
export function createCalls({ ui, mirror, signaling, rtc, now, timing = {}, hooks = {}, say }) {
  const T = { ...CALL_TIMING, ...timing }
  let session = null
  let cleared = null
  let seq = 0

  const phase = () => ui.getState().call?.phase

  function dispatch(event) {
    ui.setState((s) => ({ call: reduceCall(s.call, event) }))
  }

  function channelOf(id) {
    return mirror.getState().channels.find((c) => c.id === id) || null
  }

  function send(s, kind, data) {
    signaling.send(s.channelId, s.peer, {
      call: s.id,
      kind,
      data: data === undefined ? '' : JSON.stringify(data)
    })
  }

  function newSession({ id, channelId, peer, name, role }) {
    clearTimeout(cleared)
    const s = {
      id,
      channelId,
      peer,
      name,
      role,
      pc: null,
      stream: null,
      track: null,
      sender: null,
      player: null,
      output: null,
      pending: [], // ICE candidates that came before the remote description
      inbox: Promise.resolve(), // signals are handled one at a time, in order
      timers: {},
      stats: null,
      lastSample: null
    }
    session = s
    return s
  }

  async function openMic(s, deviceId = null) {
    const stream = await rtc.getMic(deviceId)
    if (session !== s) {
      for (const track of stream.getTracks()) track.stop()
      return false
    }
    s.stream = stream
    s.track = stream.getAudioTracks()[0]
    listDevices()
    return true
  }

  function listDevices() {
    if (!rtc.devices) return
    rtc
      .devices()
      .then((devices) => ui.setState({ callDevices: devices }))
      .catch(() => {})
  }

  function peerConnection(s) {
    const pc = new rtc.PeerConnection({ iceServers: rtc.iceServers() })
    s.pc = pc
    s.sender = pc.addTrack(s.track, s.stream)
    pc.onicecandidate = (e) => {
      if (session === s && e.candidate) {
        const c = e.candidate
        send(s, 'candidate', typeof c.toJSON === 'function' ? c.toJSON() : c)
      }
    }
    pc.ontrack = (e) => {
      if (session !== s || s.player) return
      s.player = rtc.play(e.streams && e.streams[0] ? e.streams[0] : e.track)
      if (s.output) s.player.setSink(s.output)
    }
    pc.onconnectionstatechange = () => onConnectionState(s)
    return pc
  }

  function arm(s, name, ms, fn) {
    clearTimeout(s.timers[name])
    s.timers[name] = setTimeout(() => {
      s.timers[name] = null
      if (session === s) fn()
    }, ms)
  }

  function disarm(s, ...names) {
    for (const name of names) {
      clearTimeout(s.timers[name])
      s.timers[name] = null
    }
  }

  function onConnectionState(s) {
    if (session !== s) return
    const state = s.pc.connectionState
    if (state === 'connected') {
      disarm(s, 'connect', 'grace', 'giveUp')
      dispatch({ type: 'callConnected', id: s.id, at: now() })
      if (s.stats === null) startStats(s)
    } else if (state === 'disconnected') {
      reconnect(s, T.graceMs)
    } else if (state === 'failed') {
      reconnect(s, 0)
    }
  }

  // ICE lost the path. Restart it with a fresh offer over the P2P channel,
  // and give up if nothing comes back in time.
  function reconnect(s, delay) {
    if (phase() === 'connected' || phase() === 'connecting') {
      dispatch({ type: 'callReconnecting', id: s.id })
    }
    if (!s.timers.giveUp) arm(s, 'giveUp', T.reconnectMs, () => end(s, 'lost', true))
    arm(s, 'grace', delay, () => restart(s))
  }

  function restart(s) {
    if (s.role === 'callee') return send(s, 'restart')
    s.pc.restartIce()
    return offer(s, true)
  }

  async function offer(s, iceRestart = false) {
    const pc = s.pc
    // An offer is already out; its answer will settle things
    if (pc.signalingState !== 'stable') return
    const description = await pc.createOffer(iceRestart ? { iceRestart: true } : undefined)
    if (session !== s) return
    await pc.setLocalDescription(description)
    if (session !== s) return
    send(s, 'offer', { type: description.type, sdp: description.sdp })
  }

  async function flushCandidates(s) {
    const pending = s.pending.splice(0)
    for (const candidate of pending) await s.pc.addIceCandidate(candidate).catch(() => {})
  }

  function startStats(s) {
    s.stats = setInterval(async () => {
      if (session !== s) return
      try {
        const report = await s.pc.getStats()
        if (session !== s) return
        const { sample, stats } = readStats(report, s.lastSample, now())
        s.lastSample = sample
        ui.setState({ callStats: stats })
      } catch {}
    }, T.statsMs)
  }

  function teardown(s) {
    for (const name of Object.keys(s.timers)) clearTimeout(s.timers[name])
    clearInterval(s.stats)
    if (s.pc) s.pc.close()
    if (s.stream) for (const track of s.stream.getTracks()) track.stop()
    if (s.player) s.player.stop()
  }

  function end(s, reason, notify = false, kind = 'hangup') {
    if (session !== s) return
    session = null
    if (notify) send(s, kind)
    teardown(s)
    dispatch({ type: 'callEnded', id: s.id, reason })
    ui.setState({ callStats: null })
    hooks.after?.()
    clearTimeout(cleared)
    cleared = setTimeout(() => dispatch({ type: 'callCleared', id: s.id }), T.endedMs)
  }

  async function accept(s) {
    disarm(s, 'ring')
    dispatch({ type: 'callAccepted', id: s.id })
    await hooks.before?.()
    if (s.stream === null) {
      try {
        if (!(await openMic(s))) return
      } catch {
        say?.('Turn on the microphone in System Settings to call')
        return end(s, 'no-mic', true, 'decline')
      }
    }
    if (session !== s) return
    peerConnection(s)
    arm(s, 'connect', T.connectMs, () => end(s, 'failed', true))
    send(s, 'accept')
  }

  function onRing(message) {
    const { channel, from, call } = message
    const ch = channelOf(channel)
    if (!ch || !ch.self) return
    const member = ch.members.find((m) => m.id === from)
    const name = member ? member.name : 'Someone'

    if (session !== null) {
      if (session.id === call) return
      const glare =
        session.role === 'caller' &&
        session.peer === from &&
        session.channelId === channel &&
        phase() === 'ringing'
      if (!glare) {
        signaling.send(channel, from, { call, kind: 'busy', data: '' })
        return
      }
      // Both called at once. The higher member id's call goes ahead: if that
      // is ours, they will take it when our ring reaches them.
      if (ch.self > from) return
      const mine = session
      session = null
      disarm(mine, 'ring')
      const s = newSession({ id: call, channelId: channel, peer: from, name, role: 'callee' })
      s.stream = mine.stream // keep the open microphone
      s.track = mine.track
      dispatch({
        type: 'callRequested',
        id: call,
        channelId: channel,
        peer: from,
        name,
        direction: 'incoming'
      })
      return accept(s)
    }

    const s = newSession({ id: call, channelId: channel, peer: from, name, role: 'callee' })
    dispatch({
      type: 'callRequested',
      id: call,
      channelId: channel,
      peer: from,
      name,
      direction: 'incoming'
    })
    arm(s, 'ring', T.ringMs, () => end(s, 'missed'))
  }

  async function handle(s, kind, data) {
    if (session !== s) return
    const pc = s.pc
    switch (kind) {
      case 'accept':
        if (s.role !== 'caller' || phase() !== 'ringing') return
        disarm(s, 'ring')
        dispatch({ type: 'callAccepted', id: s.id })
        peerConnection(s)
        arm(s, 'connect', T.connectMs, () => end(s, 'failed', true))
        return offer(s)
      case 'decline':
        return end(s, 'declined')
      case 'busy':
        return end(s, 'busy')
      case 'hangup':
        return end(s, phase() === 'incoming' ? 'missed' : 'remote-hangup')
      case 'unreachable':
        // Only fatal before the call is up; mid-call, WebRTC may still be fine
        // and the reconnect timer decides
        if (phase() === 'ringing') end(s, 'unreachable')
        return
      case 'offer': {
        if (s.role !== 'callee' || !pc) return
        await pc.setRemoteDescription(data)
        await flushCandidates(s)
        const answer = await pc.createAnswer()
        if (session !== s) return
        await pc.setLocalDescription(answer)
        if (session !== s) return
        return send(s, 'answer', { type: answer.type, sdp: answer.sdp })
      }
      case 'answer':
        if (s.role !== 'caller' || !pc || pc.signalingState !== 'have-local-offer') return
        await pc.setRemoteDescription(data)
        return flushCandidates(s)
      case 'candidate':
        if (!pc || !pc.remoteDescription) s.pending.push(data)
        else await pc.addIceCandidate(data).catch(() => {})
        return
      case 'restart':
        // The callee lost the path. If we still see it as up, no state
        // change will follow the restart, so just offer; otherwise go through
        // reconnecting like our own loss would.
        if (s.role !== 'caller' || !pc) return
        if (pc.connectionState === 'connected') return restart(s)
        return reconnect(s, 0)
    }
  }

  function onSignal(message) {
    if (message.kind === 'ring') return onRing(message)
    const s = session
    if (!s || s.id !== message.call || s.peer !== message.from || s.channelId !== message.channel) {
      return
    }
    let data = null
    try {
      data = message.data ? JSON.parse(message.data) : null
    } catch {
      return
    }
    s.inbox = s.inbox
      .then(() => handle(s, message.kind, data))
      .catch(() => {
        if (session === s) end(s, 'failed', true)
      })
  }

  return {
    subscribe: () => signaling.subscribe(onSignal),

    async start(channelId, peer) {
      if (session !== null) return
      const ch = channelOf(channelId)
      const member = ch && ch.members.find((m) => m.id === peer)
      if (!member || !member.online || !ch.self) {
        say?.(`${member ? member.name : 'They'} ${member ? 'is' : 'are'} not in reach`)
        return
      }
      const id = (++seq).toString(36) + '-' + now().toString(36) + '-' + ch.self.slice(0, 8)
      const s = newSession({ id, channelId, peer, name: member.name, role: 'caller' })
      dispatch({
        type: 'callRequested',
        id,
        channelId,
        peer,
        name: member.name,
        direction: 'outgoing'
      })
      await hooks.before?.()
      try {
        if (!(await openMic(s))) return
      } catch {
        say?.('Turn on the microphone in System Settings to call')
        return end(s, 'no-mic')
      }
      if (session !== s) return
      arm(s, 'ring', T.ringMs, () => end(s, 'no-answer', true))
      send(s, 'ring')
    },

    accept() {
      const s = session
      if (s && s.role === 'callee' && phase() === 'incoming') return accept(s)
    },

    decline() {
      const s = session
      if (s && phase() === 'incoming') end(s, 'declined', true, 'decline')
    },

    hangUp() {
      const s = session
      if (s) end(s, 'hung-up', true)
    },

    toggleMute() {
      const s = session
      if (!s || !s.track) return
      const muted = !ui.getState().call.muted
      s.track.enabled = !muted
      dispatch({ type: 'muteToggled', id: s.id, muted })
    },

    // A new microphone mid-call: the sender swaps tracks without renegotiating
    async pickInput(deviceId) {
      const s = session
      if (!s || !s.track) return
      const stream = await rtc.getMic(deviceId)
      if (session !== s) {
        for (const track of stream.getTracks()) track.stop()
        return
      }
      const track = stream.getAudioTracks()[0]
      track.enabled = !ui.getState().call.muted
      if (s.sender) await s.sender.replaceTrack(track)
      for (const old of s.stream.getTracks()) old.stop()
      s.stream = stream
      s.track = track
      dispatch({ type: 'deviceChanged', id: s.id, kind: 'input', deviceId })
    },

    // Where the other side's voice plays, where the platform can choose
    async pickOutput(deviceId) {
      const s = session
      if (!s || !rtc.canPickOutput) return
      s.output = deviceId
      if (s.player) await s.player.setSink(deviceId)
      dispatch({ type: 'deviceChanged', id: s.id, kind: 'output', deviceId })
    },

    refreshDevices() {
      if (session !== null) listDevices()
    },

    active: () => isCallActive(ui.getState().call)
  }
}
