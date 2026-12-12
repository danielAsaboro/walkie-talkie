// Two real app instances talking over Hyperswarm, no mock. `npm run e2e:p2p`
// starts Ada and Bayo with separate storage; they swap the invite through a
// shared file that electron/main.js exposes as window.__shared.

import { storesForDebugging } from './state.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => [...document.querySelectorAll(sel)]
const text = () => document.body.innerText

async function until(fn, what, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = fn()
    if (value) return value
    await sleep(100)
  }
  throw new Error('Timed out waiting for ' + what)
}

const byText = (sel, label) => $$(sel).find((el) => el.innerText.trim().includes(label))

async function click(sel, label) {
  const el = await until(() => (label ? byText(sel, label) : $(sel)), `${sel} "${label || ''}"`)
  el.click()
  await sleep(200)
}

async function type(sel, value) {
  const el = await until(() => $(sel), sel)
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  set.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(100)
}

const see = (label, ms) => until(() => text().includes(label), `"${label}"`, ms)
const shared = (key, ms = 60000) =>
  until(() => window.__shared && window.__shared[key], `shared ${key}`, ms)

async function onboard(name) {
  await see('Talk to your crew', 15000)
  await click('.btn', 'Get started')
  await type('.step input', name)
  await click('.btn', 'Continue')
  await click('.btn', 'Allow microphone')
  await until(
    () => byText('.btn', 'Open Walkie Talkie') || byText('.btn', 'Continue without it'),
    'mic answer',
    15000
  )
  ;(byText('.btn', 'Open Walkie Talkie') || byText('.btn', 'Continue without it')).click()
  await see('No channels yet', 8000)
}

async function talk(ms) {
  const key = await until(() => $('.radio-dock .key'), 'talk key')
  const fire = (type) =>
    key.dispatchEvent(new window.PointerEvent(type, { bubbles: true, pointerId: 1 }))
  fire('pointerdown')
  await until(() => $('.radio-dock.pressed'), 'recording', 8000)
  await sleep(ms)
  fire('pointerup')
}

const ada = [
  ['Ada onboards', () => onboard('Ada')],
  [
    'Ada creates "Site crew" and shares the invite',
    async () => {
      await click('.blank .btn', 'New channel')
      await type('.sheet input', 'Site crew')
      await click('.sheet .btn.primary', 'Create channel')
      await see('Site crew is ready', 15000)
      const invite = $('.invite code').innerText.replace(/\s/g, '')
      await click('.sheet .btn', 'Done')
      return { publish: { invite } }
    }
  ],
  [
    'Ada hands out a carry invite from channel info',
    async () => {
      await click('[title="Channel info"]')
      const codes = await until(
        () => $$('.sheet .invite code').length === 2 && $$('.sheet .invite code'),
        'carry invite'
      )
      const carry = codes[1].innerText.replace(/\s/g, '').replace('carry-', 'carry-')
      await click('.sheet .btn', 'Done')
      if (!carry.startsWith('carry-')) throw new Error('Not a carry invite: ' + carry)
      return { publish: { carry } }
    }
  ],
  [
    'Ada sees Bayo join and come in reach',
    async () => {
      await see('1 of 1 in reach', 90000)
    }
  ],
  [
    'Ada talks for two seconds',
    async () => {
      await talk(2000)
      await until(() => $$('.note.mine').length > 0, 'own note', 8000)
      return { publish: { adaTalked: true } }
    }
  ],
  // Bayo, and the courier Dami once it has caught up, hold it
  [
    'Ada sees her note delivered',
    () => until(() => /Delivered to [12]/.test(text()), 'delivery', 30000)
  ],
  [
    'Ada hears Bayo reply',
    async () => {
      await shared('bayoTalked', 90000)
      await until(() => $$('.note:not(.mine)').length > 0, "Bayo's note", 30000)
      await see('Bayo', 5000)
    }
  ],
  ['Ada goes offline', async () => ({ publish: { adaGone: true } })]
]

