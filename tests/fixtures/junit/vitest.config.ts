/**
 * Golden JUnit capture config. Produces the fixed `vitest-report.xml` this
 * directory ships, committed unedited. Regenerate with, from the repository root:
 *
 *   npx vitest run --config tests/fixtures/junit/vitest.config.ts
 *
 * (exits non-zero: `sample.fixture.ts` has one test that fails by design.) `hostname: 'localhost'`
 * on the junit reporter keeps the machine name that produced the report out of the committed file.
 */
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    root: resolve(__dirname, '..', '..', '..'),
    include: ['tests/fixtures/junit/sample.fixture.ts'],
    reporters: [['junit', { hostname: 'localhost' }]],
    outputFile: { junit: 'tests/fixtures/junit/vitest-report.xml' },
  },
});
