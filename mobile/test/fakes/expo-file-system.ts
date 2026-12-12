// The slice of expo-file-system's File API that src/audio.ts uses, in memory

export const Paths = { cache: 'file:///cache', document: { uri: 'file:///document' } }

export const files = new Map<string, Uint8Array>()

export class File {
  uri: string
  constructor(...parts: string[]) {
    this.uri = parts.join('/')
  }
  get exists() {
    return files.has(this.uri)
  }
  create() {
    files.set(this.uri, new Uint8Array())
  }
  write(bytes: Uint8Array) {
    files.set(this.uri, bytes)
  }
  bytes() {
    return Promise.resolve(files.get(this.uri) ?? new Uint8Array())
  }
}
