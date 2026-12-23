/**
 * `cmdDispatch` must send `resume` as `undefined` (not `false`) when `--resume` is absent, the
 * same way `getFlagOrUndefined` already treats `--web` — the dispatch job form refuses any
 * `resume` that isn't `undefined` or `true`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dispatchMock = vi.hoisted(() => vi.fn());

vi.mock('@kb/dispatch-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kb/dispatch-core')>();
  return { ...actual, dispatch: dispatchMock };
});

// dispatch-cli isn't a tsconfig.tests.json project reference — loaded by file-URL dynamic
// import, the same way tests/dispatch-surface.test.ts loads it.
async function loadRun(): Promise<(args: string[]) => Promise<number>> {
  const modulePath = join(process.cwd(), 'packages/dispatch-cli/src/run.ts');
  const mod = (await import(pathToFileURL(modulePath).href)) as { run: (args: string[]) => Promise<number> };
  return mod.run;
}

describe('cmdDispatch resume flag', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kb-dispatch-resume-'));
    dispatchMock.mockReset();
    dispatchMock.mockResolvedValue({ ok: false, error: 'INVALID_HANDOFF', message: 'stub' });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('sends no resume key (or resume: undefined) when --resume is absent', async () => {
    const run = await loadRun();
    await run([
      'dispatch', '--dir', dir, '--mode', 'redteam', '--title', 'T',
      '--acceptance', 'A', '--validation', 'true', '--json',
    ]);

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const recorded = dispatchMock.mock.calls[0][0] as { resume?: boolean };
    expect(recorded.resume).toBeUndefined();
  });

  it('sends resume: true when --resume is given', async () => {
    const run = await loadRun();
    await run(['dispatch', '--dir', dir, '--work-item', 'WK-9001', '--resume', '--json']);

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    const recorded = dispatchMock.mock.calls[0][0] as { resume?: boolean };
    expect(recorded.resume).toBe(true);
  });
});
