/**
 * Golden JUnit capture fixture. Never run by the suite proper (`vitest.config.ts`'s
 * `include` is `tests/**\/*.test.ts`; this file's name does not match); run only through this
 * directory's own `vitest.config.ts` to produce `vitest-report.xml`. Typechecked like any other
 * source file.
 */
import { describe, expect, it } from 'vitest';

it('parses a & b < c', () => {
  expect(1 + 1).toBe(2);
});

it('fails on purpose', () => {
  expect(1).toBe(2);
});

it.skip('is skipped on purpose', () => {
  expect(true).toBe(false);
});

describe('a nested group', () => {
  it('passes inside a nested describe', () => {
    expect(true).toBe(true);
  });
});
