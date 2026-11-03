// The renderer's only door to the P2P backend in workers/main.js.
const bridge = window.bridge
const specifier = '/workers/main.js'
const decoder = new TextDecoder('utf-8')
const listeners = new Set()

bridge.startWorker(specifier)

bridge.onWorkerIPC(specifier, (data) => {
  const raw = decoder.decode(data)
  let message
  try {
    message = JSON.parse(raw)
  } catch {
    return // updater strings meant for Electron's main process
  }
  for (const fn of listeners) fn(message)
})

bridge.onWorkerStderr(specifier, (data) => console.error('[worker]', decoder.decode(data)))
bridge.onWorkerStdout(specifier, (data) => console.log('[worker]', decoder.decode(data)))
bridge.onWorkerExit(specifier, (code) => {
  for (const fn of listeners) fn({ type: 'exit', code })
})

export function send(message) {
  return bridge.writeWorkerIPC(specifier, JSON.stringify(message))
}

export function subscribe(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function applyUpdate() {
  return bridge.applyUpdate().then(() => bridge.appAfterUpdate())
}
