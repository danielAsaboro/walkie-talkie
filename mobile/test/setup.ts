// SafeAreaProvider renders nothing until the native side reports insets,
// which never happens under Jest; the library ships this mock for that.

import { jest } from '@jest/globals'

jest.mock(
  'react-native-safe-area-context',
  () => require('react-native-safe-area-context/jest/mock').default
)
