// Zustand for the shared store (src/store.js, copied from renderer/store.js by
// `npm run sync`). The Mac renderer has its own renderer/zustand.js that loads
// the same functions by path, having no bundler.

export { createStore } from 'zustand/vanilla'
export { subscribeWithSelector } from 'zustand/middleware'
export { shallow } from 'zustand/vanilla/shallow'
