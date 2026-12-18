// WK-0123 — granular per-field token capture + on-the-fly cost estimation.
import { describe, expect, it, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { parseCodexOutput, mapCodexUsageToWorkerUsageDetail } from '../packages/dispatch-core/src/adapters/codex.js';
import { parseClaudeOutput } from '../packages/dispatch-core/src/adapters/claude.js';
import { parsePiOutput } from '../packages/dispatch-core/src/adapters/pi.js';
import {
  writeResponseDoc,
  computeEstCostUsd,
  loadTokenRates,
  resolveRateKey,
  selectClaudeRateModelId,
  type WorkerUsageDetail,
  type TokenRateEntry,
  type RateTableLoad,
  type ProviderCostCoverage,
  type CaptureOpts,
} from '../packages/dispatch-core/src/capture.js';
import { loadBackendsTable } from '../packages/dispatch-core/src/repo-config.js';
import type { DeliveryOutcome } from '../packages/dispatch-core/src/delivery.js';

const REPO_ROOT = join(__dirname, '..');
const FIXTURES_DIR = join(REPO_ROOT, 'tests', 'fixtures');

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

const NO_OP_DELIVERY: DeliveryOutcome = {
  status: 'delivered',
  branch: 'dispatch/HO-9999',
  commitSha: 'deadbeef',
  changedFiles: ['src/foo.ts'],
};

// Test seam (item 6): a pinned, explicit rate table so a vendored-table
// refresh never changes one of these tests' expected figures.
function rateTableLoad(rows: Record<string, Partial<TokenRateEntry>>): RateTableLoad {
  const full: Record<string, TokenRateEntry> = {};
  for (const [key, entry] of Object.entries(rows)) {
    full[key] = {
      input_per_1m: entry.input_per_1m ?? null,
      output_per_1m: entry.output_per_1m ?? null,
      cache_read_per_1m: entry.cache_read_per_1m ?? null,
      cache_write_per_1m: entry.cache_write_per_1m ?? null,
      cache_write_1h_per_1m: entry.cache_write_1h_per_1m ?? null,
    };
  }
  return { state: 'ok', captured: null, rows: full };
}

// ---------------------------------------------------------------------------
// contract/token-rates.json — loadTokenRates
// ---------------------------------------------------------------------------

describe('capture.ts — loadTokenRates', () => {
  // The only test in this file (or tests/provider-usage.test.ts) that reads the vendored
  // contract/token-rates.json — every other test pins its own rate table through this
  // module's seam (RateTableLoad), so a table refresh (scripts/refresh-token-rates.mjs)
  // never changes a pinned expected figure. This one checks shape and stamp only, never
  // a specific price.
  it('loads the vendored contract/token-rates.json: every rate is a number, metadata keys never surface as rows, and the stamp has the right shape', () => {
    const load = loadTokenRates();
    expect(load.state).toBe('ok');
    if (load.state !== 'ok') return;
    expect(load.captured).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Metadata keys (_source/_captured/_notes) must not surface as model rows.
    expect(load.rows['_source']).toBeUndefined();
    expect(load.rows['_captured']).toBeUndefined();

    const raw = JSON.parse(readFileSync(join(REPO_ROOT, 'contract', 'token-rates.json'), 'utf8'));
    expect(raw._upstream_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(raw._upstream_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(raw._captured).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const [key, value] of Object.entries(raw)) {
      if (key.startsWith('_')) continue;
      for (const rate of Object.values(value as Record<string, unknown>)) {
        expect(typeof rate).toBe('number');
      }
    }
  });

  it('an unreadable table (missing or malformed) never throws, and the response doc names the cause instead of silently pricing to unavailable', async () => {
    const missing: RateTableLoad = { state: 'unreadable', cause: 'missing' };
    const malformed: RateTableLoad = { state: 'unreadable', cause: 'malformed' };
    const usage: WorkerUsageDetail = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: null,
      reasoningTokens: null,
      totalTokens: 150,
      costUsd: null,
    };
    expect(computeEstCostUsd(usage, 'claude-sonnet-5', 'api', undefined, missing)).toBe('unavailable (table_unreadable)');
    expect(computeEstCostUsd(usage, 'claude-sonnet-5', 'api', undefined, malformed)).toBe('unavailable (table_unreadable)');

    const runDir = await createTempDir('kb-token-detail-table-unreadable-');
    try {
      const result = await writeResponseDoc({
        runDir,
        handoff: { id: 'HO-9999', title: 'unreadable rate table', mode: 'implement' },
        delivery: NO_OP_DELIVERY,
        piResult: { outcome: 'completed', usage },
        modelId: 'claude-sonnet-5',
        billing: 'api',
        isolationBackend: 'bwrap',
        rateTableLoad: missing,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.responseContent).toContain('| rate_table | unreadable (missing) |');
      expect(result.data.responseContent).toContain('| est_cost_usd | unavailable (table_unreadable) |');
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });

  it('a readable table names its own capture date in the rate_table row', async () => {
    const readable: RateTableLoad = {
      state: 'ok',
      captured: '2026-11-03',
      rows: { 'claude-sonnet-5': { input_per_1m: 2, output_per_1m: 10, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5, cache_write_1h_per_1m: null } },
    };
    const usage: WorkerUsageDetail = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: null,
      reasoningTokens: null,
      totalTokens: 150,
      costUsd: null,
    };
    const runDir = await createTempDir('kb-token-detail-table-readable-');
    try {
      const result = await writeResponseDoc({
        runDir,
        handoff: { id: 'HO-9999', title: 'readable rate table', mode: 'implement' },
        delivery: NO_OP_DELIVERY,
        piResult: { outcome: 'completed', usage },
        modelId: 'claude-sonnet-5',
        billing: 'api',
        isolationBackend: 'bwrap',
        rateTableLoad: readable,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data.responseContent).toContain('| rate_table | captured 2026-11-03 |');
    } finally {
      await rm(runDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Codex family — per-field capture from the real golden fixture
// ---------------------------------------------------------------------------

describe('WK-0123 — Codex family per-field token capture', () => {
  it('parseCodexOutput reports the full usage frame from the golden fixture', () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'codex-exec-output-stream-json.jsonl'), 'utf8');
    const result = parseCodexOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { usage } = result.data;
    if (!usage) throw new Error('expected a turn.completed usage object');

    // Verbatim from the real capture (also asserted, less exhaustively, by
    // dispatch-v2-adapters.test.ts).
    expect(usage.inputTokens).toBe(92367);
    expect(usage.cachedInputTokens).toBe(83584);
    expect(usage.cacheWriteInputTokens).toBe(0);
    expect(usage.outputTokens).toBe(1659);
    expect(usage.reasoningOutputTokens).toBe(558);
  });

  let runDir: string | undefined;
  afterEach(async () => {
    if (runDir) await rm(runDir, { recursive: true, force: true });
    runDir = undefined;
  });

  // gpt-5.6-terra rates pinned via the test seam (item 6) so a vendored-table
  // refresh never changes this test's expected figures.
  const GPT_5_6_TERRA_RATES = rateTableLoad({
    'gpt-5.6-terra': { input_per_1m: 2.0, output_per_1m: 12.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
  });

  it('writeResponseDoc renders every Codex field in ## Token Detail via the one mapping function — every category counted once ($0.0542, not the old double-counted $0.2214); Codex never reports a bill, so cost_usd is null (not_reported), never an evidenced 0', async () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'codex-exec-output-stream-json.jsonl'), 'utf8');
    const parsed = parseCodexOutput(stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // No hand-rolled mapping — the one exported function pipeline.ts also calls.
    const usage = mapCodexUsageToWorkerUsageDetail(parsed.data.usage);
    expect(usage.inputTokens).toBe(8783); // 92367 - 83584 - 0, not the raw 92367
    expect(usage.totalTokens).toBe(92367 + 1659);

    runDir = await createTempDir('kb-token-detail-codex-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'Codex token detail', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'codex-saas/gpt-5.6-terra',
      modelId: 'gpt-5.6-terra',
      billing: 'api',
      isolationBackend: 'bwrap',
      rateTableLoad: GPT_5_6_TERRA_RATES,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { responseContent } = result.data;
    expect(responseContent).toContain(`total_tokens: ${92367 + 1659}`);
    expect(responseContent).toContain('cost_usd: null');
    expect(responseContent).toContain('cost_usd_reason: not_reported');

    expect(responseContent).toContain('## Token Detail');
    expect(responseContent).toContain('| input_tokens | 8,783 |');
    expect(responseContent).toContain('| output_tokens | 1,659 |');
    expect(responseContent).toContain('| cache_read_tokens | 83,584 |');
    expect(responseContent).toContain('| cache_write_tokens | 0 |');
    expect(responseContent).toContain('| cache_write_1h_tokens | — |');
    expect(responseContent).toContain('| reasoning_tokens | 558 |');
    expect(responseContent).toContain(`| total_tokens | ${(92367 + 1659).toLocaleString('en-US')} |`);
    expect(responseContent).toContain('| cost_usd | — (not_reported) |');
    // (8,783 x 2.00 + 83,584 x 0.20 + 0 x 2.50 + 1,659 x 12.00) / 1,000,000.
    expect(responseContent).toContain('| est_cost_usd | $0.0542 |');
  });

  it('bite proof: using the raw (pre-subtraction) input_tokens as input instead of the normalized figure inflates est_cost_usd far past $0.0542', () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'codex-exec-output-stream-json.jsonl'), 'utf8');
    const parsed = parseCodexOutput(stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const raw = parsed.data.usage;
    if (!raw) throw new Error('expected usage');

    // The bug this slice fixes: pricing the RAW (cache-inclusive) input_tokens
    // instead of the normalized (cache-subtracted) figure.
    const doubleCountedUsage: WorkerUsageDetail = {
      inputTokens: raw.inputTokens,
      outputTokens: raw.outputTokens,
      cacheReadTokens: raw.cachedInputTokens,
      cacheWriteTokens: raw.cacheWriteInputTokens,
      cacheWrite1hTokens: null,
      reasoningTokens: raw.reasoningOutputTokens,
      totalTokens: raw.inputTokens + raw.outputTokens,
      costUsd: 0,
    };
    const inflatedEstimate = computeEstCostUsd(doubleCountedUsage, 'gpt-5.6-terra', 'api', undefined, GPT_5_6_TERRA_RATES);
    expect(inflatedEstimate).toBe('$0.2214'); // observed: the old double-counted figure

    const correctedUsage = mapCodexUsageToWorkerUsageDetail(raw);
    const correctedEstimate = computeEstCostUsd(correctedUsage, 'gpt-5.6-terra', 'api', undefined, GPT_5_6_TERRA_RATES);
    expect(correctedEstimate).toBe('$0.0542'); // observed: after restoring the normalized mapping
  });

  it('renders one real Codex run\'s recorded cache-write counters correctly ($9.4613, not a double count)', async () => {
    // These counters are the turn.completed usage object of one real Codex
    // run, as recorded (counters only — no stream file of that run is kept).
    // The parse step itself (turn.completed -> CodexUsage) is covered by the
    // unedited golden capture in the test above; this test exercises only
    // the mapping's arithmetic on a large cache-write count the golden
    // capture doesn't carry.
    const usage = mapCodexUsageToWorkerUsageDetail({
      inputTokens: 40713816,
      cachedInputTokens: 40434752,
      cacheWriteInputTokens: 276179,
      outputTokens: 67810,
      reasoningOutputTokens: 24578,
    });
    expect(usage.inputTokens).toBe(2885); // 40713816 - 40434752 - 276179
    expect(usage.cacheReadTokens).toBe(40434752);
    expect(usage.cacheWriteTokens).toBe(276179);
    expect(usage.cacheWrite1hTokens).toBeNull();
    expect(usage.totalTokens).toBe(40713816 + 67810);

    runDir = await createTempDir('kb-token-detail-codex-cache-write-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'Codex cache-write edge case', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'codex-saas/gpt-6-sol',
      modelId: 'gpt-6-sol',
      billing: 'api',
      isolationBackend: 'bwrap',
      rateTableLoad: rateTableLoad({
        'gpt-6-sol': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
      }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { responseContent } = result.data;
    expect(responseContent).toContain('total_tokens: 40781626');
    expect(responseContent).toContain('cost_usd: null');
    expect(responseContent).toContain('cost_usd_reason: not_reported');
    expect(responseContent).toContain('| input_tokens | 2,885 |');
    expect(responseContent).toContain('| cache_read_tokens | 40,434,752 |');
    expect(responseContent).toContain('| cache_write_tokens | 276,179 |');
    expect(responseContent).toContain('| cache_write_1h_tokens | — |');
    expect(responseContent).toContain('| reasoning_tokens | 24,578 |');
    expect(responseContent).toContain('| total_tokens | 40,781,626 |');
    expect(responseContent).toContain('| cost_usd | — (not_reported) |');
    expect(responseContent).toContain('| est_cost_usd | $9.4613 |');
    expect(responseContent).toContain('- Cost: billed unknown (not_reported); estimate $9.4613');
    expect(responseContent).not.toContain('$0.0000');
  });

  it('a Codex usage object without cache_write_input_tokens estimates unavailable (counters_inconsistent)', () => {
    const usage = mapCodexUsageToWorkerUsageDetail({
      inputTokens: 92367,
      cachedInputTokens: 83584,
      cacheWriteInputTokens: null,
      outputTokens: 1659,
      reasoningOutputTokens: 558,
    });
    expect(usage.inputTokens).toBeNull();
    expect(computeEstCostUsd(usage, 'gpt-5.6-terra', 'api', undefined, GPT_5_6_TERRA_RATES)).toBe(
      'unavailable (counters_inconsistent)',
    );
  });

  it('a Codex usage object whose cached + written counters exceed input estimates unavailable (counters_inconsistent)', () => {
    const usage = mapCodexUsageToWorkerUsageDetail({
      inputTokens: 1000,
      cachedInputTokens: 900,
      cacheWriteInputTokens: 200,
      outputTokens: 500,
      reasoningOutputTokens: 0,
    });
    expect(usage.inputTokens).toBeNull();
    expect(computeEstCostUsd(usage, 'gpt-5.6-terra', 'api', undefined, GPT_5_6_TERRA_RATES)).toBe(
      'unavailable (counters_inconsistent)',
    );
  });

  it('an empty Codex stream estimates unavailable (no_usage), never $0.0000', () => {
    const emptyResult = parseCodexOutput('');
    expect(emptyResult.ok).toBe(true);
    if (!emptyResult.ok) return;
    expect(emptyResult.data.usage).toBeNull();

    const usage = mapCodexUsageToWorkerUsageDetail(emptyResult.data.usage);
    expect(usage.totalTokens).toBe(0);
    expect(computeEstCostUsd(usage, 'gpt-5.6-terra', 'api', undefined, GPT_5_6_TERRA_RATES)).toBe(
      'unavailable (no_usage)',
    );
  });
});

// ---------------------------------------------------------------------------
// Claude family — per-field capture from the real golden fixture
// ---------------------------------------------------------------------------

describe('WK-0123 — Claude family per-field token capture', () => {
  it('parseClaudeOutput reports the full usage frame from the golden fixture', () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'claude-p-output.txt'), 'utf8');
    const result = parseClaudeOutput(stdout);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.usage.inputTokens).toBe(6);
    expect(result.data.usage.cacheCreationInputTokens).toBe(7638);
    expect(result.data.usage.cacheReadInputTokens).toBe(100374);
    expect(result.data.usage.outputTokens).toBe(583);
    expect(result.data.usage.cacheCreationEphemeral1hInputTokens).toBe(7638);
    expect(result.data.usage.thinkingTokens).toBeNull();
  });

  let runDir: string | undefined;
  afterEach(async () => {
    if (runDir) await rm(runDir, { recursive: true, force: true });
    runDir = undefined;
  });

  it('writeResponseDoc renders every Claude field; cost_usd is null (not_reported — the CLI never reports a bill), and est_cost_usd is the rate-table figure', async () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'claude-p-output.txt'), 'utf8');
    const parsed = parseClaudeOutput(stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Mirrors pipeline.ts's Claude normalization branch exactly: total is the
    // sum of the four disjoint categories (Claude's own input excludes cache,
    // unlike Codex — item 1/4). pipeline.ts never reads a dollar figure from
    // the Claude CLI, so costUsd is always null here.
    const usage: WorkerUsageDetail = {
      inputTokens: parsed.data.usage.inputTokens,
      outputTokens: parsed.data.usage.outputTokens,
      cacheReadTokens: parsed.data.usage.cacheReadInputTokens,
      cacheWriteTokens: parsed.data.usage.cacheCreationInputTokens,
      cacheWrite1hTokens: parsed.data.usage.cacheCreationEphemeral1hInputTokens,
      reasoningTokens: parsed.data.usage.thinkingTokens,
      totalTokens: 6 + 100374 + 7638 + 583,
      costUsd: null,
    };
    // A pinned table (test seam) carrying a one-hour rate, so the estimate
    // resolves to a figure rather than unavailable (the vendored row has no
    // one-hour rate, and this usage's cache writes are all at that tier).
    const pinnedRates = rateTableLoad({
      'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5, cache_write_1h_per_1m: 2.5 },
    });

    runDir = await createTempDir('kb-token-detail-claude-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'Claude token detail', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'claude-saas/claude-sonnet-5',
      modelId: 'claude-sonnet-5',
      billing: 'api',
      isolationBackend: 'bwrap',
      rateTableLoad: pinnedRates,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { responseContent } = result.data;
    expect(responseContent).toContain(`total_tokens: ${6 + 100374 + 7638 + 583}`);
    expect(responseContent).toContain('cost_usd: null');
    expect(responseContent).toContain('cost_usd_reason: not_reported');

    expect(responseContent).toContain('## Token Detail');
    expect(responseContent).toContain('| input_tokens | 6 |');
    expect(responseContent).toContain('| output_tokens | 583 |');
    expect(responseContent).toContain('| cache_read_tokens | 100,374 |');
    expect(responseContent).toContain('| cache_write_tokens | 7,638 |');
    expect(responseContent).toContain('| cache_write_1h_tokens | 7,638 |');
    expect(responseContent).toContain('| reasoning_tokens | — |');
    expect(responseContent).toContain('| cost_usd | — (not_reported) |');
    // Rate-table figure, never the old provider-reported $0.0847.
    expect(responseContent).toContain('| est_cost_usd | $0.0450 |');
  });

  it('computeEstCostUsd always returns the rate-table estimate, for both billing kinds, even when usage carries a billed cost_usd (the estimate never copies the bill)', () => {
    const usage: WorkerUsageDetail = {
      inputTokens: 6,
      outputTokens: 583,
      cacheReadTokens: 100374,
      cacheWriteTokens: 7638,
      reasoningTokens: null,
      totalTokens: 589,
      costUsd: 0.0847032, // a real billed figure — must still never appear in the estimate
    };
    // Pinned table (test seam, item 6): a vendored-table refresh never changes this expected figure.
    const pinnedRates = rateTableLoad({
      'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
    });
    const seatEstimate = computeEstCostUsd(usage, 'claude-sonnet-5', 'seat', undefined, pinnedRates);
    const apiEstimate = computeEstCostUsd(usage, 'claude-sonnet-5', 'api', undefined, pinnedRates);
    expect(seatEstimate).toBe('$0.0450');
    expect(apiEstimate).toBe('$0.0450');
    expect(apiEstimate).toBe(seatEstimate);
    expect(apiEstimate).not.toBe(`$${usage.costUsd!.toFixed(4)}`);
  });

  it('billing: "seat" with no one-hour rate on the row: a nonzero cache_write_1h_tokens count never prices at 0 (unavailable, not $-whatever)', async () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'claude-p-output.txt'), 'utf8');
    const parsed = parseClaudeOutput(stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const usage: WorkerUsageDetail = {
      inputTokens: parsed.data.usage.inputTokens,
      outputTokens: parsed.data.usage.outputTokens,
      cacheReadTokens: parsed.data.usage.cacheReadInputTokens,
      cacheWriteTokens: parsed.data.usage.cacheCreationInputTokens,
      cacheWrite1hTokens: parsed.data.usage.cacheCreationEphemeral1hInputTokens,
      reasoningTokens: parsed.data.usage.thinkingTokens,
      totalTokens: 6 + 100374 + 7638 + 583,
      costUsd: null, // Claude's CLI reports no bill; adapters/claude.ts no longer even parses one.
    };
    expect(usage.cacheWrite1hTokens).toBe(7638);
    expect(usage.totalTokens).toBe(108601);

    // Same rates as the real claude-sonnet-5 row, minus a one-hour rate.
    const noOneHourRate = rateTableLoad({
      'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
    });

    runDir = await createTempDir('kb-token-detail-claude-no-1h-rate-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'Claude, no one-hour rate', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'claude-saas/claude-sonnet-5',
      modelId: 'claude-sonnet-5',
      billing: 'seat',
      isolationBackend: 'bwrap',
      rateTableLoad: noOneHourRate,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { responseContent } = result.data;
    expect(responseContent).toContain('| cache_write_1h_tokens | 7,638 |');
    expect(responseContent).toContain(`| total_tokens | ${(108601).toLocaleString('en-US')} |`);
    expect(responseContent).toContain('| est_cost_usd | unavailable (no_rate:cache_write_1h_tokens) |');
  });

  it('billing: "seat", a full rate row including a one-hour rate: $0.4574, with reasoning_tokens reported from output_tokens_details.thinking_tokens', async () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'claude-p-output-json-schema-report.json'), 'utf8');
    const parsed = parseClaudeOutput(stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const usage: WorkerUsageDetail = {
      inputTokens: parsed.data.usage.inputTokens,
      outputTokens: parsed.data.usage.outputTokens,
      cacheReadTokens: parsed.data.usage.cacheReadInputTokens,
      cacheWriteTokens: parsed.data.usage.cacheCreationInputTokens,
      cacheWrite1hTokens: parsed.data.usage.cacheCreationEphemeral1hInputTokens,
      reasoningTokens: parsed.data.usage.thinkingTokens,
      totalTokens:
        (parsed.data.usage.inputTokens ?? 0) +
        (parsed.data.usage.cacheReadInputTokens ?? 0) +
        (parsed.data.usage.cacheCreationInputTokens ?? 0) +
        (parsed.data.usage.outputTokens ?? 0),
      costUsd: null, // Claude's CLI reports no bill; adapters/claude.ts no longer even parses one.
    };
    expect(usage.reasoningTokens).toBe(1344);

    const fullRate = rateTableLoad({
      'claude-sonnet-5': {
        input_per_1m: 4.0,
        output_per_1m: 20.0,
        cache_read_per_1m: 0.2,
        cache_write_per_1m: 5.0,
        cache_write_1h_per_1m: 8.0,
      },
    });

    runDir = await createTempDir('kb-token-detail-claude-1h-rate-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'Claude, full rate row', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'claude-saas/claude-sonnet-5',
      modelId: 'claude-sonnet-5',
      billing: 'seat',
      isolationBackend: 'bwrap',
      rateTableLoad: fullRate,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const { responseContent } = result.data;
    expect(responseContent).toContain('| reasoning_tokens | 1,344 |');
    expect(responseContent).toContain('| est_cost_usd | $0.4574 |');
  });

  it('a nonzero count with a null rate estimates unavailable (no_rate:<row>); with two such rows, the first in Token Detail order is named', () => {
    const table = rateTableLoad({
      'some-model': { input_per_1m: 2.0, output_per_1m: null, cache_read_per_1m: null, cache_write_per_1m: 2.5 },
    });
    const usage: WorkerUsageDetail = {
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 10,
      cacheWriteTokens: 0,
      cacheWrite1hTokens: null,
      reasoningTokens: null,
      totalTokens: 160,
      costUsd: 0,
    };
    // output_tokens and cache_read_tokens both have nonzero counts and null
    // rates — output_tokens comes first in Token Detail order.
    expect(computeEstCostUsd(usage, 'some-model', 'api', undefined, table)).toBe('unavailable (no_rate:output_tokens)');
  });

  it('a Claude result line with no usage object at all estimates unavailable (no_usage), never $0.0000', () => {
    const noUsageStdout = JSON.stringify({
      type: 'result',
      is_error: false,
      total_cost_usd: 0,
      result: 'done',
    });
    const parsed = parseClaudeOutput(noUsageStdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.data.usage.inputTokens).toBeNull();
    expect(parsed.data.usage.outputTokens).toBeNull();
    expect(parsed.data.usage.cacheReadInputTokens).toBeNull();
    expect(parsed.data.usage.cacheCreationInputTokens).toBeNull();

    const usage: WorkerUsageDetail = {
      inputTokens: parsed.data.usage.inputTokens,
      outputTokens: parsed.data.usage.outputTokens,
      cacheReadTokens: parsed.data.usage.cacheReadInputTokens,
      cacheWriteTokens: parsed.data.usage.cacheCreationInputTokens,
      cacheWrite1hTokens: parsed.data.usage.cacheCreationEphemeral1hInputTokens,
      reasoningTokens: parsed.data.usage.thinkingTokens,
      totalTokens: 0,
      costUsd: null, // Claude's CLI reports no bill; adapters/claude.ts no longer even parses one.
    };
    // isNoUsage short-circuits before the rate table is ever consulted, but
    // every call in this file pins its own table (item 6) regardless.
    expect(computeEstCostUsd(usage, 'claude-sonnet-5', 'api', undefined, rateTableLoad({}))).toBe('unavailable (no_usage)');
  });
});

