// Starts four real instances, Ada, Bayo, Chidi and the courier Dami, each with its own storage, and lets
// renderer/e2e-p2p.js drive both through a conversation over Hyperswarm.
const { spawn } = require('child_process')
const fs = require('fs')
const os = require('os')
const path = require('path')

const run = Date.now().toString(36)
const tmp = path.join(os.tmpdir(), 'walkie-talkie-e2e-' + run)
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
          WT_E2E: path.join(__dirname, 'e2e', role),
          WT_E2E_SCRIPT: 'e2e-p2p.js',
          WT_E2E_ROLE: role,
          WT_E2E_SHARED: shared
        }
      }
    )
    child.stdout.on('data', (data) => {
      for (const line of String(data).split('\n')) {
        if (/^(ok|not ok|#)|renderer:error|\[worker\]|\[backend\]/.test(line)) {
          console.log(`[${role}] ${line}`)
        }
      }
    })
    child.on('exit', (code) => {
      // Tell the others once a process has really gone, not just said goodbye
      const now = JSON.parse(fs.readFileSync(shared, 'utf-8'))
      fs.writeFileSync(shared, JSON.stringify({ ...now, [role + 'Exited']: true }))
      resolve(code)
    })
  })
}

Promise.all([instance('ada'), instance('bayo'), instance('chidi'), instance('dami')]).then(
  (codes) => {
    const failed = codes.some((code) => code !== 0)
    console.log(failed ? '# p2p run failed' : '# p2p run passed')
    process.exit(failed ? 1 : 0)
  }
)
