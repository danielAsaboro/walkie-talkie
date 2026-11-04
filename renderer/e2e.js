// End-to-end walk through the real window: clicks every button, types into
// every field and holds the talk key, checking the screen after each step.
// Run with `npm run e2e`: electron/main.js runs one step at a time,
// screenshots it, and writes test/e2e/results.json.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const $ = (sel) => document.querySelector(sel)
const $$ = (sel) => [...document.querySelectorAll(sel)]
const text = () => document.body.innerText

async function until(fn, what, ms = 5000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = fn()
    if (value) return value
    await sleep(50)
  }
  throw new Error('Timed out waiting for ' + what)
}

function byText(sel, label) {
  return $$(sel).find((el) => el.innerText.trim().includes(label))
}

async function click(sel, label) {
  const el = await until(() => (label ? byText(sel, label) : $(sel)), `${sel} "${label || ''}"`)
  if (el.disabled) throw new Error(`${label || sel} is disabled`)
  el.click()
  await sleep(150)
}

async function type(sel, value) {
  const el = await until(() => $(sel), sel)
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  set.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  await sleep(100)
}

async function see(label, ms) {
  await until(() => text().includes(label), `"${label}" on screen`, ms)
}

function press(el, type) {
  el.dispatchEvent(new window.PointerEvent(type, { bubbles: true, pointerId: 1, isPrimary: true }))
}

function key(code, type) {
  window.dispatchEvent(new window.KeyboardEvent(type, { code, bubbles: true }))
}

const VALID = 'ybndrfg8ejkmcpqxot1uwisza345h769ybndrfg8ejkmcpqxot1u'

