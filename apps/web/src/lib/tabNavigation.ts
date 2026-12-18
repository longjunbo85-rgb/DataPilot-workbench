import type { KeyboardEvent } from 'react';

/** Move the single tab stop, keeping a selected tab in view within a scrollable tab strip. */
export function navigateTabs(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.altKey || event.metaKey || event.ctrlKey || event.nativeEvent.isComposing) return;
  const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'));
  const current = tabs.indexOf(event.target as HTMLButtonElement);
  if (current < 0) return;
  let index = current;
  switch (event.key) {
    case 'ArrowLeft': index = (current + tabs.length - 1) % tabs.length; break;
    case 'ArrowRight': index = (current + 1) % tabs.length; break;
    case 'Home': index = 0; break;
    case 'End': index = tabs.length - 1; break;
    default: return;
  }
  event.preventDefault();
  const target = tabs[index];
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  target?.click();
}
