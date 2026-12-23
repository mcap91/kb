/**
 * The assembled worker prompt of nine fixed handoffs, pinned by SHA-256. The hashes were taken
 * with the assembler before the worker prose moved out of code into agents/; a hash that
 * differs prints the assembled text. A change to a worker's wording on purpose re-takes the
 * hashes in the same change, and names the changed text.
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';

import { CASES, assembleCase, handoff } from './helpers/assemble-cases.js';

const HASHES: Record<string, string> = {
  'implement pi': 'd19bb3c2350b499f6e012671a32f610ebb35bc33d015feae4f07f753ac69f4a5',
  'implement claude with fixup_context': '16e7b044141996925ddfb93d5719057111d91d6de6f436506cbb9f15a7567c06',
  'implement codex': 'c0a0f250c622c7d1dc1921ee8389b51f116dd74b53ee15581ad93d554f8366f5',
  'implement resumed, with a data mount and an export mount': 'e997d6e3d371d01dadd4d30b67451a2acfcd4736de6554ce511b9c5f89c14fec',
  'code_review with review evidence': 'c46716ba93dc09915a4c285ce2a710bb1e3cb3153f6dfed4cdb8d4a3effe65ae',
  'code_review with fixup_context': '3c19febd7a614feffa4f0af59b1e356e1dbdd7f15f70b287bdaf0da011bb5171',
  'redteam': '39f60d64adac61ea491a55b1f1bef7b914051afbb1318f3ca5453a52e7fb2139',
  'research': 'aedadf553998ab385f3f9dd3084f814d6b635c3eb932cddc3b0fc85fa5c027e5',
  'explore_code': '1f6ff704753972596ab8c033fa4d01c342558c47e282ab23671bdb67b5a49b09',
};

describe('assembled worker prompts', () => {
  for (const c of CASES) {
    it(`${c.name}: the SHA-256 is unchanged`, async () => {
      const { text } = await assembleCase(c);
      const sha = createHash('sha256').update(text).digest('hex');
      if (sha !== HASHES[c.name]) console.log(`--- ${c.name} (${sha}) ---\n${text}\n--- end ---`);
      expect(sha).toBe(HASHES[c.name]);
    });
  }
});

// Why: a string replacement expands `$&` and `$'` in a ref name; the ref must reach the prompt as written.
describe('the code_review base ref', () => {
  it('reaches the prompt literally, even with replacement patterns in it', async () => {
    const content = handoff('HO-9010', 'code_review').replace('base_ref: dispatch/WK-9001', () => "base_ref: \"dispatch/a$&b$'c\"");
    const { text } = await assembleCase({ id: 'HO-9010', content, opts: {} });
    expect(text).toContain("dispatch/a$&b$'c");
  });
});
