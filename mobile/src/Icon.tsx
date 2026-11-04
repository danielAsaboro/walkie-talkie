import Svg, { Circle, Path, Rect } from 'react-native-svg'

// Lucide icons (ISC), the same set and stroke as the desktop app
const icons: Record<string, (color: string) => any> = {
  mic: () => (
    <>
      <Path d='M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z' />
      <Path d='M19 10v2a7 7 0 0 1-14 0v-2' />
      <Path d='M12 19v3' />
    </>
  ),
  play: (color) => (
    <Path
      d='M7 4.5v15a1 1 0 0 0 1.52.85l12-7.5a1 1 0 0 0 0-1.7l-12-7.5A1 1 0 0 0 7 4.5Z'
      fill={color}
    />
  ),
  pause: () => (
    <>
      <Rect x='14' y='4' width='4' height='16' rx='1' />
      <Rect x='6' y='4' width='4' height='16' rx='1' />
    </>
  ),
  plus: () => (
    <>
      <Path d='M5 12h14' />
      <Path d='M12 5v14' />
    </>
  ),
  link: () => (
    <>
      <Path d='M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71' />
      <Path d='M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71' />
    </>
  ),
  replay: () => (
    <>
      <Path d='M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' />
      <Path d='M3 3v5h5' />
      <Path d='m10 9 5 3-5 3z' />
    </>
  ),
  info: () => (
    <>
      <Circle cx='12' cy='12' r='10' />
      <Path d='M12 16v-4' />
      <Path d='M12 8h.01' />
    </>
  ),
  settings: () => (
    <>
      <Path d='M20 7h-9' />
      <Path d='M14 17H5' />
      <Circle cx='17' cy='17' r='3' />
      <Circle cx='7' cy='7' r='3' />
    </>
  )
}

export function Icon({ name, size = 18, color }: { name: string; size?: number; color: string }) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke={color}
      strokeWidth={1.75}
      strokeLinecap='round'
      strokeLinejoin='round'
    >
      {icons[name](color)}
    </Svg>
  )
}
