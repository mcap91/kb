import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { getKbRoot } from '../packages/dispatch-core/src/paths.js';

describe('getKbRoot', () => {
  it('is the kb checkout: it holds contract/manifest.json', () => {
    expect(fs.existsSync(path.join(getKbRoot(), 'contract', 'manifest.json'))).toBe(true);
  });
});
