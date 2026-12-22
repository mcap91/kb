import { describe, expect, it } from 'vitest';
import { earlier, outlook, parseWindow, type Reading } from '../scripts/seat-watch.js';

const RESET = 1_800_000_000;
const at = (minute: number, used: number, resetsAt: number | null = RESET): Reading => ({ at: RESET - 18_000 + minute * 60, used, resetsAt });

describe('seat-watch', () => {
  it('keeps going with no earlier reading and room in the window', () => {
    const view = outlook(at(10, 40), undefined);
    expect(view).toMatchObject({ ratePerMin: null, minsToStop: null, closeDown: false });
  });

  it('closes down at the launch stop, with or without a rate', () => {
    expect(outlook(at(10, 87), undefined).closeDown).toBe(true);
    expect(outlook(at(10, 86), undefined).closeDown).toBe(false);
  });

  it('closes down early when the checkpoint arrives before the next wake', () => {
    // 1 point a minute: 79 % now is 89 % at a 10-minute wake and 94 % at a 15-minute wake.
    const view = outlook(at(20, 79), at(10, 69), 600);
    expect(view.ratePerMin).toBeCloseTo(1);
    expect(view.minsToStop).toBeCloseTo(8);
    expect(view.closeDown).toBe(false);
    expect(outlook(at(20, 79), at(10, 69), 900).closeDown).toBe(true);
    expect(outlook(at(20, 80), at(10, 70), 600).closeDown).toBe(true);
  });

  it('keeps going at a slow rate far from the stop', () => {
    expect(outlook(at(20, 30), at(10, 27)).closeDown).toBe(false);
  });

  it('takes the rate from the newest reading of the same window that is at least two minutes old', () => {
    const log = [at(0, 10), at(10, 20), at(19, 29)];
    expect(earlier(log, at(20, 30))).toEqual(at(10, 20));
    expect(earlier(log, at(25, 35))).toEqual(at(19, 29));
  });

  it('ignores a reading from another window, and one taken before a reset', () => {
    expect(earlier([at(10, 90, RESET - 18_000)], at(20, 5))).toBeUndefined();
    expect(earlier([at(10, 90)], at(20, 5))).toBeUndefined();
    expect(earlier([at(10, 20, null)], at(20, 30))).toBeUndefined();
  });

  it('reads a window file with no five-hour figure, or a half-written one, as a gap, not an error', () => {
    const now = RESET - 3_600;
    expect(parseWindow('{"context_window":{"used_percentage":12}}', now, now)).toHaveProperty('missing');
    expect(parseWindow('{"rate_limits":{"five_h', now, now)).toHaveProperty('missing');
    expect(parseWindow(JSON.stringify({ rate_limits: { five_hour: { used_percentage: 24, resets_at: RESET } } }), now - 5, now))
      .toEqual({ at: now - 5, used: 24, resetsAt: RESET, ageSeconds: 5 });
  });
});
