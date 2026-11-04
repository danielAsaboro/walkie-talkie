// No-internet mode. Hyperswarm finds peers through the public HyperDHT, so a
// crew on one Wi-Fi router or phone hotspot with no internet can't find each
// other. Here one device hosts: it runs a HyperDHT bootstrap node on the local
// network and beacons its address by UDP broadcast. Every device that hears
// the beacon (the host too) starts a second Hyperswarm whose only bootstrap is
// that node, and the backend joins every channel's topic on it as well.

const EventEmitter = require('events')
const dgram = require('dgram')
const os = require('os')
const DHT = require('hyperdht')
const Hyperswarm = require('hyperswarm')
const b4a = require('b4a')

const DHT_PORT = 49737
const BEACON_PORT = 49738
const MAGIC = 'walkie-talkie/local/1'

module.exports = class LocalNet extends EventEmitter {
  constructor({
    dhtPort = DHT_PORT,
    beaconPort = BEACON_PORT,
    beaconHost = '255.255.255.255'
  } = {}) {
    super()
    this.dhtPort = dhtPort
    this.beaconPort = beaconPort
    this.beaconHost = beaconHost
    this.node = null // the bootstrap node, when hosting
    this.swarm = null // the local Hyperswarm, once a host is known
    this.bootstrap = null
    this.socket = null
    this.beacon = null
  }

  get role() {
    return this.node ? 'host' : this.swarm ? 'member' : null
  }

  // Listen for a host's beacon. Cheap, so every device does it from the start.
  listen() {
    if (this.socket) return
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    socket.on('message', (msg) => {
      try {
        const beacon = JSON.parse(b4a.toString(msg))
        if (beacon.magic === MAGIC) this.use({ host: beacon.host, port: beacon.port })
      } catch {}
    })
    socket.on('error', () => {}) // the port may be taken; hosting still works
    socket.bind(this.beaconPort)
    this.socket = socket
  }

  // Become the local network's bootstrap node and announce it
  async host() {
    if (this.node) return this.bootstrap
    const host = lanAddress()
    if (!host) throw new Error('Not connected to a local network')
    this.node = new DHT({ bootstrap: [], port: this.dhtPort, firewalled: false, ephemeral: false })
    await this.node.fullyBootstrapped()
    const port = this.node.address().port
    // A one-node DHT can't route announces; a second node on the host makes
    // the smallest network where peers find each other
    this.second = new DHT({ bootstrap: [{ host, port }], firewalled: false, ephemeral: false })
    await this.second.fullyBootstrapped()

    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    socket.bind(0, () => {
      socket.setBroadcast(true)
      const send = () => {
        const msg = b4a.from(JSON.stringify({ magic: MAGIC, host, port }))
        socket.send(msg, this.beaconPort, this.beaconHost)
      }
      send()
      this.beacon = setInterval(send, 2000)
    })
    this.beaconSocket = socket

    this.use({ host, port })
    return this.bootstrap
  }

  // Start the local swarm against a bootstrap node (from a beacon, or given)
  use(bootstrap) {
    if (this.swarm) return
    this.bootstrap = bootstrap
    this.swarm = new Hyperswarm({ bootstrap: [bootstrap] })
    this.emit('swarm', this.swarm)
  }

  async close() {
    clearInterval(this.beacon)
    if (this.beaconSocket) this.beaconSocket.close()
    if (this.socket) this.socket.close()
    if (this.swarm) await this.swarm.destroy()
    if (this.second) await this.second.destroy()
    if (this.node) await this.node.destroy()
    this.swarm = this.node = this.second = this.socket = this.beaconSocket = null
  }
}

// The first private IPv4 address: what other devices on the router can reach
function lanAddress() {
  const interfaces = os.networkInterfaces()
  for (const name of Object.keys(interfaces)) {
    for (const entry of interfaces[name] || []) {
      if (entry.family !== 'IPv4' && entry.family !== 4) continue
      if (entry.internal) continue
      if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address)) return entry.address
    }
  }
  return null
}

module.exports.lanAddress = lanAddress
