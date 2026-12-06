/** The button the menu hangs off, in window coordinates (as from View.measureInWindow). */
export interface DropdownAnchor {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DropdownLayoutInput {
  anchor: DropdownAnchor;
  windowWidth: number;
  windowHeight: number;
  /** Full height the menu's content would need, unscrolled. */
  contentHeight: number;
  /** Safe-area insets to keep the menu clear of system bars / cutouts. */
  insets: { top: number; bottom: number; left: number; right: number };
  /** Space between the button and the menu. Default 2. */
  gap?: number;
  /** Minimum distance kept from the window/safe-area edges. Default 8. */
  margin?: number;
}

export interface DropdownLayout {
  top: number;
  left: number;
  width: number;
  /** Height to give the menu; when smaller than contentHeight the menu scrolls. */
  height: number;
  placement: 'below' | 'above';
}

/**
 * Positions a dropdown menu against the CURRENT window size, so it stays
 * correct after rotation and on short landscape windows (a stale window
 * height otherwise pushes the menu off-screen). Prefers opening below the
 * button, flips above when that fits better, and caps the height to the
 * available space so the menu scrolls when it can't fit.
 */
export function computeDropdownLayout(input: DropdownLayoutInput): DropdownLayout {
  const { anchor, windowWidth, windowHeight, contentHeight, insets } = input;
  const gap = input.gap ?? 2;
  const margin = input.margin ?? 8;

  const spaceBelow = windowHeight - insets.bottom - margin - (anchor.y + anchor.height + gap);
  const spaceAbove = anchor.y - gap - (insets.top + margin);

  const below = contentHeight <= spaceBelow || !(spaceAbove > spaceBelow);
  const space = below ? spaceBelow : spaceAbove;
  const height = Math.max(0, Math.min(contentHeight, space));
  const top = below ? anchor.y + anchor.height + gap : anchor.y - gap - height;

  const width = Math.max(
    0,
    Math.min(anchor.width, windowWidth - insets.left - insets.right - 2 * margin),
  );
  const minLeft = insets.left + margin;
  const maxLeft = windowWidth - insets.right - margin - width;
  const left = maxLeft < minLeft ? minLeft : Math.min(Math.max(anchor.x, minLeft), maxLeft);

  return { top, left, width, height, placement: below ? 'below' : 'above' };
}
