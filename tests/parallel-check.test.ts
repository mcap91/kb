import { describe, expect, it } from 'vitest';
import { checkPair, listField, overlaps, type Item } from '../scripts/parallel-check.js';

const item = (id: string, over: Partial<Item> = {}): Item => ({ id, dependsOn: [], blocks: [], writes: [`own/${id}`], reads: [], ...over });
const failed = (a: Item, b: Item): string[] => checkPair(a, b).filter((f) => !f.pass).map((f) => f.check);

describe('parallel-check', () => {
  it('passes two items with disjoint scopes and no link', () => {
    expect(failed(item('A', { writes: ['src/a.ts'], reads: ['src/a.ts'] }), item('B', { writes: ['src/b.ts'] }))).toEqual([]);
  });

  it('fails an item with no write scope: an unplanned item proves nothing', () => {
    expect(failed(item('A', { writes: [] }), item('B'))).toEqual(['scoped']);
  });

  it('fails a depends_on or blocks link in either direction', () => {
    expect(failed(item('A', { dependsOn: ['B'] }), item('B'))).toEqual(['dependency']);
    expect(failed(item('A'), item('B', { blocks: ['A'] }))).toEqual(['dependency']);
  });

  it('fails a path both write, including a file under the other\'s directory', () => {
    expect(failed(item('A', { writes: ['src/'] }), item('B', { writes: ['src/x.ts'] }))).toEqual(['shared-write']);
  });

  it('fails when one writes a path the other plan reads', () => {
    expect(failed(item('A', { writes: ['src/x.ts'] }), item('B', { reads: ['src'] }))).toEqual(['stale-plan']);
  });

  it('does not treat a shared name prefix as an overlap', () => {
    expect(overlaps('src/a', 'src/ab')).toBe(false);
    expect(overlaps('./src/a/', 'src/a/b.ts')).toBe(true);
  });

  it('reads inline and block list fields', () => {
    const fm = 'depends_on: [WK-1, "WK-2"]\nwrite_scope:\n  - a.ts\n  - b/\nblocks: []\n';
    expect(listField(fm, 'depends_on')).toEqual(['WK-1', 'WK-2']);
    expect(listField(fm, 'write_scope')).toEqual(['a.ts', 'b/']);
    expect(listField(fm, 'blocks')).toEqual([]);
    expect(listField(fm, 'repo_paths')).toEqual([]);
  });
});
