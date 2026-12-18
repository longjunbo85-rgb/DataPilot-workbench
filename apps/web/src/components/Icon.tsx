import type { ReactNode, SVGProps } from 'react';

const ICONS = {
  home: "⌂",
  projects: "▤",
  database: "▱",
  shield: "◇",
  book: "▥",
  code: "‹›",
  chart: "▥",
  workflow: "↪",
  activity: "∿",
  palette: "◐",
  menu: "≡",
  close: "×",
  plus: "+",
  chevronLeft: "‹",
  chevronRight: "›",
  chevronDown: "⌄",
  sparkles: "✦",
  sun: "☼",
  moon: "◔",
  refresh: "↺",
  alert: "!",
  check: "✓",
  clock: "◷",
  lock: "■",
  terminal: "›_",
  search: "⌕",
  info: "i",
  panelRight: "▥",
  layers: "≋",
  arrowRight: "→",
  settings: "≡",
  archive: "□",
  download: "↓",
  upload: "↑",
  edit: "⁄",
  file: "▯",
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
      <text x="10" y="14" textAnchor="middle" fontFamily="system-ui, sans-serif" fontSize="14" fill="currentColor" stroke="none">{ICONS[name]}</text>
    </svg>
  );
}
