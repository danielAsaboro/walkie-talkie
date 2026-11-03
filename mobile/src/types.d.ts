declare module 'b4a'
declare module 'framed-stream'
declare module '*.bundle.js' {
  const bundle: Uint8Array | string
  export default bundle
}
