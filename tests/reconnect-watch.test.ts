import { describe, expect, it } from 'vitest';
import { looksBusy, pickPane, reconnected, step, type PaneRow, type Watch } from '../scripts/reconnect-watch.js';

const fresh: Watch = { baseline: 'aaa', seen: 'aaa', changedAt: null };
const GRACE = 90;

describe('reconnect-watch', () => {
  it('is never due while the trees match what the server loaded', () => {
    expect(step(fresh, 'aaa', 1_000, GRACE)).toEqual({ watch: fresh, due: false });
    expect(step(fresh, 'aaa', 9_000, GRACE).due).toBe(false);
  });

  it('is due only after the changed trees stayed unchanged for the grace time', () => {
    const changed = step(fresh, 'bbb', 1_000, GRACE);
    expect(changed).toEqual({ watch: { baseline: 'aaa', seen: 'bbb', changedAt: 1_000 }, due: false });
    expect(step(changed.watch, 'bbb', 1_089, GRACE).due).toBe(false);
    expect(step(changed.watch, 'bbb', 1_090, GRACE).due).toBe(true);
  });

  it('starts the grace time again when the trees change again', () => {
    const first = step(fresh, 'bbb', 1_000, GRACE).watch;
    const second = step(first, 'ccc', 1_080, GRACE);
    expect(second).toEqual({ watch: { baseline: 'aaa', seen: 'ccc', changedAt: 1_080 }, due: false });
    expect(step(second.watch, 'ccc', 1_100, GRACE).due).toBe(false);
    expect(step(second.watch, 'ccc', 1_170, GRACE).due).toBe(true);
  });

  it('drops the change when the trees return to what the server loaded', () => {
    const changed = step(fresh, 'bbb', 1_000, GRACE).watch;
    expect(step(changed, 'aaa', 1_050, GRACE)).toEqual({ watch: fresh, due: false });
  });

  it('takes the code last seen as the server code after a reconnect', () => {
    const changed = step(fresh, 'bbb', 1_000, GRACE).watch;
    const after = reconnected(changed);
    expect(after).toEqual({ baseline: 'bbb', seen: 'bbb', changedAt: null });
    expect(step(after, 'bbb', 5_000, GRACE).due).toBe(false);
  });

  // Lines captured from a Claude Code 2.1.290 pane.
  const box = ['────────', '❯ ', '────────', '  ⏵⏵ auto mode on · 1 shell · ← 1 agent'];
  const pane = (...lines: string[]): string => [...lines, ...box].join('\n');

  it('reads a spinner line with a timer at the bottom of the pane as a turn in progress', () => {
    expect(looksBusy(pane('✶ Transmuting… (16s · ↓ 1.9k tokens · thought for 4s)'))).toBe(true);
    expect(looksBusy(pane('✶ Swooping… (1m 36s · ↓ 2.0k tokens · still thinking with high effort)'))).toBe(true);
    expect(looksBusy(pane('✻ Pondering…'))).toBe(true);
    expect(looksBusy(pane('· Working… (esc to interrupt)'))).toBe(true);
  });

  it('reads a prompt that waits on a background agent, and plain output, as idle', () => {
    expect(looksBusy(pane('✻ Waiting for 1 background agent to finish'))).toBe(false);
    expect(looksBusy(pane('● Bash(git status --short)', '  ⎿  … +6 lines (ctrl+o to expand)', '● The server is fresh.'))).toBe(false);
    expect(looksBusy(pane())).toBe(false);
  });

  it('ignores a spinner line that scrolled up into older output', () => {
    const older = ['✶ Transmuting… (16s · ↓ 1.9k tokens)', ...Array.from({ length: 20 }, (_, i) => `● line ${i}`)];
    expect(looksBusy(pane(...older))).toBe(false);
  });

  const shell: PaneRow = { id: '%0', command: 'bash', where: '0:1.1' };
  const app: PaneRow = { id: '%3', command: 'claude', where: 'kb:1.1' };

  it('picks the only pane that runs Claude Code when none is named', () => {
    expect(pickPane([shell, app], null)).toEqual({ id: '%3' });
  });

  it('refuses when no pane runs Claude Code, or when several do and none is named', () => {
    expect(pickPane([shell], null)).toHaveProperty('error');
    expect(pickPane([], null)).toHaveProperty('error');
    expect(pickPane([app, { ...app, id: '%4', where: 'kb:2.1' }], null)).toHaveProperty('error');
  });

  it('never picks a named pane that runs another program, or one that does not exist', () => {
    expect(pickPane([shell, app], '%0')).toHaveProperty('error');
    expect(pickPane([shell, app], '')).toHaveProperty('error');
    expect(pickPane([shell, app], '%3')).toEqual({ id: '%3' });
  });
});