// Dami holds only a carry invite: relays the crew's logs, can't listen
const dami = [
  ['Dami onboards', () => onboard('Dami')],
  [
    'Dami joins as a courier with the carry invite',
    async () => {
      const carry = await shared('carry', 120000)
      await click('.blank .btn', 'Join with invite')
      await type('.sheet input', carry)
      await click('.sheet .btn.primary', 'Join')
      await until(() => !$('.sheet'), 'join to finish', 15000)
      await see("You're carrying this crew's notes", 15000)
      if ($('.radio-dock')) throw new Error('A courier should have no talk key')
    }
  ],
  [
    "Dami carries Ada's encrypted log without being able to play it",
    async () => {
      await shared('adaTalked', 120000)
      await until(
        () => {
          const dd = [...document.querySelectorAll('.carried dd')]
          return dd.length && Number(dd[1].innerText) > 0
        },
        'carried blocks',
        60000
      )
      if ($('.note')) throw new Error('A courier should list no notes')
    }
  ],
  ['Dami stays online until Chidi has the note', () => shared('chidiDone', 300000)]
]

const bayo = [
  ['Bayo onboards', () => onboard('Bayo')],
  [
    'Bayo joins with the invite',
    async () => {
      const invite = await shared('invite')
      await click('.blank .btn', 'Join with invite')
      await type('.sheet input', invite)
      await click('.sheet .btn.primary', 'Join')
      await until(() => !$('.sheet'), 'join to finish', 15000)
    }
  ],
  [
    'Bayo learns the channel name and that Ada is in reach',
    async () => {
      await see('Site crew', 90000)
      await see('1 of 1 in reach', 90000)
    }
  ],
  [
    "Bayo receives Ada's note",
    async () => {
      await shared('adaTalked', 90000)
      await until(() => $$('.note:not(.mine)').length > 0, "Ada's note", 30000)
      await see('Ada', 5000)
    }
  ],
  [
    "Bayo plays Ada's note",
    async () => {
      const button = await until(
        () => $('.note:not(.mine) .play:not([disabled])'),
        'play button',
        15000
      )
      button.click()
      await until(() => $('.note:not(.mine) .wave .played[d^="M"]'), 'playback progress', 15000)
    }
  ],
  [
    'Bayo replies',
    async () => {
      await talk(1500)
      await until(() => $$('.note.mine').length > 0, 'own note', 8000)
      return { publish: { bayoTalked: true } }
    }
  ],
  ['Bayo stays online until Chidi has the note', () => shared('chidiDone', 300000)]
]

const chidi = [
  ['Chidi onboards', () => onboard('Chidi')],
  [
    'Chidi waits until Ada has gone offline',
    async () => {
      await shared('invite', 120000)
      await shared('adaGone', 180000)
      await shared('adaExited', 60000)
      await sleep(2000)
    }
  ],
  [
    'Chidi joins while only Bayo is online',
    async () => {
      await click('.blank .btn', 'Join with invite')
      await type('.sheet input', window.__shared.invite)
      await click('.sheet .btn.primary', 'Join')
      await until(() => !$('.sheet'), 'join to finish', 15000)
      await see('Site crew', 90000)
    }
  ],
  [
    "Ada's note reaches Chidi, relayed by Bayo",
    () =>
      until(
        () =>
          $$('.note:not(.mine)').find(
            (n) => n.innerText.includes('Ada') && n.innerText.includes('relayed')
          ),
        "Ada's relayed note",
        60000
      )
  ],
  [
    "Chidi plays Ada's note though Ada is offline",
    async () => {
      const note = $$('.note:not(.mine)').find((n) => n.innerText.includes('Ada'))
      note.querySelector('.play').click()
      await until(() => note.querySelector('.wave .played[d^="M"]'), 'playback progress', 20000)
      // The whole conversation as one track, decoded from real AAC
      await click('[title="Replay the conversation"]')
      await until(() => $('.replay .mono'), 'replay playing', 30000)
      if (text().includes("couldn't be decoded")) throw new Error('A note failed to decode')
      if (text().includes("Couldn't build")) throw new Error('Replay failed')
      return { publish: { chidiDone: true } }
    }
  ]
]

