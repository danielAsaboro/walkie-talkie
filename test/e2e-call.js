// A live call between two real app instances on this machine, each with its
// own storage and Chromium's fake microphone (WT_FAKE_MEDIA). The steps are
// the caller and callee roles in renderer/e2e-p2p.js; they swap the invite and
// progress through a shared file. WT_STUN=off runs it LAN only.
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const run = Date.now().toString(36)
const tmp = path.join(os.tmpdir(), 'walkie-talkie-call-' + run)
const shared = path.join(tmp, 'shared.json')
fs.mkdirSync(tmp, { recursive: true })
fs.writeFileSync(shared, '{}')

function instance(role) {
  return new Promise((resolve) => {
    const child = spawn(
      'npx',
      ['electron-forge', 'start', '--', '--no-updates', '--storage', path.join(tmp, role)],
      {
        cwd: path.join(__dirname, '..'),
        env: {
          ...process.env,
          WT_E2E: path.join(__dirname, 'e2e', 'call-' + role),
          WT_E2E_SCRIPT: 'e2e-p2p.js',
          WT_E2E_ROLE: role,
          WT_E2E_SHARED: shared,
          WT_FAKE_MEDIA: '1'
        }
      }
    )
    child.stdout.on('data', (data) => {
      for (const line of String(data).split('\n')) {
        if (/^(ok|not ok|#)|renderer:error|\[call\]|\[backend\]/.test(line)) {
          const clean = line.replace(/^\[renderer:\w+\] /, '').replace(/ \(file:.*\)$/, '')
          console.log(`[${role}] ${clean}`)
        }
      }
    })
    child.on('exit', resolve)
  })
}

Promise.all([instance('caller'), instance('callee')]).then((codes) => {
  const failed = codes.some((code) => code !== 0)
  console.log(failed ? '# call run failed' : '# call run passed')
  process.exit(failed ? 1 : 0)
})