// ---------------------------------------------------------------------------
// Claude family — the rate-lookup id is the model the CLI reports it ran,
// never the configured (possibly aliased) model_id
// ---------------------------------------------------------------------------

describe('Claude family — rate-lookup id resolution', () => {
  let runDir2: string | undefined;
  afterEach(async () => {
    if (runDir2) await rm(runDir2, { recursive: true, force: true });
    runDir2 = undefined;
  });

  it('selectClaudeRateModelId: no reported models falls back to the configured model_id', () => {
    expect(selectClaudeRateModelId('sonnet', [])).toEqual({ kind: 'resolved', modelId: 'sonnet' });
    expect(selectClaudeRateModelId('sonnet', undefined)).toEqual({ kind: 'resolved', modelId: 'sonnet' });
  });

  it('selectClaudeRateModelId: exactly one reported model replaces the configured model_id', () => {
    expect(selectClaudeRateModelId('sonnet', ['claude-sonnet-5'])).toEqual({ kind: 'resolved', modelId: 'claude-sonnet-5' });
  });

  it('selectClaudeRateModelId: two reported models yield several_models, whatever the configured model_id', () => {
    expect(selectClaudeRateModelId('sonnet', ['claude-sonnet-5', 'claude-opus-5-5'])).toEqual({ kind: 'several_models' });
    expect(selectClaudeRateModelId(undefined, ['claude-sonnet-5', 'claude-opus-5-5'])).toEqual({ kind: 'several_models' });
  });

  it('computeEstCostUsd: two reported models estimate unavailable (several_models), never a lookup', () => {
    const usage: WorkerUsageDetail = {
      inputTokens: 6,
      outputTokens: 583,
      cacheReadTokens: 100374,
      cacheWriteTokens: 7638,
      reasoningTokens: null,
      totalTokens: 108601,
      costUsd: null,
    };
    // Pinned (readable) table (test seam, item 6): the several_models check
    // runs before any row lookup, but the table is still read for its
    // unreadable check first — an explicit table decouples this expectation
    // from a vendored-table refresh regardless.
    const pinnedRates = rateTableLoad({
      'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
    });
    expect(
      computeEstCostUsd(usage, 'sonnet', 'api', undefined, pinnedRates, ['claude-sonnet-5', 'claude-opus-5-5']),
    ).toBe('unavailable (several_models)');
  });

  it('a CLI alias model_id (sonnet) with exactly one reported model resolves and prices under the reported model, not the alias; bite proof: the configured alias alone cannot ($0.0450 restored, unavailable (no_row) without the fix)', async () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'claude-p-output.txt'), 'utf8');
    const parsed = parseClaudeOutput(stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.canonicalModels).toEqual(['claude-sonnet-5']);

    const usage: WorkerUsageDetail = {
      inputTokens: parsed.data.usage.inputTokens,
      outputTokens: parsed.data.usage.outputTokens,
      cacheReadTokens: parsed.data.usage.cacheReadInputTokens,
      cacheWriteTokens: parsed.data.usage.cacheCreationInputTokens,
      cacheWrite1hTokens: parsed.data.usage.cacheCreationEphemeral1hInputTokens,
      reasoningTokens: parsed.data.usage.thinkingTokens,
      totalTokens: 6 + 100374 + 7638 + 583,
      costUsd: null,
    };
    // The table carries a row for the reported model, with a one-hour write
    // rate, and deliberately no row for the configured alias.
    const pinnedRates = rateTableLoad({
      'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5, cache_write_1h_per_1m: 2.5 },
    });

    // Bite proof: omitting the fix (no claudeReportedModels threaded through)
    // looks up the bare configured alias and misses.
    expect(resolveRateKey('sonnet', undefined)).toBe('sonnet');
    expect(computeEstCostUsd(usage, 'sonnet', 'api', undefined, pinnedRates)).toBe('unavailable (no_row)');

    // Restored: the reported model is used for the lookup.
    const fixedEstimate = computeEstCostUsd(usage, 'sonnet', 'api', undefined, pinnedRates, parsed.data.canonicalModels);
    expect(fixedEstimate).toBe('$0.0450');

    runDir2 = await createTempDir('kb-token-detail-claude-rate-key-');
    const result = await writeResponseDoc({
      runDir: runDir2,
      handoff: { id: 'HO-9999', title: 'Claude rate key is the reported model', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'claude-saas/sonnet',
      modelId: 'sonnet',
      billing: 'api',
      isolationBackend: 'bwrap',
      rateTableLoad: pinnedRates,
      claudeReportedModels: parsed.data.canonicalModels,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('| rate_key | claude-sonnet-5 |');
    expect(result.data.responseContent).toContain('| est_cost_usd | $0.0450 |');
  });

  it('the json-schema fixture reports the canonical model, not its [1m]-suffixed modelUsage key', () => {
    const stdout = readFileSync(join(FIXTURES_DIR, 'claude-p-output-json-schema-report.json'), 'utf8');
    const parsed = parseClaudeOutput(stdout);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.data.canonicalModels).toEqual(['claude-opus-5-5']);
  });

  it('writeResponseDoc with no model reported at all (empty modelUsage) falls back to the configured model_id, rendering rate_key unchanged', async () => {
    const usage: WorkerUsageDetail = {
      inputTokens: 6,
      outputTokens: 583,
      cacheReadTokens: 100374,
      cacheWriteTokens: 7638,
      reasoningTokens: null,
      totalTokens: 108601,
      costUsd: null,
    };
    const pinnedRates = rateTableLoad({
      'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5, cache_write_1h_per_1m: 2.5 },
    });
    runDir2 = await createTempDir('kb-token-detail-claude-no-report-');
    const result = await writeResponseDoc({
      runDir: runDir2,
      handoff: { id: 'HO-9999', title: 'Claude, no reported model', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'claude-saas/claude-sonnet-5',
      modelId: 'claude-sonnet-5',
      billing: 'api',
      isolationBackend: 'bwrap',
      rateTableLoad: pinnedRates,
      claudeReportedModels: [],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.responseContent).toContain('| rate_key | claude-sonnet-5 |');
    expect(result.data.responseContent).toContain('| est_cost_usd | $0.0450 |');
  });
});

// ---------------------------------------------------------------------------
// Pi family — hand-derived fixtures (real split present, and genuinely absent)
// ---------------------------------------------------------------------------

// Pinned rate table (test seam, item 6): mirrors deepseek-v4-flash's real vendored
// rates at the time this test was written, so a table refresh never changes these
// tests' expected figures.
const DEEPSEEK_V4_FLASH_RATES = rateTableLoad({
  'deepseek-v4-flash': { input_per_1m: 0.3, output_per_1m: 1.2, cache_read_per_1m: 0.006, cache_write_per_1m: 0 },
});

describe('WK-0123 — Pi family: DEC-0009 capture-first ruling', () => {
  it('parses the real per-field split when the stream carries it (real Pi/OpenRouter captures do — see tests/fixtures/pi-output-code-review.jsonl)', () => {
    const splitStream = [
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          usage: {
            input: 1000,
            output: 500,
            cacheRead: 200,
            cacheWrite: 0,
            reasoning: 50,
            totalTokens: 1550,
            cost: { input: 0.002, output: 0.006, cacheRead: 0.00004, cacheWrite: 0, total: 0.01 },
          },
        },
      }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');

    const result = parsePiOutput(splitStream);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.usage.totalTokens).toBe(1550);
    expect(result.data.usage.inputTokens).toBe(1000);
    expect(result.data.usage.outputTokens).toBe(500);
    expect(result.data.usage.cacheReadTokens).toBe(200);
    expect(result.data.usage.cacheWriteTokens).toBe(0);
    expect(result.data.usage.reasoningTokens).toBe(50);
    // parsePiOutput no longer sums the stream's own usage.cost at all — Pi's
    // one billed-cost source is the forwarder's provider-usage tap
    // (pipeline.ts), not this adapter.
    expect(result.data.usage).not.toHaveProperty('costUsd');

    // The estimate is always the rate-table figure — never the stream's own
    // reported cost (0.01), which this adapter no longer even reads. Pinned
    // table (test seam): a refresh never changes this expected figure.
    const estimate = computeEstCostUsd(result.data.usage, 'deepseek-v4-flash', 'api', undefined, DEEPSEEK_V4_FLASH_RATES);
    expect(estimate).toBe('$0.0009');
  });

  it('falls back to a bounded floor–ceiling range when the split is genuinely absent (never a single blended number)', () => {
    const totalOnlyStream = [
      JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          usage: { totalTokens: 1000, cost: { total: 0 } },
        },
      }),
      JSON.stringify({ type: 'agent_end' }),
    ].join('\n');

    const result = parsePiOutput(totalOnlyStream);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.usage.totalTokens).toBe(1000);
    expect(result.data.usage).not.toHaveProperty('costUsd');
    expect(result.data.usage.inputTokens).toBeNull();
    expect(result.data.usage.outputTokens).toBeNull();
    expect(result.data.usage.cacheReadTokens).toBeNull();
    expect(result.data.usage.cacheWriteTokens).toBeNull();
    expect(result.data.usage.reasoningTokens).toBeNull();

    // deepseek-v4-flash: input 0.30, output 1.20 per 1M -> floor/ceiling bounds.
    // Pinned table (test seam): a refresh never changes this expected figure.
    const estimate = computeEstCostUsd(result.data.usage, 'deepseek-v4-flash', 'api', undefined, DEEPSEEK_V4_FLASH_RATES);
    expect(estimate).toBe('$0.0003–$0.0012');
  });

  it('reports "unavailable (<reason>)" rather than a fabricated rate when the model has no rate-table row, or no model id at all', () => {
    const usage: WorkerUsageDetail = {
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      totalTokens: 1000,
      costUsd: 0,
    };
    // Pinned (readable, but key-less) table (test seam, item 6): decouples
    // both expectations from a vendored-table refresh.
    const pinnedRates = rateTableLoad({});
    expect(computeEstCostUsd(usage, 'some-unknown-model-id', 'api', undefined, pinnedRates)).toBe('unavailable (no_row)');
    expect(computeEstCostUsd(usage, undefined, 'api', undefined, pinnedRates)).toBe('unavailable (no_model_id)');
  });
});