// The Mac side of a Mac and iPad test: the iPad is driven by hand (or the
// simulator tools) and joins with the invite this role writes out
const mac = [
  ['Mac onboards as Ada', () => onboard('Ada')],
  [
    'Ada creates "Site crew" for the iPad',
    async () => {
      await click('.blank .btn', 'New channel')
      await type('.sheet input', 'Site crew')
      await click('.sheet .btn.primary', 'Create channel')
      await see('Site crew is ready', 15000)
      const invite = $('.invite code').innerText.replace(/\s/g, '')
      await click('.sheet .btn', 'Done')
      return { publish: { invite } }
    }
  ],
  ['The iPad joins and comes in reach', () => see('1 of 1 in reach', 300000)],
  [
    'Ada talks to the iPad',
    async () => {
      await talk(2500)
      await see('Delivered to 1', 60000)
      return { publish: { macTalked: true } }
    }
  ],
  [
    "Ada hears the iPad's reply",
    async () => {
      const note = await until(
        () => $('.note:not(.mine) .play:not([disabled])'),
        "the iPad's note",
        300000
      )
      note.click()
      await until(() => $('.note:not(.mine) .wave .played[d^="M"]'), 'playback progress', 20000)
    }
  ]
]

// No-internet mode in the real app: host the local network from Settings
const lan = [
  ['Onboards', () => onboard('Host')],
  [
    'Hosts a local network from Settings',
    async () => {
      await click('.profile')
      await see('Local network', 10000)
      await click('.local-net .btn', 'Host')
      await until(
        () => /Hosting on \d+\.\d+\.\d+\.\d+/.test(text()),
        'hosting with a LAN address',
        20000
      )
    }
  ],
  [
    'Stops hosting',
    async () => {
      await click('.local-net .btn', 'Stop')
      await see('For crews on one Wi-Fi', 10000)
    }
  ]
]

// A live call between two instances (npm run e2e:call, test/e2e-call.js),
// with Chromium's fake microphone. Ada calls Bayo from channel info; both
// reach connected and receive audio; Ada mutes and both ends see her level
// drop; Ada hangs up; then the talk key works again.
const call = () => storesForDebugging.ui.getState().call
const stats = () => storesForDebugging.ui.getState().callStats
const log = (line) => console.log('[call] ' + line)

async function phase(want, ms = 60000) {
  await until(() => call() && call().phase === want, 'call ' + want, ms)
}

// bytesReceived keeps growing across stats ticks: audio is arriving
async function receiving(who) {
  await until(() => stats() && stats().bytesIn > 0, 'first stats', 15000)
  const first = stats().bytesIn
  await sleep(4500)
  const s = stats()
  log(
    `${who} inbound-rtp bytesReceived ${first} -> ${s.bytesIn}, ${s.kbpsIn} kbps in, ` +
      `${s.kbpsOut} kbps out, rtt ${s.rtt} ms, loss ${s.loss}%`
  )
  if (!(s.bytesIn > first)) throw new Error('No audio arriving: ' + first + ' -> ' + s.bytesIn)
  const line = await until(() => $('.call-stats'), 'stats line', 5000)
  log(`${who} stats line: "${line.innerText}"`)
}

// The loudest of a few 2 s intervals of one stats level
async function loudest(key, ticks = 3) {
  let max = 0
  for (let i = 0; i < ticks; i++) {
    await sleep(2100)
    max = Math.max(max, (stats() && stats()[key]) || 0)
  }
  return max
}

