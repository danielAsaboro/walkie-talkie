// react-native-bare-kit runs a native Bare thread; Jest has none. Tests mock
// src/backend.ts instead, so this only keeps an accidental import harmless.

export class Worklet {
  IPC = { on() {}, write() {} }
  start() {}
}