export const steps = [
  ['Boot screen gives way to onboarding', async () => see('Talk to your crew', 4000)],
  [
    'Get started opens the name step',
    async () => {
      await click('.btn', 'Get started')
      await see('What should your crew call you?')
    }
  ],
  [
    'Continue stays off until a name is typed',
    async () => {
      if (!byText('.btn', 'Continue').disabled) throw new Error('Continue is enabled with no name')
    }
  ],
  [
    'Back returns to the intro and forward again',
    async () => {
      await click('.btn', 'Back')
      await see('Talk to your crew')
      await click('.btn', 'Get started')
    }
  ],
  [
    'Typing a name and Continue opens the microphone step',
    async () => {
      await type('.step input', 'Daniel')
      await click('.btn', 'Continue')
      await see('Allow the microphone')
    }
  ],
  [
    'Allow microphone resolves to granted or denied',
    async () => {
      await click('.btn', 'Allow microphone')
      await until(
        () => text().includes("You're on the air") || text().includes('The microphone is off'),
        'a microphone answer',
        15000
      )
    }
  ],
  [
    'Finishing onboarding shows the empty home',
    async () => {
      const done = byText('.btn', 'Open Walkie Talkie') || byText('.btn', 'Continue without it')
      done.click()
      await see('No channels yet')
    }
  ],
  [
    'New channel sheet opens from the empty state',
    async () => {
      await click('.blank .btn', 'New channel')
      await see('Channel name')
    }
  ],
  [
    'Escape closes the sheet',
    async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'Escape' }))
      await sleep(150)
      if ($('.sheet')) throw new Error('Sheet still open')
    }
  ],
  [
    'Creating a channel shows its invite',
    async () => {
      await click('.side-action', 'New channel')
      await type('.sheet input', 'Site crew')
      await click('.sheet .btn.primary', 'Create channel')
      await see('Site crew is ready', 4000)
      await until(() => $('.invite code'), 'invite code')
    }
  ],
  [
    'Copy invite confirms with a toast',
    async () => {
      await click('.invite .btn', 'Copy invite')
      await see('Invite copied')
    }
  ],
  [
    'Done shows the new channel looking for peers',
    async () => {
      await click('.sheet .btn', 'Done')
      await see('Looking for peers')
      if (!byText('.channel-row', 'Site crew')) throw new Error('Channel missing from sidebar')
    }
  ],
  [
    'Share invite opens channel info',
    async () => {
      await click('.timeline-empty .btn', 'Share invite')
      await see('Members')
      await see('Nobody else has joined yet')
      await click('.sheet .btn', 'Done')
    }
  ],
  [
    'A wrong invite is rejected with a reason',
    async () => {
      await click('.side-action', 'Join with invite')
      await type('.sheet input', 'not-a-real-invite')
      await click('.sheet .btn.primary', 'Join')
      await see('This invite is not valid', 3000)
    }
  ],
  [
    'A good invite joins and fills with missed notes',
    async () => {
      await type('.sheet input', VALID)
      await click('.sheet .btn.primary', 'Join')
      await see('Night shift', 3000)
      await see('in reach', 5000)
      await until(() => $('.count'), 'unheard count in the sidebar')
    }
  ],
  [
    'Play missed plays notes one by one',
    async () => {
      await click('.catch-up', 'missed')
      await until(() => $('.play .icon rect'), 'a note playing (pause icon)', 3000)
    }
  ],
  [
    'Pressing a playing note stops it',
    async () => {
      const playing = await until(() => $('.play .icon rect')?.closest('button'), 'playing button')
      playing.click()
      await until(() => !$('.play .icon rect'), 'playback stopped', 3000)
    }
  ],
  [
    'Replay stitches the channel into one track',
    async () => {
      await click('[title="Replay the conversation"]')
      await until(() => $('.replay'), 'replay bar')
      await until(
        () => $('.replay .mono') && $('.bubble.replaying'),
        'track playing with the speaker highlighted',
        15000
      )
      if (
        !byText('.replay .btn', 'Save as audio') ||
        byText('.replay .btn', 'Save as audio').disabled
      ) {
        throw new Error('Save is not available')
      }
      await click('.replay [title="Close"]')
      if ($('.replay')) throw new Error('Replay bar still open')
    }
  ],
  [
    'Holding the talk key records and sends a note',
    async () => {
      const before = $$('.note.mine').length
      const keyEl = await until(() => $('.radio-dock .key'), 'talk key')
      press(keyEl, 'pointerdown')
      await until(
        () => $('.radio-dock.pressed') || text().includes('Microphone off'),
        'recording',
        6000
      )
      if (text().includes('Microphone off')) throw new Error('Microphone is off for this app')
      // Hold well past the shortest note: opening the mic can take a while
      await sleep(2000)
      press(keyEl, 'pointerup')
      await until(() => $$('.note.mine').length > before, 'own note in the timeline', 10000)
      await see('Delivered to', 3000)
    }
  ],
  [
    'A tap that is too short asks to hold longer',
    async () => {
      key('Space', 'keydown')
      await sleep(120)
      key('Space', 'keyup')
      await see('Hold the key a little longer', 3000)
    }
  ],
  [
    'Switching channels from the sidebar',
    async () => {
      await click('.channel-row', 'Site crew')
      await see('Looking for peers')
      await click('.channel-row', 'Night shift')
      await see('in reach')
    }
  ],
  [
    'Renaming in Settings updates the profile',
    async () => {
      await click('.profile')
      await see('Settings')
      await type('.sheet .field input', 'Daniel A')
      await click('.sheet .btn.primary', 'Save')
      await until(() => byText('.profile', 'Daniel A'), 'new name in the sidebar')
    }
  ],
  [
    'Leaving needs a confirmation, then removes the channel',
    async () => {
      await click('[title="Channel info"]')
      await click('.sheet .btn', 'Leave channel')
      await see('delete this channel')
      await click('.sheet .btn', 'Keep')
      await click('.sheet .btn', 'Leave channel')
      await click('.sheet .btn.danger', 'Leave')
      await sleep(200)
      if (byText('.channel-row', 'Night shift')) throw new Error('Channel still in the sidebar')
    }
  ],
  [
    'The states panel opens and every state renders',
    async () => {
      window.dispatchEvent(
        new window.KeyboardEvent('keydown', { code: 'KeyD', metaKey: true, shiftKey: true })
      )
      await until(() => $('.dev'), 'states panel')
      for (const row of $$('.dev-row')) {
        row.click()
        await sleep(500)
        if (!$('#app').innerText.trim() && !$('.boot')) {
          throw new Error(`Blank screen for ${row.innerText}`)
        }
      }
    }
  ],
  [
    'Restart from the stopped state recovers',
    async () => {
      await click('.dev-row', 'Backend stopped')
      await see('Walkie Talkie stopped')
      await click('.btn', 'Restart')
      await see('in reach', 3000)
    }
  ]
]

const pageErrors = []
window.addEventListener('error', (e) => pageErrors.push(e.message))
window.addEventListener('unhandledrejection', (e) => pageErrors.push(String(e.reason)))

export async function runStep(i) {
  const [name, fn] = steps[i]
  const started = Date.now()
  let error = null
  try {
    await fn()
  } catch (err) {
    error = err.message
  }
  return {
    name,
    ok: error === null,
    error,
    ms: Date.now() - started,
    pageErrors: pageErrors.splice(0)
  }
}
