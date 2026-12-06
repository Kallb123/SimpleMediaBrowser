import { computeDropdownLayout } from '@/utils/dropdownLayout';

const NO_INSETS = { top: 0, bottom: 0, left: 0, right: 0 };

describe('computeDropdownLayout', () => {
  it('opens below with full height in a tall portrait window', () => {
    const r = computeDropdownLayout({
      anchor: { x: 20, y: 100, width: 150, height: 40 },
      windowWidth: 400,
      windowHeight: 800,
      contentHeight: 200,
      insets: NO_INSETS,
    });
    expect(r).toEqual({ top: 142, left: 20, width: 150, height: 200, placement: 'below' });
  });

  it('opens above on a short landscape window when the button is low', () => {
    const r = computeDropdownLayout({
      anchor: { x: 20, y: 250, width: 150, height: 40 },
      windowWidth: 740,
      windowHeight: 340,
      contentHeight: 300,
      insets: NO_INSETS,
    });
    // spaceBelow = 340 - 8 - 292 = 40; spaceAbove = 250 - 2 - 8 = 240
    expect(r.placement).toBe('above');
    expect(r.height).toBe(240);
    expect(r.top).toBe(250 - 2 - 240);
    expect(r.top).toBeGreaterThanOrEqual(8);
  });

  it('picks the larger side and caps height when neither fits', () => {
    const r = computeDropdownLayout({
      anchor: { x: 0, y: 100, width: 100, height: 40 },
      windowWidth: 400,
      windowHeight: 300,
      contentHeight: 1000,
      insets: NO_INSETS,
    });
    // spaceBelow = 300 - 8 - 142 = 150; spaceAbove = 100 - 2 - 8 = 90
    expect(r.placement).toBe('below');
    expect(r.height).toBe(150);

    const r2 = computeDropdownLayout({
      anchor: { x: 0, y: 200, width: 100, height: 40 },
      windowWidth: 400,
      windowHeight: 300,
      contentHeight: 1000,
      insets: NO_INSETS,
    });
    expect(r2.placement).toBe('above');
    expect(r2.height).toBe(190);
  });

  it('respects top and bottom insets', () => {
    const below = computeDropdownLayout({
      anchor: { x: 0, y: 100, width: 100, height: 40 },
      windowWidth: 400,
      windowHeight: 400,
      contentHeight: 1000,
      insets: { top: 30, bottom: 50, left: 0, right: 0 },
    });
    // spaceBelow = 400 - 50 - 8 - 142 = 200; spaceAbove = 100 - 2 - 38 = 60
    expect(below.placement).toBe('below');
    expect(below.height).toBe(200);
    expect(below.top + below.height).toBe(400 - 50 - 8);

    const above = computeDropdownLayout({
      anchor: { x: 0, y: 300, width: 100, height: 40 },
      windowWidth: 400,
      windowHeight: 400,
      contentHeight: 1000,
      insets: { top: 30, bottom: 50, left: 0, right: 0 },
    });
    expect(above.placement).toBe('above');
    expect(above.top).toBe(30 + 8);
  });

  it('clamps left when the anchor is near the right edge', () => {
    const r = computeDropdownLayout({
      anchor: { x: 350, y: 10, width: 100, height: 40 },
      windowWidth: 400,
      windowHeight: 800,
      contentHeight: 100,
      insets: { top: 0, bottom: 0, left: 0, right: 10 },
    });
    expect(r.left).toBe(400 - 10 - 8 - 100);
  });

  it('clamps left to the minimum when the anchor is off the left edge', () => {
    const r = computeDropdownLayout({
      anchor: { x: -20, y: 10, width: 100, height: 40 },
      windowWidth: 400,
      windowHeight: 800,
      contentHeight: 100,
      insets: { top: 0, bottom: 0, left: 5, right: 0 },
    });
    expect(r.left).toBe(13);
  });

  it('clamps width on a very narrow window', () => {
    const r = computeDropdownLayout({
      anchor: { x: 0, y: 10, width: 300, height: 40 },
      windowWidth: 200,
      windowHeight: 800,
      contentHeight: 100,
      insets: NO_INSETS,
    });
    expect(r.width).toBe(200 - 16);
    expect(r.left).toBe(8);

    const tiny = computeDropdownLayout({
      anchor: { x: 0, y: 10, width: 300, height: 40 },
      windowWidth: 10,
      windowHeight: 800,
      contentHeight: 100,
      insets: NO_INSETS,
    });
    expect(tiny.width).toBe(0);
  });

  it('never returns a negative height', () => {
    const r = computeDropdownLayout({
      anchor: { x: 0, y: 5, width: 100, height: 40 },
      windowWidth: 400,
      windowHeight: 50,
      contentHeight: 200,
      insets: NO_INSETS,
    });
    expect(r.height).toBe(0);
    expect(Object.is(r.height, -0)).toBe(false);
  });
});
