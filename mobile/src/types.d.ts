declare module 'b4a'
declare module 'framed-stream'
// bare-pack writes the bundle as a JS module exporting a string
declare module '*.bundle.js' {
  const bundle: string
  export default bundle
}
