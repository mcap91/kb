/**
 * Comments and test headers carry no real work-item record id paired with a slice
 * reference (shape `<prefix>-NNNN sN`, e.g. "WK-0412 s2"). Provenance belongs in git
 * history and the wiki, not the artifact; made-up fixture ids (WK-0001, WK-9xxx, ...)
 * are unaffected since this pattern requires an adjoining slice reference.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const RECORD_ID_SLICE_PATTERN = /\b(WK|IN|DEC|SRC|PLN|VAL)-\d{4},? s\d+\b/;
const RECORD_ID_PATTERN = /\b(WK|IN|DEC|SRC|PLN|VAL)-\d{4}\b/;

const SOURCE_FILES = [
  'packages/dispatch-core/src/abandon-delivery.ts',
  'packages/dispatch-core/src/admission.ts',
  'packages/dispatch-core/src/errors.ts',
  'packages/dispatch-core/src/index.ts',
  'packages/dispatch-core/src/run-state.ts',
  'packages/dispatch-core/src/dispatch-background.ts',
  'packages/dispatch-core/src/work-item-chain.ts',
  'packages/dispatch-core/src/create-handoff.ts',
  'packages/dispatch-core/src/derive-review.ts',
  'packages/dispatch-core/src/merge-delivery.ts',
  'packages/dispatch-mcp/src/tools.ts',
  'packages/dispatch-mcp/src/create-server.ts',
  'tests/abandon-delivery.test.ts',
  'tests/create-handoff-fixup-context.test.ts',
  'tests/create-handoff-slice.test.ts',
  'tests/dispatch-v2-admission.test.ts',
  'tests/dispatch-v2-base-drift.test.ts',
  'tests/dispatch-v2-s6a.test.ts',
  'tests/dispatch-v2-slice-admission.test.ts',
  'tests/work-item-chain.test.ts',
  'tests/merge-delivery.test.ts',
  'tests/derive-review.test.ts',
  'tests/dispatch-mcp-instructions.test.ts',
  'tests/slices-contract-text.test.ts',
  'tests/dispatch-v2-config.test.ts',
  'tests/interface-smoke.test.ts',
];

function readRepoFile(repoRelativePath: string): string {
  return readFileSync(resolve(__dirname, '..', repoRelativePath), 'utf8');
}

describe('no record id paired with a slice reference in code or tests', () => {
  for (const file of SOURCE_FILES) {
    it(`${file} names no record id with a slice reference`, () => {
      const lines = readRepoFile(file).split('\n');
      const offenders: string[] = [];
      lines.forEach((line, index) => {
        if (RECORD_ID_SLICE_PATTERN.test(line)) {
          offenders.push(`${file}:${index + 1}: ${line.trim()}`);
        }
      });
      expect(offenders).toEqual([]);
    });
  }

  it('tests/abandon-delivery.test.ts header carries no record id', () => {
    const lines = readRepoFile('tests/abandon-delivery.test.ts').split('\n');
    const headerLine = lines[3] ?? '';
    expect(RECORD_ID_PATTERN.test(headerLine)).toBe(false);
  });
});
