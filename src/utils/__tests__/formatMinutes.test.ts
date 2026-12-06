import { formatMinutes } from '@/utils/formatMinutes';

describe('formatMinutes', () => {
  it('rounds to the nearest minute', () => {
    expect(formatMinutes(42 * 60)).toBe('42 min');
    expect(formatMinutes(89)).toBe('1 min');
    expect(formatMinutes(90)).toBe('2 min');
  });

  it('never shows less than one minute', () => {
    expect(formatMinutes(20)).toBe('1 min');
    expect(formatMinutes(0.5)).toBe('1 min');
  });

  it('keeps long files in minutes', () => {
    expect(formatMinutes(2 * 3600)).toBe('120 min');
  });

  it('returns null for unusable input', () => {
    expect(formatMinutes(0)).toBeNull();
    expect(formatMinutes(-5)).toBeNull();
    expect(formatMinutes(NaN)).toBeNull();
    expect(formatMinutes(Infinity)).toBeNull();
  });
});
