const { getDefaultConfig } = require('expo/metro-config')

const config = getDefaultConfig(__dirname)
// Keep Metro out of the worklet: it is bundled separately by bare-pack.
config.resolver.blockList = [/worklet\/.*/]

module.exports = config
