// Zustand's `useStore` for Preact without a bundler. zustand/react imports
// `react`, which nothing here resolves, and htm's Preact build has no
// useSyncExternalStore, so this subscribes with useEffect and re-renders only
// when the selected slice changes under `equal` (Object.is, or shallow for a
// selector that builds an object or array).

import { useEffect, useReducer, useRef } from '../node_modules/htm/preact/standalone.module.js'
import { shallow } from '../node_modules/zustand/esm/vanilla/shallow.mjs'

export { shallow }

export function useStore(store, selector, equal = Object.is) {
  const [, rerender] = useReducer((n) => n + 1, 0)
  const slice = selector(store.getState())
  // The listener compares against what was last rendered, with the latest
  // selector, so a selector that closes over props never reads stale
  const latest = useRef()
  latest.current = { selector, equal, slice }

  useEffect(() => {
    const check = () => {
      const { selector, equal, slice } = latest.current
      if (!equal(slice, selector(store.getState()))) rerender()
    }
    const off = store.subscribe(check)
    // Catch a change between the render and this subscription
    check()
    return off
  }, [store])

  return slice
}
