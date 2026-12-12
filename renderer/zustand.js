// Zustand's vanilla build, loaded by path: the renderer has no bundler, and
// zustand/react would need `react`. store.js imports from here so the same
// file runs on the iPad, where mobile/src/zustand.js imports the package.

export { createStore } from '../node_modules/zustand/esm/vanilla.mjs'
export { subscribeWithSelector } from '../node_modules/zustand/esm/middleware.mjs'
export { shallow } from '../node_modules/zustand/esm/vanilla/shallow.mjs'