// ---------------------------------------------------------------------------
// repo-config.ts — BackendEntry.billing (WK-0123)
// ---------------------------------------------------------------------------

describe('repo-config.ts — BackendEntry.billing (WK-0123)', () => {
  it('accepts "seat" and "api", defaults to undefined (api) when absent, and refuses an invalid value', async () => {
    const dir = await createTempDir('kb-billing-config-');
    try {
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(join(dir, 'wiki', '.dispatch'), { recursive: true });
      await writeFile(
        join(dir, 'wiki', '.dispatch', 'backends.json'),
        JSON.stringify({
          'seat-backend': { family: 'claude', base_url: null, api_key_env: null, billing: 'seat' },
          'api-backend': { family: 'claude', base_url: null, api_key_env: null, billing: 'api' },
          'unset-backend': { family: 'claude', base_url: null, api_key_env: null },
        }),
        'utf8',
      );

      const result = await loadBackendsTable(dir);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.data['seat-backend'].billing).toBe('seat');
      expect(result.data['api-backend'].billing).toBe('api');
      // Absent = defaults to 'api' at the consumption site (pipeline.ts); the
      // loader itself leaves it undefined rather than inventing a value.
      expect(result.data['unset-backend'].billing).toBeUndefined();

      await writeFile(
        join(dir, 'wiki', '.dispatch', 'backends.json'),
        JSON.stringify({
          'bad-backend': { family: 'claude', base_url: null, api_key_env: null, billing: 'enterprise' },
        }),
        'utf8',
      );
      const badResult = await loadBackendsTable(dir);
      expect(badResult.ok).toBe(false);
      if (badResult.ok) return;
      expect(badResult.error).toBe('BAD_RECORD');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// WK-0266 — rate_key_prefix: exact prefixed rate lookup (AC2, AC4 bite)
// ---------------------------------------------------------------------------

describe('WK-0266 — rate_key_prefix: exact prefixed rate lookup (AC2, AC4 bite)', () => {
  const OPENROUTER_PREFIX = 'openrouter/';

  const ONE_MILLION_SPLIT_USAGE = (): WorkerUsageDetail => ({
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    cacheWriteTokens: null,
    reasoningTokens: null,
    totalTokens: 2_000_000,
    costUsd: 0,
  });

  it.each([
    ['deepseek/deepseek-v4.1-flash', { input_per_1m: 0.03483, output_per_1m: 0.6, cache_read_per_1m: 0.03135 }, '$0.6662'],
    ['qwen/qwen3-coder-next', { input_per_1m: 0.12, output_per_1m: 0.8, cache_read_per_1m: 0.07 }, '$0.9900'],
    ['openai/gpt-6-sol', { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 }, '$12.2000'],
  ])('resolves est_cost_usd for "%s" via its openrouter/-prefixed rate-table row', (modelId, rates, expected) => {
    // Pinned table (test seam): only the openrouter/-prefixed key carries a row, never
    // the bare id (no pattern/alias fallback) — a refresh never changes this figure.
    const table = rateTableLoad({ [OPENROUTER_PREFIX + modelId]: rates });
    expect(table.state).toBe('ok');
    if (table.state !== 'ok') return;
    expect(table.rows[modelId]).toBeUndefined();
    expect(table.rows[OPENROUTER_PREFIX + modelId]).toBeDefined();

    const usage = ONE_MILLION_SPLIT_USAGE();
    expect(computeEstCostUsd(usage, modelId, 'api', OPENROUTER_PREFIX, table)).toBe(expected);
  });

  it('resolveRateKey: exact prefix + model_id, default "", undefined passthrough for no modelId', () => {
    expect(resolveRateKey('deepseek/deepseek-v4.1-flash', 'openrouter/')).toBe('openrouter/deepseek/deepseek-v4.1-flash');
    expect(resolveRateKey('claude-sonnet-5', undefined)).toBe('claude-sonnet-5');
    expect(resolveRateKey('claude-sonnet-5', '')).toBe('claude-sonnet-5');
    expect(resolveRateKey(undefined, 'openrouter/')).toBeUndefined();
  });

  it('a mismatched prefix misses even though the model exists under a different prefix (no pattern/alias matching)', () => {
    const usage = ONE_MILLION_SPLIT_USAGE();
    // Pinned table (test seam, item 6): the model exists only under the
    // openrouter/-prefixed key, never the bare id or the azure_ai/ prefix
    // this lookup actually uses — a vendored-table refresh never changes
    // this expectation either way.
    const pinnedRates = rateTableLoad({
      'openrouter/deepseek/deepseek-v4.1-flash': { input_per_1m: 0.03483, output_per_1m: 0.6, cache_read_per_1m: 0.03135 },
    });
    expect(computeEstCostUsd(usage, 'deepseek/deepseek-v4.1-flash', 'api', 'azure_ai/', pinnedRates)).toBe('unavailable (no_row)');
  });

  it('a backend with no rate_key_prefix behaves identically whether the 4th arg is undefined or the empty string', () => {
    const usage: WorkerUsageDetail = {
      inputTokens: 6,
      outputTokens: 583,
      cacheReadTokens: 100374,
      cacheWriteTokens: 7638,
      reasoningTokens: null,
      totalTokens: 589,
      costUsd: 0,
    };
    // Pinned table (test seam, item 6): both calls compare against the same
    // table, never the vendored one.
    const pinnedRates = rateTableLoad({
      'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
    });
    const withUndefinedPrefix = computeEstCostUsd(usage, 'claude-sonnet-5', 'api', undefined, pinnedRates);
    const withEmptyPrefix = computeEstCostUsd(usage, 'claude-sonnet-5', 'api', '', pinnedRates);
    expect(withUndefinedPrefix).toBe(withEmptyPrefix);
    expect(withUndefinedPrefix.startsWith('$')).toBe(true);
  });

  let runDir: string | undefined;
  afterEach(async () => {
    if (runDir) await rm(runDir, { recursive: true, force: true });
    runDir = undefined;
  });

  it('writeResponseDoc renders the rate_key row alongside the correct est_cost_usd', async () => {
    const usage = ONE_MILLION_SPLIT_USAGE();
    // Pinned table (test seam): a refresh never changes this expected figure.
    const table = rateTableLoad({
      'openrouter/deepseek/deepseek-v4.1-flash': { input_per_1m: 0.03483, output_per_1m: 0.6, cache_read_per_1m: 0.03135 },
    });
    runDir = await createTempDir('kb-token-detail-rate-key-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'rate_key row', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'openrouter-zdr-morph/deepseek/deepseek-v4.1-flash',
      modelId: 'deepseek/deepseek-v4.1-flash',
      billing: 'api',
      rateKeyPrefix: OPENROUTER_PREFIX,
      isolationBackend: 'bwrap',
      rateTableLoad: table,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.responseContent).toContain('| rate_key | openrouter/deepseek/deepseek-v4.1-flash |');
    expect(result.data.responseContent).toContain('| est_cost_usd | $0.6662 |');
  });

  it('writeResponseDoc renders the rate_key row and the rate-table estimate even when usage carries a billed cost_usd — the estimate never copies the bill', async () => {
    const usage: WorkerUsageDetail = {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      totalTokens: 1500,
      costUsd: 0.5,
    };
    // Pinned table (test seam): a refresh never changes this expected figure.
    const table = rateTableLoad({
      'openrouter/openai/gpt-6-sol': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
    });
    runDir = await createTempDir('kb-token-detail-rate-key-billed-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'rate_key row, billed', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'openrouter-openai/openai/gpt-6-sol',
      modelId: 'openai/gpt-6-sol',
      billing: 'api',
      rateKeyPrefix: OPENROUTER_PREFIX,
      isolationBackend: 'bwrap',
      rateTableLoad: table,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.responseContent).toContain('| rate_key | openrouter/openai/gpt-6-sol |');
    expect(result.data.responseContent).toContain('cost_usd: 0.5');
    expect(result.data.responseContent).toContain('| cost_usd | $0.5000 |');
    // Rate-table figure for 1000 input + 500 output tokens — not the billed $0.5000.
    expect(result.data.responseContent).toContain('| est_cost_usd | $0.0070 |');
  });

  it('writeResponseDoc with no modelId at all renders the unknown marker for rate_key', async () => {
    const usage: WorkerUsageDetail = {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
      totalTokens: 1500,
      costUsd: 0,
    };
    runDir = await createTempDir('kb-token-detail-rate-key-nomodel-');
    const result = await writeResponseDoc({
      runDir,
      handoff: { id: 'HO-9999', title: 'rate_key row, no model id', mode: 'implement' },
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      model: 'openrouter-openai/unknown',
      billing: 'api',
      rateKeyPrefix: OPENROUTER_PREFIX,
      isolationBackend: 'bwrap',
      // Pinned table (test seam, item 6): a vendored-table refresh never changes this test.
      rateTableLoad: rateTableLoad({}),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.responseContent).toContain('| rate_key | — |');
  });
});

// ---------------------------------------------------------------------------
// An unknown bill never renders $0.0000, across families and billing kinds
// ---------------------------------------------------------------------------

describe('an unknown bill never renders $0.0000, for every family and billing kind', () => {
  const createdDirs: string[] = [];
  afterEach(async () => {
    while (createdDirs.length > 0) {
      const d = createdDirs.pop();
      if (d) await rm(d, { recursive: true, force: true });
    }
  });

  async function renderDoc(
    usage: WorkerUsageDetail,
    opts: Omit<CaptureOpts, 'runDir' | 'delivery' | 'piResult' | 'isolationBackend'>,
  ): Promise<string> {
    const runDir = await createTempDir('kb-token-detail-unknown-bill-');
    createdDirs.push(runDir);
    const result = await writeResponseDoc({
      runDir,
      delivery: NO_OP_DELIVERY,
      piResult: { outcome: 'completed', usage },
      isolationBackend: 'bwrap',
      ...opts,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('writeResponseDoc failed');
    return result.data.responseContent;
  }

  // Pinned tables (test seam, item 6): a vendored-table refresh never changes
  // any of the six docs' estimates.
  const CODEX_RATES = rateTableLoad({
    'gpt-5.6-terra': { input_per_1m: 2.0, output_per_1m: 12.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5 },
  });
  const CLAUDE_RATES = rateTableLoad({
    'claude-sonnet-5': { input_per_1m: 2.0, output_per_1m: 10.0, cache_read_per_1m: 0.2, cache_write_per_1m: 2.5, cache_write_1h_per_1m: 4.0 },
  });
  const PI_RATES = rateTableLoad({
    'openrouter/deepseek/deepseek-v4.1-flash': { input_per_1m: 0.03483, output_per_1m: 0.6, cache_read_per_1m: 0.03135 },
  });

  it('the Codex golden capture, the Claude golden capture, and a Pi usage each render six docs (3 usages x 2 billing kinds) with no $0.0000, each naming the right cost_usd_reason', async () => {
    const codexStdout = readFileSync(join(FIXTURES_DIR, 'codex-exec-output-stream-json.jsonl'), 'utf8');
    const codexParsed = parseCodexOutput(codexStdout);
    expect(codexParsed.ok).toBe(true);
    if (!codexParsed.ok) return;
    const codexUsage = mapCodexUsageToWorkerUsageDetail(codexParsed.data.usage);

    const claudeStdout = readFileSync(join(FIXTURES_DIR, 'claude-p-output.txt'), 'utf8');
    const claudeParsed = parseClaudeOutput(claudeStdout);
    expect(claudeParsed.ok).toBe(true);
    if (!claudeParsed.ok) return;
    const claudeUsage: WorkerUsageDetail = {
      inputTokens: claudeParsed.data.usage.inputTokens,
      outputTokens: claudeParsed.data.usage.outputTokens,
      cacheReadTokens: claudeParsed.data.usage.cacheReadInputTokens,
      cacheWriteTokens: claudeParsed.data.usage.cacheCreationInputTokens,
      cacheWrite1hTokens: claudeParsed.data.usage.cacheCreationEphemeral1hInputTokens,
      reasoningTokens: claudeParsed.data.usage.thinkingTokens,
      totalTokens: 6 + 100374 + 7638 + 583,
      costUsd: null,
    };

    const piUsage: WorkerUsageDetail = {
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: null,
      totalTokens: 1500,
      costUsd: null,
    };
    const piCoverage: ProviderCostCoverage = { n: 1, k: 0, costUsd: null, billedPartialSum: 0 };

    const cases: Array<{
      label: string;
      usage: WorkerUsageDetail;
      model: string;
      modelId: string;
      rateKeyPrefix?: string;
      rateTableLoad: RateTableLoad;
      providerCostCoverage?: ProviderCostCoverage;
      estimate: string;
    }> = [
      { label: 'codex', usage: codexUsage, model: 'codex-saas/gpt-5.6-terra', modelId: 'gpt-5.6-terra', rateTableLoad: CODEX_RATES, estimate: '$0.0542' },
      { label: 'claude', usage: claudeUsage, model: 'claude-saas/claude-sonnet-5', modelId: 'claude-sonnet-5', rateTableLoad: CLAUDE_RATES, estimate: '$0.0565' },
      { label: 'pi', usage: piUsage, model: 'openrouter-zdr-morph/deepseek/deepseek-v4.1-flash', modelId: 'deepseek/deepseek-v4.1-flash', rateKeyPrefix: 'openrouter/', rateTableLoad: PI_RATES, providerCostCoverage: piCoverage, estimate: '$0.0003' },
    ];

    for (const billing of ['api', 'seat'] as const) {
      const expectedReason = billing === 'seat' ? 'seat_billing' : 'not_reported';
      for (const c of cases) {
        const content = await renderDoc(c.usage, {
          handoff: { id: 'HO-9999', title: `unknown bill — ${c.label} (${billing})`, mode: 'implement' },
          model: c.model,
          modelId: c.modelId,
          billing,
          rateKeyPrefix: c.rateKeyPrefix,
          rateTableLoad: c.rateTableLoad,
          providerCostCoverage: c.providerCostCoverage,
        });
        expect(content).toContain('cost_usd: null');
        expect(content).toContain(`cost_usd_reason: ${expectedReason}`);
        expect(content).toContain(`| cost_usd | — (${expectedReason}) |`);
        expect(content).toContain(`| est_cost_usd | ${c.estimate} |`);
        expect(content).toContain(`- Cost: billed unknown (${expectedReason}); estimate ${c.estimate}`);
        expect(content).not.toContain('$0.0000');
      }
    }
  });
});
