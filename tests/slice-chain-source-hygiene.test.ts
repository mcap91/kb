import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function readRepoFile(repoRelativePath: string): string {
  return readFileSync(resolve(__dirname, '..', repoRelativePath), 'utf8');
}

describe('judgmentsRecord doc comment reflects when the record is committed', () => {
  it('merge-delivery.ts no longer limits judgmentsRecord to "a review had findings" alone', () => {
    const source = readRepoFile('packages/dispatch-core/src/merge-delivery.ts');
    expect(source).not.toContain('set only when a review had findings');
  });

  it('the doc comment directly above judgmentsRecord mentions slicesNotRequired', () => {
    const lines = readRepoFile('packages/dispatch-core/src/merge-delivery.ts').split('\n');
    const fieldIndex = lines.findIndex((line) => line.trim().startsWith('judgmentsRecord?: string;'));
    expect(fieldIndex).toBeGreaterThan(0);
    const commentLine = lines[fieldIndex - 1] ?? '';
    expect(commentLine).toContain('slicesNotRequired');
  });
});
