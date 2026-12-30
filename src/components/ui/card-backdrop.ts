import type { MouseEvent } from 'react';

// A backdrop press must not blur the editor (task titles and QA dates save on blur).
// Keep the card wrapper free of click handlers: touch hit testing can otherwise
// redirect a tap on a narrow backdrop to the nearest clickable wrapper.
export function keepCardFocus(event: MouseEvent<HTMLDivElement>) {
  if (event.target === event.currentTarget) event.preventDefault();
}
