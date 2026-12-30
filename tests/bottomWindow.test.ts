import { describe, expect, it } from 'vitest';
import { defaultBottomHeight } from '../src/ui/bottomWindow';

describe('defaultBottomHeight', () => {
  it('keeps the chart dominant on desktop', () => {
    expect(defaultBottomHeight(900, 1440)).toBe(288);
    expect(defaultBottomHeight(1200, 1440)).toBe(300);
  });
  it('is sensible on mobile', () => {
    expect(defaultBottomHeight(844, 390)).toBe(300);
    expect(defaultBottomHeight(667, 375)).toBe(253);
  });
});
