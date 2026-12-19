import type { ReactNode, SVGProps } from 'react';

const ICONS = {
  home: (
    <>
      <path d="M3.5 9.6 10 3.8l6.5 5.8V16a.8.8 0 0 1-.8.8h-3.5v-4.3H7.8v4.3H4.3a.8.8 0 0 1-.8-.8Z" />
    </>
  ),
  projects: (
    <>
      <path d="M3.2 5.6a1 1 0 0 1 1-1h3l1.4 1.8h7.2a1 1 0 0 1 1 1v7.1a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1Z" />
      <path d="M3.4 9.4h13.2" />
    </>
  ),
  database: (
    <>
      <ellipse cx="10" cy="5.2" rx="5.8" ry="2.3" />
      <path d="M4.2 5.2v9.6c0 1.3 2.6 2.3 5.8 2.3s5.8-1 5.8-2.3V5.2" />
      <path d="M4.2 10c0 1.3 2.6 2.3 5.8 2.3s5.8-1 5.8-2.3" />
    </>
  ),
  shield: (
    <>
      <path d="M10 3.1 4.7 5v4.3c0 3.3 2.2 6 5.3 7.6 3.1-1.6 5.3-4.3 5.3-7.6V5Z" />
      <path d="m7.5 9.6 1.8 1.8 3.4-3.6" />
    </>
  ),
  book: (
    <>
      <path d="M4.1 4.3h4.2c1 0 1.7.8 1.7 1.7v10c0-.9-.8-1.7-1.7-1.7H4.1Z" />
      <path d="M15.9 4.3h-4.2c-1 0-1.7.8-1.7 1.7v10c0-.9.8-1.7 1.7-1.7h4.2Z" />
    </>
  ),
  code: (
    <>
      <path d="m7.4 6.2-3.9 3.9 3.9 3.9" />
      <path d="m12.6 6.2 3.9 3.9-3.9 3.9" />
      <path d="m11.2 4-2.4 12" />
    </>
  ),
  chart: (
    <>
      <path d="M4 16V9.2" />
      <path d="M8 16V5.2" />
      <path d="M12 16v-4.2" />
      <path d="M16 16V7.2" />
    </>
  ),
  workflow: (
    <>
      <rect x="3" y="3.4" width="5.2" height="4.4" rx="1" />
      <rect x="11.8" y="12.2" width="5.2" height="4.4" rx="1" />
      <path d="M8.2 5.6h2.2a2 2 0 0 1 2 2v4.6" />
      <path d="M12.4 14.4H9.6" />
    </>
  ),
  activity: (
    <>
      <path d="M3 10h3.3L8.6 4.6l2.7 10.9 2.1-5.5H17" />
    </>
  ),
  palette: (
    <>
      <path d="M10 3.1a6.9 6.9 0 1 0 0 13.8h1.2a1.4 1.4 0 0 0 0-2.8H10a1.9 1.9 0 0 1 0-3.8h4.3A2.7 2.7 0 0 0 17 7.6c0-2.6-3.1-4.5-7-4.5Z" />
      <circle cx="6.7" cy="7.3" r=".7" />
      <circle cx="10" cy="5.9" r=".7" />
      <circle cx="13.2" cy="7.4" r=".7" />
    </>
  ),
  menu: (
    <>
      <path d="M3.6 6h12.8" />
      <path d="M3.6 10h12.8" />
      <path d="M3.6 14h12.8" />
    </>
  ),
  close: (
    <>
      <path d="m5.2 5.2 9.6 9.6" />
      <path d="m14.8 5.2-9.6 9.6" />
    </>
  ),
  plus: (
    <>
      <path d="M10 4.2v11.6" />
      <path d="M4.2 10h11.6" />
    </>
  ),
  chevronLeft: <path d="m12.2 5.4-4.6 4.6 4.6 4.6" />,
  chevronRight: <path d="m7.8 5.4 4.6 4.6-4.6 4.6" />,
  chevronDown: <path d="m5.4 7.8 4.6 4.6 4.6-4.6" />,
  sparkles: (
    <>
      <path d="m9.4 3.4 1.4 4.8 4.8 1.4-4.8 1.4-1.4 4.8-1.4-4.8L3.2 9.6l4.8-1.4Z" />
      <path d="M15.6 3.2v2.6" />
      <path d="M14.3 4.5h2.6" />
    </>
  ),
  sun: (
    <>
      <circle cx="10" cy="10" r="3.2" />
      <path d="M10 3v1.4M10 15.6V17M3 10h1.4M15.6 10H17M5.1 5.1l1 1M13.9 13.9l1 1M14.9 5.1l-1 1M6.1 13.9l-1 1" />
    </>
  ),
  moon: <path d="M16.1 12.4A6.7 6.7 0 0 1 7.6 3.9 6.9 6.9 0 1 0 16.1 12.4Z" />,
  refresh: (
    <>
      <path d="M16.1 10a6.1 6.1 0 1 1-1.9-4.4" />
      <path d="M16.1 3.5V7h-3.5" />
    </>
  ),
  alert: (
    <>
      <path d="M10 3.6 17 16.2H3Z" />
      <path d="M10 8v3.4" />
      <path d="M10 14.1v.1" />
    </>
  ),
  check: (
    <>
      <circle cx="10" cy="10" r="6.9" />
      <path d="m6.9 10.2 2.1 2.1 4.2-4.4" />
    </>
  ),
  clock: (
    <>
      <circle cx="10" cy="10" r="6.9" />
      <path d="M10 6.1V10l2.7 1.6" />
    </>
  ),
  lock: (
    <>
      <rect x="4.6" y="8.6" width="10.8" height="7.6" rx="1.3" />
      <path d="M7.1 8.6V6.9a2.9 2.9 0 0 1 5.8 0v1.7" />
    </>
  ),
  terminal: (
    <>
      <rect x="3" y="4" width="14" height="12" rx="1.4" />
      <path d="m6.6 8 2.2 2-2.2 2" />
      <path d="M10.8 12h2.8" />
    </>
  ),
  search: (
    <>
      <circle cx="9" cy="9" r="4.8" />
      <path d="m12.6 12.6 3.4 3.4" />
    </>
  ),
  info: (
    <>
      <circle cx="10" cy="10" r="6.9" />
      <path d="M10 9v4.2" />
      <path d="M10 6.6v.1" />
    </>
  ),
  panelRight: (
    <>
      <rect x="3" y="4" width="14" height="12" rx="1.4" />
      <path d="M12.6 4v12" />
    </>
  ),
  layers: (
    <>
      <path d="m10 3.4 6.2 3.2L10 9.8 3.8 6.6Z" />
      <path d="m3.8 10 6.2 3.2 6.2-3.2" />
      <path d="m3.8 13.4 6.2 3.2 6.2-3.2" />
    </>
  ),
  arrowRight: (
    <>
      <path d="M4 10h11.4" />
      <path d="m11.8 6.4 3.6 3.6-3.6 3.6" />
    </>
  ),
  settings: (
    <>
      <circle cx="10" cy="10" r="2.4" />
      <path d="M10 3.2v2M10 14.8v2M3.2 10h2M14.8 10h2M5.2 5.2l1.4 1.4M13.4 13.4l1.4 1.4M14.8 5.2l-1.4 1.4M6.6 13.4l-1.4 1.4" />
    </>
  ),
  archive: (
    <>
      <rect x="3.4" y="4.2" width="13.2" height="3.2" rx="0.8" />
      <path d="M4.6 7.4v7.8a.8.8 0 0 0 .8.8h9.2a.8.8 0 0 0 .8-.8V7.4" />
      <path d="M8.2 10.4h3.6" />
    </>
  ),
  download: (
    <>
      <path d="M10 3.4v8.2" />
      <path d="m6.6 8.8 3.4 3.4 3.4-3.4" />
      <path d="M4.2 15.8h11.6" />
    </>
  ),
  upload: (
    <>
      <path d="M10 13.4V5.2" />
      <path d="m6.6 8.2 3.4-3.4 3.4 3.4" />
      <path d="M4.2 15.8h11.6" />
    </>
  ),
  edit: (
    <>
      <path d="m4.2 13.4-.6 2.8 2.8-.6 8.4-8.4-2.2-2.2Z" />
      <path d="m11.4 6.2 2.2 2.2" />
    </>
  ),
  file: (
    <>
      <path d="M5.4 3.4h6l3.2 3.2v10H5.4Z" />
      <path d="M11.4 3.4v3.2H14.6" />
    </>
  )
} as const;

export type IconName = keyof typeof ICONS;

export const ICON_NAMES = Object.keys(ICONS) as IconName[];

interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'name'> {
  name: IconName;
  size?: number;
}

export function Icon({ name, size = 16, className, ...rest }: IconProps): ReactNode {
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {ICONS[name]}
    </svg>
  );
}
