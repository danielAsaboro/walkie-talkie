// Two real app instances talking over Hyperswarm, no mock. `npm run e2e:p2p`
// starts Ada and Bayo with separate storage; they swap the invite through a
// shared file that electron/main.js exposes as window.__shared.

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

export const steps = { ada, bayo, chidi, dami, mac, lan }[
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
