import { html } from '../node_modules/htm/preact/standalone.module.js'

// Lucide icons (ISC), one size and stroke everywhere
const paths = {
  mic: html`<path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" /><path
      d="M19 10v2a7 7 0 0 1-14 0v-2"
    /><path d="M12 19v3" />`,
  micOff: html`<path d="m2 2 20 20" /><path d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" /><path
      d="M5 10v2a7 7 0 0 0 12 5"
    /><path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" /><path d="M9 9v3a3 3 0 0 0 5.12 2.12" /><path
      d="M12 19v3"
    />`,
  plus: html`<path d="M5 12h14" /><path d="M12 5v14" />`,
  link: html`<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" /><path
      d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
    />`,
  copy: html`<rect width="14" height="14" x="8" y="8" rx="2" /><path
      d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"
    />`,
  check: html`<path d="M20 6 9 17l-5-5" />`,
  checks: html`<path d="M18 6 7 17l-5-5" /><path d="m22 10-7.5 7.5L13 16" />`,
  play: html`<path
    d="M7 4.5v15a1 1 0 0 0 1.52.85l12-7.5a1 1 0 0 0 0-1.7l-12-7.5A1 1 0 0 0 7 4.5Z"
  />`,
  pause: html`<rect x="14" y="4" width="4" height="16" rx="1" /><rect
      x="6"
      y="4"
      width="4"
      height="16"
      rx="1"
    />`,
  info: html`<circle cx="12" cy="12" r="10" /><path d="M12 16v-4" /><path d="M12 8h.01" />`,
  settings: html`<path d="M20 7h-9" /><path d="M14 17H5" /><circle cx="17" cy="17" r="3" /><circle
      cx="7"
      cy="7"
      r="3"
    />`,
  x: html`<path d="M18 6 6 18" /><path d="m6 6 12 12" />`,
  phone: html`<path
    d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"
  />`,
  paste: html`<rect width="8" height="4" x="8" y="2" rx="1" /><path
      d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"
    />`,
  leave: html`<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" /><path d="m16 17 5-5-5-5" /><path
      d="M21 12H9"
    />`,
  users: html`<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle
      cx="9"
      cy="7"
      r="4"
    /><path d="M22 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" />`,
  clock: html`<circle cx="12" cy="12" r="10" /><path d="M12 6v6l4 2" />`,
  alert: html`<path
      d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"
    /><path d="M12 9v4" /><path d="M12 17h.01" />`,
  restart: html`<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path
      d="M3 3v5h5"
    />`,
  replay: html`<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path
      d="M3 3v5h5"
    /><path d="m10 9 5 3-5 3z" />`,
  download: html`<path d="M12 15V3" /><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path
      d="m7 10 5 5 5-5"
    />`,
  arrow: html`<path d="M5 12h14" /><path d="m12 5 7 7-7 7" />`,
  relay: html`<path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9" /><path
      d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"
    /><circle cx="12" cy="12" r="2" /><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5" /><path
      d="M19.1 4.9C23 8.8 23 15.1 19.1 19"
    />`
}

export function Icon({ name, size = 16 }) {
  return html`<svg
    class="icon"
    width=${size}
    height=${size}
    viewBox="0 0 24 24"
    fill=${name === 'play' ? 'currentColor' : 'none'}
    stroke="currentColor"
    stroke-width="1.5"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    ${paths[name]}
  </svg>`
}

export function Mark({ size = 20 }) {
  return html`<svg class="mark" width=${size} height=${size} viewBox="0 0 32 32" aria-hidden="true">
    <path d="M10 3v6" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" />
    <rect x="6" y="8" width="20" height="21" rx="5.5" fill="currentColor" />
    <circle cx="16" cy="21.5" r="4" fill="var(--accent)" />
    <path
      d="M11 12.5h10M11 15.5h10"
      stroke="var(--bg)"
      stroke-width="1.5"
      stroke-linecap="round"
      opacity=".55"
    />
  </svg>`
}