const caller = [
  ['Ada onboards', () => onboard('Ada')],
  [
    'Ada creates "Call crew" and shares the invite',
    async () => {
      await click('.blank .btn', 'New channel')
      await type('.sheet input', 'Call crew')
      await click('.sheet .btn.primary', 'Create channel')
      await see('Call crew is ready', 15000)
      const invite = $('.invite code').innerText.replace(/\s/g, '')
      await click('.sheet .btn', 'Done')
      return { publish: { invite } }
    }
  ],
  ['Ada sees Bayo come in reach', () => see('1 of 1 in reach', 90000)],
  [
    'Ada calls Bayo from channel info',
    async () => {
      await click('[title="Channel info"]')
      window.__ringingAt = Date.now()
      await click('[title="Call Bayo"]')
      // On a fast path Bayo may have answered before we look
      await until(() => call() && call().direction === 'outgoing', 'outgoing call', 5000)
      log(`Ada placed call ${call().id}, now ${call().phase}`)
    }
  ],
  [
    'The call connects',
    async () => {
      await phase('connected')
      log(`Ada connected ${Date.now() - window.__ringingAt} ms after she pressed Call`)
    }
  ],
  ["Ada receives Bayo's audio", () => receiving('Ada')],
  [
    'The talk key is off during the call',
    async () => {
      const key = await until(() => $('.radio-dock .key'), 'talk key')
      if (!key.disabled) throw new Error('The talk key should be disabled on a call')
      await see('On a call', 2000)
    }
  ],
  [
    'Ada mutes and her outbound level drops',
    async () => {
      await shared('bayoHeard', 60000)
      const before = await loudest('level')
      await click('.call [title="Mute"]')
      if (!call().muted) throw new Error('Not muted')
      await sleep(2100) // a full stats interval after the switch
      const after = await loudest('level')
      log(`Ada outbound audio level (media-source RMS) before mute ${before}, after ${after}`)
      if (!(before > 0.001)) throw new Error('No outbound level before muting: ' + before)
      if (!(after < before / 10)) throw new Error(`Level did not drop: ${before} -> ${after}`)
      return { publish: { adaMuted: true } }
    }
  ],
  [
    'Ada unmutes and hangs up',
    async () => {
      await shared('bayoSawMute', 60000)
      await click('.call [title="Unmute"]')
      await click('.call [title="Hang up"]')
      await phase('ended', 5000)
      log('Ada ended: ' + call().reason)
      await until(() => call() === null, 'call bar to clear', 10000)
    }
  ],
  [
    'Push-to-talk works again after the call',
    async () => {
      await talk(1500)
      await until(() => $$('.note.mine').length > 0, 'own note', 8000)
      return { publish: { adaTalked: true } }
    }
  ],
  ['Ada waits for Bayo to get the note', () => shared('bayoGotNote', 60000)]
]

const callee = [
  ['Bayo onboards', () => onboard('Bayo')],
  [
    'Bayo joins with the invite',
    async () => {
      const invite = await shared('invite')
      await click('.blank .btn', 'Join with invite')
      await type('.sheet input', invite)
      await click('.sheet .btn.primary', 'Join')
      await until(() => !$('.sheet'), 'join to finish', 15000)
      await see('Call crew', 90000)
      await see('1 of 1 in reach', 90000)
    }
  ],
  [
    'Ada rings, Bayo accepts',
    async () => {
      await until(() => $('.call.incoming'), 'incoming call', 90000)
      log('Bayo sees: ' + $('.call').innerText.replace(/\s+/g, ' '))
      await click('.call .btn', 'Accept')
    }
  ],
  ['The call connects', () => phase('connected')],
  [
    "Bayo receives Ada's audio",
    async () => {
      await receiving('Bayo')
      const level = await loudest('inLevel')
      log('Bayo inbound audio level (inbound-rtp RMS) while Ada is unmuted ' + level)
      if (!(level > 0.001)) throw new Error('Silent inbound audio: ' + level)
      return { publish: { bayoHeard: true, bayoLevel: level } }
    }
  ],
  [
    "Bayo hears Ada's mute as silence",
    async () => {
      await shared('adaMuted', 60000)
      const level = await loudest('inLevel')
      const was = window.__shared.bayoLevel
      log(`Bayo inbound audio level after Ada muted ${level} (was ${was})`)
      if (!(level < was / 10)) throw new Error('Still hearing Ada: ' + level)
      return { publish: { bayoSawMute: true } }
    }
  ],
  [
    'Ada hangs up and Bayo sees the call end',
    async () => {
      await phase('ended', 30000)
      log('Bayo ended: ' + call().reason)
      if (call().reason !== 'remote-hangup') throw new Error('Ended as ' + call().reason)
    }
  ],
  [
    "Bayo gets Ada's push-to-talk note after the call",
    async () => {
      await shared('adaTalked', 60000)
      await until(() => $$('.note:not(.mine)').length > 0, "Ada's note", 30000)
      return { publish: { bayoGotNote: true } }
    }
  ]
]

export const steps = { ada, bayo, chidi, dami, mac, lan, caller, callee }[
  new URLSearchParams(location.search).get('role')
]

const pageErrors = []
window.addEventListener('error', (e) => pageErrors.push(e.message))
window.addEventListener('unhandledrejection', (e) => pageErrors.push(String(e.reason)))

export async function runStep(i) {
  const [name, fn] = steps[i]
  const started = Date.now()
  let error = null
  let publish = null
  try {
    const out = await fn()
    publish = out && out.publish
  } catch (err) {
    error = err.message
  }
  return {
    name,
    ok: error === null,
    error,
    publish,
    ms: Date.now() - started,
    pageErrors: pageErrors.splice(0)
  }
}
