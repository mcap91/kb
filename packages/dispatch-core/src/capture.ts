/**
 * §5/§8 capture (dispatch v2, PLN-0004 S0, T7-lite). Writes the
 * `HO-XXXX.response.md` doc into the run dir and computes the HO frontmatter
 * provenance fields for write-back.
 *
 * The response doc's canonical home is `wiki/handoffs/HO-XXXX.response.md`
 * in the mother repo (spec §5), paired with its HO contract. This module
 * only writes into the run dir (a plain, dispatch-owned staging directory —
 * spec §8's proven run-dir layout); placing the file into the mother repo's
 * `wiki/handoffs/` and merging `buildProvenanceWriteBack`'s fields into
 * `HO-XXXX.md` itself both touch the mother repo and are wave 3's
 * (`pipeline.ts`) job — this module computes content/fields only, no mother
 * repo I/O.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

import type { DispatchResult } from './errors.js';
import { fail, ok } from './errors.js';
import type { DeliveryOutcome } from './delivery.js';
import type { HandoffMode } from './ho.js';
import type { BackendFingerprint } from './model-registry.js';
import type { RecoveryBlockEvidence, RecoveryBlockPayload } from './recovery-block.js';
import type { PiCompaction } from './adapters/pi.js';
import type { BackendFamily } from './repo-config.js';
import { describeAcceptanceEvidence, type HostValidationBaselineSummary, type HostValidationSummary, type TimedOutStepSummary } from './host-validation.js';
import { scrubText, type SecretValue } from './secret-scrub.js';
import { getKbRoot } from './paths.js';
import type { ParsedDeniedDestinations } from './tunnel.js';

/** kb-owned location of the vendored LiteLLM rate snapshot, in the running kb checkout's own `contract/` (never `opts.dir`). */
const TOKEN_RATES_PATH = join(getKbRoot(), 'contract', 'token-rates.json');

/** One `contract/token-rates.json` row. `null` = no known rate for that bucket. */
export interface TokenRateEntry {
  input_per_1m: number | null;
  output_per_1m: number | null;
  cache_read_per_1m: number | null;
  cache_write_per_1m: number | null;
  /** Rate for the one-hour cache-write tier; `null` when the row carries no such split (every vendored row today). */
  cache_write_1h_per_1m: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

let cachedTokenRates: RateTableLoad | null = null;

/**
 * Load + parse the vendored `contract/token-rates.json`. Keys starting with
 * `_` are metadata (`_source`/`_captured`/`_notes`), not model rows, and are
 * skipped. Cached after the first read. A missing file, a file that doesn't
 * parse as JSON, or a parsed value that isn't an object all report back as
 * `{ state: 'unreadable', cause }` — never swallowed into a silent empty
 * table — so every estimate on the run that hit this becomes `unavailable
 * (table_unreadable)` rather than a rate table that looks merely sparse. A
 * table that DOES read and parse, but carries no string `_captured` field,
 * still reports `{ state: 'ok', captured: null, rows }`: its rows price
 * normally, the `rate_table` Token Detail row just has no date to show
 * (rendered `unreadable (no_captured)` there — a display fact about that
 * one row, not a pricing failure).
 */
export function loadTokenRates(): RateTableLoad {
  if (cachedTokenRates) return cachedTokenRates;

  let raw: string;
  try {
    raw = readFileSync(TOKEN_RATES_PATH, 'utf8');
  } catch {
    cachedTokenRates = { state: 'unreadable', cause: 'missing' };
    return cachedTokenRates;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    cachedTokenRates = { state: 'unreadable', cause: 'malformed' };
    return cachedTokenRates;
  }
  if (!isRecord(parsed)) {
    cachedTokenRates = { state: 'unreadable', cause: 'malformed' };
    return cachedTokenRates;
  }

  const rows: Record<string, TokenRateEntry> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key.startsWith('_') || !isRecord(value)) continue;
    rows[key] = {
      input_per_1m: numberOrNull(value.input_per_1m),
      output_per_1m: numberOrNull(value.output_per_1m),
      cache_read_per_1m: numberOrNull(value.cache_read_per_1m),
      cache_write_per_1m: numberOrNull(value.cache_write_per_1m),
      cache_write_1h_per_1m: numberOrNull(value.cache_write_1h_per_1m),
    };
  }
  const captured = typeof parsed._captured === 'string' ? parsed._captured : null;
  cachedTokenRates = { state: 'ok', captured, rows };
  return cachedTokenRates;
}

/**
 * Per-field token usage (WK-0123) — widened from the old rolled-up
 * `{totalTokens, costUsd}` pair. Each adapter family reports a different
 * subset of fields; a field the family doesn't report is `null`, never a
 * fabricated 0 (0 means "reported zero", not "unknown").
 *
 * One convention (every category counted once, on every family): these
 * categories are disjoint. `inputTokens` is ordinary input only — never
 * cache-read, never cache-written. `cacheReadTokens`, `cacheWriteTokens`
 * and `outputTokens` are each their own category, never double-counted into
 * `inputTokens` or one another. `cacheWrite1hTokens` is the part of
 * `cacheWriteTokens` written at the one-hour cache tier — a SUBSET of
 * `cacheWriteTokens`, not an addition to it — and is `null` when the family
 * reports no tier split at all. `reasoningTokens` is part of `outputTokens`
 * (shown in `## Token Detail`, never priced on its own). `totalTokens` is
 * the sum of input + cache read + cache write + output — except Codex,
 * whose own raw input counter already includes the cache figures, so its
 * mapping (`adapters/codex.ts`'s `mapCodexUsageToWorkerUsageDetail`) derives
 * `totalTokens` differently (see that function's doc comment).
 *
 * `cacheWrite1hTokens` is declared optional so the many existing test
 * fixtures that build a `WorkerUsageDetail` by hand, outside this field's
 * own write scope, still typecheck; `normalizeUsage` below turns a missing
 * (`undefined`) value into `null` ("unknown"), same as every other field.
 */
export interface WorkerUsageDetail {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite1hTokens?: number | null;
  reasoningTokens: number | null;
  /** Family-reported (Pi) or summed disjoint categories (Codex/Claude; Codex's own rule differs — see above). */
  totalTokens: number;
  /**
   * A real billed amount, or `null` when none is known. The only source of a
   * billed amount is the Pi forwarder's provider-usage tap coverage
   * (`summarizeProviderUsage` in pipeline.ts): the sum when every 2xx record
   * for the run carries a numeric cost, `null` otherwise. Every other family
   * (Codex, Claude) is always `null` here — neither one's CLI output is a
   * bill (Claude's `total_cost_usd` is the CLI's own list-price estimate; Codex
   * reports no cost figure at all) — `writeResponseDoc`'s `resolveCostUsd`
   * supplies the reason code. A full-coverage sum of `0` is an evidenced
   * zero and is kept as `0`, never promoted to `null`. Declared optional,
   * like `cacheWrite1hTokens` above, so the many existing hand-built test
   * fixtures (including a family's own usage object passed straight
   * through, which no longer carries this field at all) still typecheck;
   * `normalizeUsage` below turns a missing (`undefined`) value into `null`
   * ("unknown"), same as every other field.
   */
  costUsd?: number | null;
}

/**
 * Older/looser callers (pre-WK-0123 test fixtures constructing `piResult`
 * by hand) may pass a `usage` object with only `{totalTokens, costUsd}` —
 * the new per-field keys come through as `undefined`, not `null`, in that
 * case. Normalize both to `null` ("unknown") so the rest of this module only
 * ever has to check one falsy-ish sentinel.
 */
interface NormalizedUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite1hTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number;
  costUsd: number | null;
}

function normalizeUsage(usage: WorkerUsageDetail): NormalizedUsage {
  return {
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    cacheWrite1hTokens: usage.cacheWrite1hTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null,
    totalTokens: usage.totalTokens ?? 0,
    // undefined only ever comes from a legacy hand-built test fixture; it
    // means "unknown", same as every other field here — never a fabricated 0.
    costUsd: usage.costUsd ?? null,
  };
}

/** True when every one of `usage`'s four priced categories is unknown and the total is 0 — "no usage ever reached capture". */
function isNoUsage(usage: NormalizedUsage): boolean {
  return (
    usage.inputTokens === null &&
    usage.outputTokens === null &&
    usage.cacheReadTokens === null &&
    usage.cacheWriteTokens === null &&
    usage.totalTokens === 0
  );
}

/** Raw per-category counts as a family's CLI reports them, before disjointness normalization (item 2). */
export interface RawFamilyUsage {
  inputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cacheWrite1hTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
}

/**
 * Turn a family's raw token counts into `WorkerUsageDetail`'s disjoint
 * categories — the one normalizer every family's mapping goes through
 * (item 2), so no caller hand-rolls the cache-subtraction arithmetic.
 * `includesCache` declares whether `raw.inputTokens` already contains the
 * cache read/write counts (Codex: yes; Claude/Pi: no). When it does, input
 * is `raw.inputTokens - cacheReadTokens - cacheWriteTokens`; a `null`
 * cache-write count or a negative remainder makes input `null` rather than
 * a wrong number (the caller's `computeEstCostUsd` turns that into
 * `counters_inconsistent`). Does not compute `totalTokens`/`costUsd` — each
 * family's own call site derives those under its own rule.
 */
export function normalizeRawTokenCounts(
  raw: RawFamilyUsage,
  includesCache: boolean,
): Pick<
  WorkerUsageDetail,
  'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'cacheWrite1hTokens' | 'reasoningTokens'
> {
  let inputTokens = raw.inputTokens;
  if (includesCache && inputTokens !== null) {
    if (raw.cacheReadTokens === null || raw.cacheWriteTokens === null) {
      inputTokens = null;
    } else {
      const remainder = inputTokens - raw.cacheReadTokens - raw.cacheWriteTokens;
      inputTokens = remainder < 0 ? null : remainder;
    }
  }
  return {
    inputTokens,
    outputTokens: raw.outputTokens,
    cacheReadTokens: raw.cacheReadTokens,
    cacheWriteTokens: raw.cacheWriteTokens,
    cacheWrite1hTokens: raw.cacheWrite1hTokens,
    reasoningTokens: raw.reasoningTokens,
  };
}

/**
 * Rate-table load result — `loadTokenRates()`'s own return shape, threaded
 * through `computeEstCostUsd`/`writeResponseDoc` as a test seam so a table
 * refresh never changes a pinned test figure (`CaptureOpts.rateTableLoad`
 * below). Absent means "use the vendored table as today" (`loadTokenRates()`).
 * `'ok'` with `captured: null` means the table read and parsed fine but
 * carries no `_captured` field — rows still price normally; only the
 * `rate_table` Token Detail row has no date to show. `'unreadable'` (a
 * missing file, or one that doesn't parse as a JSON object) makes every
 * estimate on the run `unavailable (table_unreadable)`.
 */
export type RateTableLoad =
  | { state: 'ok'; captured: string | null; rows: Record<string, TokenRateEntry> }
  | { state: 'unreadable'; cause: string };

/**
 * Rate-table lookup key (WK-0266 ruling 5): exactly `rateKeyPrefix + modelId`,
 * no fallback to the bare id and no pattern matching. `rateKeyPrefix`
 * defaults to `''`, so a backend without one (e.g. claude-saas) behaves
 * exactly as before. `undefined` when there is no `modelId` at all.
 */
export function resolveRateKey(modelId: string | undefined, rateKeyPrefix: string | undefined): string | undefined {
  if (!modelId) return undefined;
  return (rateKeyPrefix ?? '') + modelId;
}

/**
 * Claude-family rate-lookup id selection: the model id
 * `computeEstCostUsd`/`formatTokenDetailSection` use for the rate-table
 * lookup is not the configured `model_id` -- it is the model Claude's own
 * result line reports it ran (`parseClaudeOutput`'s `canonicalModels`, a CLI
 * alias such as `sonnet` resolves to a concrete id the table has a row for).
 * Exactly one reported model: that id, replacing `configuredModelId`.
 * Zero reported models: `configuredModelId`, unchanged. More than one:
 * `{ kind: 'several_models' }` -- the lookup never runs, and the caller
 * reports `unavailable (several_models)`. Only called for the claude
 * family; every other family looks up its configured `modelId` directly and
 * never calls this.
 */
export type ClaudeRateModelIdSelection =
  | { kind: 'resolved'; modelId: string | undefined }
  | { kind: 'several_models' };

export function selectClaudeRateModelId(
  configuredModelId: string | undefined,
  reportedModels: string[] | undefined,
): ClaudeRateModelIdSelection {
  if (reportedModels !== undefined && reportedModels.length > 1) {
    return { kind: 'several_models' };
  }
  if (reportedModels !== undefined && reportedModels.length === 1) {
    return { kind: 'resolved', modelId: reportedModels[0] };
  }
  return { kind: 'resolved', modelId: configuredModelId };
}

/**
 * Compute `est_cost_usd` — always tokens × the rate table, for every family
 * and both billing kinds; a billed `cost_usd` is never substituted in, even
 * when one exists (item 1/3: the estimate and the bill are kept apart). A
 * nonzero category with no rate never prices at 0 — it makes the whole
 * estimate `unavailable (<reason>)`, with exactly one reason, the first that
 * applies in this fixed order: `no_usage` (every category null and total
 * 0), `table_unreadable` (an unreadable `rateTableLoad`), `no_model_id`,
 * `several_models` (claude only, via `claudeReportedModels`: the run
 * reported more than one distinct model, so no lookup id is chosen — see
 * `selectClaudeRateModelId`), `no_row` (no table row at the looked-up key),
 * `counters_inconsistent` (input null while output is not, or one-hour
 * cache writes exceed cache writes), `no_rate:<row>` (the first
 * `## Token Detail` row, in its own display order, whose count is nonzero
 * and whose rate is `null`). The Pi total-only case (input and output both
 * `null`, total above 0) is the one exception to the reason ladder — it
 * keeps its existing bounded floor-ceiling range, never a blended number.
 */
export function computeEstCostUsd(
  rawUsage: WorkerUsageDetail,
  modelId: string | undefined,
  billing: 'seat' | 'api' | undefined,
  rateKeyPrefix?: string,
  rateTableLoad?: RateTableLoad,
  claudeReportedModels?: string[],
): string {
  const usage = normalizeUsage(rawUsage);

  if (isNoUsage(usage)) {
    return 'unavailable (no_usage)';
  }

  const load = rateTableLoad ?? loadTokenRates();
  if (load.state === 'unreadable') {
    return 'unavailable (table_unreadable)';
  }

  const claudeSelection = selectClaudeRateModelId(modelId, claudeReportedModels);
  if (claudeSelection.kind === 'several_models') {
    return 'unavailable (several_models)';
  }
  const resolvedModelId = claudeReportedModels !== undefined ? claudeSelection.modelId : modelId;

  if (!resolvedModelId) {
    return 'unavailable (no_model_id)';
  }

  const rateKey = resolveRateKey(resolvedModelId, rateKeyPrefix);
  const table = load.rows;
  const rate = rateKey ? table[rateKey] : undefined;
  if (!rate) {
    return 'unavailable (no_row)';
  }

  // Pi total-only ruling (unchanged): a genuinely split-less stream reports
  // BOTH input and output as null — bounded range, never a blended figure.
  // (Input null while output is NOT null is a different case — counters_
  // inconsistent, checked below — never this range.)
  if (usage.inputTokens === null && usage.outputTokens === null) {
    if (usage.totalTokens <= 0 || rate.input_per_1m === null || rate.output_per_1m === null) {
      return 'unavailable (no_usage)';
    }
    const floor = (usage.totalTokens / 1_000_000) * rate.input_per_1m;
    const ceiling = (usage.totalTokens / 1_000_000) * rate.output_per_1m;
    return `${formatDollarAmount(floor)}–${formatDollarAmount(ceiling)}`;
  }

  const oneHourExceedsCacheWrite =
    usage.cacheWrite1hTokens !== null &&
    usage.cacheWriteTokens !== null &&
    usage.cacheWrite1hTokens > usage.cacheWriteTokens;
  if ((usage.inputTokens === null && usage.outputTokens !== null) || oneHourExceedsCacheWrite) {
    return 'unavailable (counters_inconsistent)';
  }

  // `## Token Detail` display order — the order `no_rate:<row>` names the
  // first offending row in.
  const priceRows: Array<{ row: string; count: number | null; rate: number | null }> = [
    { row: 'input_tokens', count: usage.inputTokens, rate: rate.input_per_1m },
    { row: 'output_tokens', count: usage.outputTokens, rate: rate.output_per_1m },
    { row: 'cache_read_tokens', count: usage.cacheReadTokens, rate: rate.cache_read_per_1m },
    { row: 'cache_write_tokens', count: usage.cacheWriteTokens, rate: rate.cache_write_per_1m },
    { row: 'cache_write_1h_tokens', count: usage.cacheWrite1hTokens, rate: rate.cache_write_1h_per_1m },
  ];
  for (const priceRow of priceRows) {
    if (priceRow.count !== null && priceRow.count !== 0 && priceRow.rate === null) {
      return `unavailable (no_rate:${priceRow.row})`;
    }
  }

  const cacheWrite1h = usage.cacheWrite1hTokens ?? 0;
  const cacheWriteNonOneHour = (usage.cacheWriteTokens ?? 0) - cacheWrite1h;
  let total = 0;
  total += ((usage.inputTokens ?? 0) / 1_000_000) * (rate.input_per_1m ?? 0);
  total += ((usage.outputTokens ?? 0) / 1_000_000) * (rate.output_per_1m ?? 0);
  total += ((usage.cacheReadTokens ?? 0) / 1_000_000) * (rate.cache_read_per_1m ?? 0);
  total += (cacheWriteNonOneHour / 1_000_000) * (rate.cache_write_per_1m ?? 0);
  total += (cacheWrite1h / 1_000_000) * (rate.cache_write_1h_per_1m ?? 0);
  return formatDollarAmount(total);
}

function formatTokenCount(value: number | null): string {
  return value === null ? '—' : value.toLocaleString('en-US');
}

/**
 * Convert a finite number to a plain decimal string, never JS's exponent
 * notation (`toString()`/`toPrecision()` switch to `1.2e-7` below 1e-6) —
 * used for the frontmatter `cost_usd` number, which keeps its full value.
 * Walks the mantissa/exponent of the engine's own scientific-notation
 * string rather than guessing a fixed digit count, so it's exact for any
 * magnitude `toFixed`'s 0-100 digit cap can't reach either.
 */
function toPlainDecimalString(value: number): string {
  if (value === 0) return '0';
  const str = Math.abs(value).toString();
  const sign = value < 0 ? '-' : '';
  const match = /^(\d+)(?:\.(\d+))?e([+-]\d+)$/i.exec(str);
  if (!match) return sign + str;
  const [, intPart, fracPart = '', expStr] = match;
  const exp = parseInt(expStr, 10);
  const digits = intPart + fracPart;
  const pointPos = intPart.length + exp;
  let result: string;
  if (pointPos <= 0) {
    result = `0.${'0'.repeat(-pointPos)}${digits}`;
  } else if (pointPos >= digits.length) {
    result = digits + '0'.repeat(pointPos - digits.length);
  } else {
    result = `${digits.slice(0, pointPos)}.${digits.slice(pointPos)}`;
  }
  return sign + result;
}

/**
 * Render a dollar amount (item 5's precision rule): four decimals for
 * $0.0001 or more (unchanged from before); a NONZERO amount below $0.0001
 * rounds to two significant digits and renders in plain decimals — never
 * `$0.0000`, never exponent form. An amount of exactly `0` stays `$0.0000`
 * (an evidenced zero is not "a nonzero amount below the threshold").
 */
function formatDollarAmount(amount: number): string {
  if (amount === 0) return '$0.0000';
  const abs = Math.abs(amount);
  if (abs >= 0.0001) return `$${amount.toFixed(4)}`;
  const sign = amount < 0 ? '-' : '';
  const rounded = Number(abs.toPrecision(2));
  return `${sign}$${toPlainDecimalString(rounded)}`;
}

/** `resolveCostUsd`'s result: a billed amount, or `null` plus the one reason code that explains it. */
export interface CostUsdResolution {
  value: number | null;
  reason: string | null;
}

/**
 * Resolved billed amount plus, when it's `null`, the one reason code that
 * explains it — the single place `writeResponseDoc`'s frontmatter, Token
 * Detail `cost_usd` row and `## Usage` line all read from, so the three
 * never drift. Order of the reason ladder (item 1): `no_usage` first (no
 * worker usage ever reached capture, or the record's four priced categories
 * are all `null` with total 0); then, only once a real usage record exists
 * and carries no billed amount: `seat_billing` (the backend bills a
 * subscription seat — applies to every family); `incomplete_coverage` (Pi:
 * some but not all of the run's 2xx forwarder records carried a cost);
 * `not_reported` (Codex and Claude always; Pi when none of its 2xx records
 * carried a cost, including zero records).
 */
function resolveCostUsd(
  piResult: CaptureOpts['piResult'],
  billing: 'seat' | 'api' | undefined,
  providerCostCoverage: ProviderCostCoverage | undefined,
): CostUsdResolution {
  const usage = piResult ? normalizeUsage(piResult.usage) : undefined;
  if (!usage || isNoUsage(usage)) {
    return { value: null, reason: 'no_usage' };
  }
  if (usage.costUsd !== null) {
    return { value: usage.costUsd, reason: null };
  }
  if (billing === 'seat') {
    return { value: null, reason: 'seat_billing' };
  }
  if (providerCostCoverage && providerCostCoverage.k > 0 && providerCostCoverage.k < providerCostCoverage.n) {
    return { value: null, reason: 'incomplete_coverage' };
  }
  return { value: null, reason: 'not_reported' };
}

/** Render the Token Detail `cost_usd` cell: `$X` when billed, `— (<code>)` otherwise. */
function formatCostUsdCell(costUsd: CostUsdResolution): string {
  return costUsd.value !== null ? formatDollarAmount(costUsd.value) : `— (${costUsd.reason})`;
}

/** Render the Token Detail `rate_table` row (item 4): the table's own capture date, or why it has none. */
function formatRateTableRow(load: RateTableLoad): string {
  if (load.state === 'unreadable') return `unreadable (${load.cause})`;
  return load.captured ? `captured ${load.captured}` : 'unreadable (no_captured)';
}

/**
 * Per-run coverage of the forwarder's provider-usage tap (WK-0266 rulings 1,
 * 3, 7) — `n` is the number of 2xx `provider-usage.jsonl` records for the
 * run, `k` is how many of those carry a numeric `cost`, `costUsd` is the
 * billed amount this coverage is evidence for (the full sum when `k === n`
 * and `n > 0`, `null` otherwise — a full-coverage sum of 0 stays `0`), and
 * `billedPartialSum` is the sum of just the `k` known costs — shown in the
 * `provider_cost_coverage` row when `k < n` so the known dollars stay
 * visible even though the total undercounts (ruling 3).
 */
export interface ProviderCostCoverage {
  n: number;
  k: number;
  costUsd: number | null;
  billedPartialSum: number;
}

/**
 * Render the `provider_cost_coverage` row value per the provider-cost-coverage
 * rendering rule: `k/n` when every 2xx record carried a cost (including
 * `0/0`) or when none did (`k === 0`), else `k/n ($X billed)` with `X` the
 * sum of the known costs, e.g. `49/50 ($1.2345 billed)`; the billed note
 * only ever shows for `0 < k < n`, never for an all-or-nothing `k`. Returns
 * `undefined` (row omitted) when the caller has no coverage data at all
 * (non-pi families, whose traffic is CONNECT-tunnelled and never reaches the
 * forwarder's tap).
 */
function formatProviderCostCoverage(coverage: ProviderCostCoverage | undefined): string | undefined {
  if (!coverage) return undefined;
  const { n, k, billedPartialSum } = coverage;
  // n === 0 (no 2xx records at all) always has k === n (0 === 0), so it
  // falls through to the plain "k/n" branch below without a special case.
  // k === 0 with n > 0 (no 2xx record ever carried a cost) is not an
  // evidenced partial bill either — plain "k/n", no billed note.
  if (k === n || k === 0) return `${k}/${n}`;
  return `${k}/${n} (${formatDollarAmount(billedPartialSum)} billed)`;
}

/**
 * Render the `## Token Detail` section (WK-0123): the full per-field
 * breakdown a family reports (nulls render as `—`), plus the billed
 * `cost_usd` (a dollar figure or `— (<reason>)`) and the rate-table-derived
 * `est_cost_usd`. Frontmatter keeps the old rolled-up `total_tokens`/
 * `cost_usd` pair for backward compat; this section is the new, non-lossy
 * detail.
 */
function formatTokenDetailSection(
  rawUsage: WorkerUsageDetail | undefined,
  modelId: string | undefined,
  billing: 'seat' | 'api' | undefined,
  rateKeyPrefix: string | undefined,
  providerCostCoverage: ProviderCostCoverage | undefined,
  rateTableLoad: RateTableLoad | undefined,
  costUsd: CostUsdResolution,
  claudeReportedModels?: string[],
): string[] {
  if (!rawUsage) return [];
  const usage = normalizeUsage(rawUsage);
  const estCostUsd = computeEstCostUsd(rawUsage, modelId, billing, rateKeyPrefix, rateTableLoad, claudeReportedModels);
  // Mirrors computeEstCostUsd's own id resolution so the displayed rate_key
  // is always the exact key that estimate was (or would have been) looked
  // up under -- several_models shows no key, same as no_model_id.
  const claudeSelection = selectClaudeRateModelId(modelId, claudeReportedModels);
  const rateKeyModelId =
    claudeSelection.kind === 'several_models' ? undefined : claudeReportedModels !== undefined ? claudeSelection.modelId : modelId;
  const rateKey = resolveRateKey(rateKeyModelId, rateKeyPrefix);
  const load = rateTableLoad ?? loadTokenRates();
  const rows: Array<[string, string]> = [
    ['input_tokens', formatTokenCount(usage.inputTokens)],
    ['output_tokens', formatTokenCount(usage.outputTokens)],
    ['cache_read_tokens', formatTokenCount(usage.cacheReadTokens)],
    ['cache_write_tokens', formatTokenCount(usage.cacheWriteTokens)],
    ['cache_write_1h_tokens', formatTokenCount(usage.cacheWrite1hTokens)],
    ['reasoning_tokens', formatTokenCount(usage.reasoningTokens)],
    ['total_tokens', formatTokenCount(usage.totalTokens)],
    ['cost_usd', formatCostUsdCell(costUsd)],
    ['est_cost_usd', estCostUsd],
    // WK-0266 ruling 7: additive row, shown whenever Token Detail renders,
    // including when a billed cost makes the rate-table lookup unnecessary.
    ['rate_key', rateKey ?? formatTokenCount(null)],
    ['rate_table', formatRateTableRow(load)],
  ];
  const coverageValue = formatProviderCostCoverage(providerCostCoverage);
  if (coverageValue !== undefined) {
    rows.push(['provider_cost_coverage', coverageValue]);
  }
  return [
    '## Token Detail',
    '',
    '| Field | Count |',
    '|-------|-------|',
    ...rows.map(([field, count]) => `| ${field} | ${count} |`),
    '',
  ];
}

export interface CaptureOpts {
  /** Windows path to the run dir */
  runDir: string;
  /** The handoff record */
  handoff: { id: string; title: string; mode: string };
  /** Delivery outcome */
  delivery: DeliveryOutcome;
  /**
   * Worker adapter result (usage, outcome) — `usage` carries the full
   * per-field breakdown (WK-0123). `stopReason` (WK-0187) is the adapter's
   * facts-only classification of the final assistant message/process state
   * (e.g. `error`, `length`, `all_attempts_errored`) — surfaced verbatim into
   * the response doc's `worker_stop_reason` frontmatter field so an operator
   * can distinguish an infra-refusal from a truncation without opening
   * `worker-output.log`; never consulted by `deriveVerdict`.
   */
  piResult?: { outcome: string; usage: WorkerUsageDetail; stopReason?: string };
  /**
   * Bare model id (`ResolvedModel.modelId`, not the `backend/modelId`
   * canonical string in `model` below) — the rate-table lookup key
   * (`contract/token-rates.json` is keyed by canonical model id; WK-0123).
   */
  modelId?: string;
  /** Backend billing kind (`repo-config.ts`'s `BackendEntry.billing`; WK-0123) — defaults to `api` when absent. */
  billing?: 'seat' | 'api';
  /**
   * Rate-table key namespace (`repo-config.ts`'s `BackendEntry.rate_key_prefix`;
   * WK-0266 ruling 5) — the exact string prepended to `modelId` for the
   * rate-table lookup. Defaults to `''` when absent (unchanged lookup).
   */
  rateKeyPrefix?: string;
  /**
   * Optional rate-table load result (test seam; see `RateTableLoad`'s own
   * doc comment) — absent means `computeEstCostUsd` uses the vendored
   * `contract/token-rates.json` as today.
   */
  rateTableLoad?: RateTableLoad;
  /**
   * Forwarder provider-usage-tap coverage for this run (WK-0266 ruling 7) —
   * threaded only for the `pi` family (pipeline.ts's call site), since that
   * is the only traffic the forwarder's plain-HTTP tap can read (codex/claude
   * are CONNECT-tunnelled TLS — WK-0266 Scope "Out"). Absent renders no
   * `provider_cost_coverage` row at all, rather than a misleading `0/0`.
   */
  providerCostCoverage?: ProviderCostCoverage;
  /** Compaction statistics from parsePiOutput (T33 Phase 3). */
  compaction?: PiCompaction;
  /** Model used */
  model?: string;
  /**
   * Resolved backend family (pi/codex/claude), threaded from `model.family`
   * at the pipeline.ts call site (WK-0136). Used for the provenance
   * write-back's `agent` field, which previously hardcoded `'pi'`
   * regardless of which family actually ran; falls back to `model` when
   * absent.
   */
  family?: BackendFamily;
  /** Isolation backend */
  isolationBackend?: string;
  /**
   * The worker's final assistant message, verbatim (DEC-0010 diagnosis
   * channel) — rendered as the `## Worker Report` section, evidence only,
   * never consulted by the verdict ladder below. Typically `piResult`'s own
   * `lastAssistantText` (adapters/pi.ts). WK-0251: this is now the FALLBACK
   * source for that section — `resolveWorkerReportText` below prefers a
   * valid `recoveryEvidence`'s non-empty `report` field (claude/codex
   * implement, whose final message is schema-only JSON with nowhere else for
   * prose to live) and only falls back to this field when `report` is
   * absent/empty, which is unchanged behavior for pi implement and every
   * reviewer/redteam/explorer/research run.
   */
  lastAssistantText?: string;
  /**
   * The worker's concatenated transcript text across EVERY assistant message
   * in the run (WK-0187 backstop), typically `piResult`'s own
   * `accumulatedText` (adapters/pi.ts) — deliberately NOT `lastAssistantText`
   * (last-message-only), because a legitimate run ending on a pure-tool-call
   * final turn has an empty `lastAssistantText` despite a real, non-empty
   * transcript. `deriveVerdict` refuses `delivered` for advisory modes
   * (code_review/redteam/research) when this is present and empty — the
   * structural signal that nothing was ever produced. Absent (not an empty
   * string) skips the check entirely, so callers that don't thread this
   * field through see no behavior change.
   */
  accumulatedText?: string;
  /** Credential profile names granted for this run (names only; S3 T10). */
  credentialsGranted?: string[];
  /**
   * Whether this run's handoff carried `web: true` — the open
   * forwarder grant, not whether the harness's own web tools (Claude
   * WebSearch/WebFetch, Codex live search) were granted; that is a
   * narrower condition (`research` mode AND this flag) decided in
   * pipeline.ts, never here. Rendered as `web_granted` in the response
   * doc frontmatter, beside `credentials_granted`, for every run.
   */
  webGranted?: boolean;
  /** Resolved backend base_url actually used (never the {{WIN_HOST}} template; S3 ruling 8). */
  baseUrl?: string;
  /** Resolved backend name (S3 ruling 1/8). */
  backend?: string;
  /** Pi harness version captured by preflight's PI_VERSION probe (S3 ruling 7). */
  piVersion?: string;
  /**
   * Effort/reasoning level requested for this run (WK-0122) — deterministic
   * pipeline input (`DispatchOpts.effort`), never LLM output. Rendered as
   * `effort_requested` in the response doc frontmatter; empty string when
   * effort was not requested.
   */
  effort?: string;
  /**
   * The run's own start time, in `Date.prototype.toISOString` form, taken
   * from code's own clock before any clone/jail work begins -- never the
   * worker's report. Rendered as `started_at` in the response doc
   * frontmatter, directly after `effort_requested`; omitted when the
   * caller doesn't pass one, in which case the doc still writes
   * `completed_at` alone.
   */
  startedAt?: string;
  /** Best-effort backend fingerprint — host/model always present when probed, serverVersion null when the backend has no version endpoint (S3 ruling 8). */
  backendFingerprint?: BackendFingerprint;
  /**
   * Extracted + validated `kb-dispatch-recovery.v1` evidence (D1 ruling 1;
   * `wiki/plans/PLN-0004/execution/mid_project_review_rulings.md`) from the
   * worker/reviewer/redteam's terminal fenced output block. Rendered as a
   * `## Recovery Signal` section whenever present — an invalid/unparseable
   * block renders as a `**Parse failed:**` notice rather than being omitted
   * silently. DEC-0037 role asymmetry (reverses DEC-0023 V4 note 3 for
   * advisory modes; WK-0125), enforced in `deriveVerdict` below: for
   * `implement` this is diagnostic evidence only and never changes the
   * verdict (delivery authority is the scope-checked commit — WK-0125 adds
   * constrained decoding at the pipeline layer to make the block more
   * reliably parseable, without changing this asymmetry). For
   * `code_review`/`redteam` the block is now opportunistic: a valid block
   * drives mechanical merge gating (`delivered`, `delivery_method:
   * structured`); an absent/invalid block falls back to prose (`delivered`,
   * `delivery_method: prose_fallback`) instead of hard-failing the run.
   */
  recoveryEvidence?: RecoveryBlockEvidence;
  /** Host validation result for an implement delivery; renders one line under `## Outcome`. Absent for every other mode. */
  hostValidation?: HostValidationSummary;
  /**
   * The wiki source's commit at run time (WK-0135): the mother repo's own
   * HEAD when wiki/ is tracked (the clone commit IS the wiki commit), or the
   * separate nested-private wiki repo's HEAD otherwise. Best-effort —
   * undefined when the probe failed (pipeline.ts degrades gracefully rather
   * than failing the run). Rendered as `wiki_commit` in both the response
   * doc frontmatter and the HO provenance write-back.
   */
  wikiCommit?: string;
  inferenceProvider?: string;
  /**
   * Host-side, deterministic mount-write manifest (WK-0164): per-`export_mount`
   * files whose mtime is newer than the run's start time, walked by
   * pipeline.ts after the worker exits — never a worker self-report. Renders
   * as a `## Mount Writes` section when non-empty; omitted entirely when
   * absent/empty.
   */
  mountWrites?: Array<{ mountPath: string; files: string[] }>;
  /**
   * The run's parsed `tunnel-destinations.log` (tunnel.ts's
   * `parseDeniedDestinations`) — host-side, deterministic, never a worker
   * self-report. Renders as a `## Denied Destinations` section, host and
   * port only (never a path, query or header), when the destination list or
   * the unreadable-line count is non-zero; omitted entirely otherwise.
   */
  deniedDestinations?: ParsedDeniedDestinations;
  /**
   * The run's launch value list (secret-scrub.ts). When set, the rendered
   * response doc — frontmatter, worker report and every other section — is
   * scrubbed before it is written, and the scrubbed text is returned so the
   * canonical `wiki/handoffs/` copy is written from it too.
   */
  secretValues?: ReadonlyArray<SecretValue>;
  /**
   * The kept commits (newest first) the work item's branch already carried
   * when this run's clone was cut from it (pipeline.ts reads the branch's
   * unfinished tail before the clone is created), when the tail is
   * non-empty. Rendered as `resumed_from` in the frontmatter; omitted when
   * absent.
   */
  resumedFrom?: string[];
  /**
   * The distinct models the claude CLI's own result line reports it ran
   * (`parseClaudeOutput`'s `canonicalModels`) -- threaded only for the
   * claude family (pipeline.ts's call site); absent for every other family,
   * leaving `computeEstCostUsd`/`formatTokenDetailSection`'s rate-lookup id
   * unchanged (the configured `modelId`). Declared optional, like
   * `startedAt` above, so callers outside this field's own write scope
   * still typecheck.
   */
  claudeReportedModels?: string[];
  /**
   * Every agent file the prompt was built from (`assemblePrompt`'s `agentFiles`), sorted by
   * path: rendered as one `agent_files` frontmatter line, `<path>@<sha256>` each.
   */
  agentFiles?: Array<{ path: string; sha256: string }>;
  /**
   * Lowercase hex SHA-256 of this run's `worker-output.log` bytes
   * (`computeTranscriptSha256`), computed after the worker has exited so
   * the log is complete. Rendered as `transcript_sha256` in the
   * frontmatter when set; omitted when not (docs/run_metrics.md).
   */
  transcriptSha256?: string;
}

export interface CaptureResult {
  responsePath: string;
  responseContent: string;
  outcome: ResponseOutcome;
  reason?: string;
}

export interface ProvenanceWriteBack {
  /** Fields to merge into the HO frontmatter */
  fields: Record<string, string | boolean | string[]>;
}

/**
 * DEC-0010 mechanical verdict vocabulary. Computed exclusively from
 * delivery-gate facts and mode deliverable checks (`deriveVerdict` below) —
 * no worker input is ever consulted. `timed_out`/`cancelled` are set at the
 * pipeline/controller level on paths that never reach `writeResponseDoc` at
 * all (e.g. a watchdog-killed worker); `deriveVerdict` itself never returns
 * them.
 */
export type ResponseOutcome = 'delivered' | 'failed' | 'refused' | 'timed_out' | 'cancelled';

/**
 * The branch the land actually used (one per work item, `dispatch/<work item>`),
 * meaningful only once a commit actually landed; refused/no-op/conflict/error
 * outcomes carry no branch value. No per-handoff fallback: the land call
 * always reports the branch it landed on.
 */
function deriveBranch(delivery: DeliveryOutcome): string {
  return delivery.status === 'delivered' ? delivery.branch : '';
}

/**
 * `deriveVerdict`'s return: the mechanical outcome plus a machine-set reason
 * code for every non-`delivered` result. `deliveryMethod` (WK-0125/DEC-0037)
 * is a SEPARATE observability field from `reason` — it names how a
 * `code_review`/`redteam` result was obtained (`structured` from a valid
 * recovery block vs. `prose_fallback` from the chat transcript), not to be
 * confused with `DeliveryOutcome`/the git delivery-gate result the rest of
 * this module calls `delivery`. Unset for `implement`/`research`, where the
 * structured/prose fork doesn't apply.
 */
interface VerdictResult {
  outcome: ResponseOutcome;
  reason?: string;
  deliveryMethod?: 'structured' | 'prose_fallback';
}

/**
 * Mechanical verdict ladder (DEC-0010 rule 2 — "completion is mechanical;
 * workers never assert done/not-done"). Every branch reads only delivery-gate
 * facts, the handoff's mode, and (for research/redteam crash detection only)
 * the Pi adapter's facts-only process classification — never the worker's
 * chat text, and never a worker-authored self-report file as authority. The
 * one exception is `recoveryEvidence.valid` for code_review/redteam (DEC-0037,
 * below) — even there the branch reads only whether extraction/validation
 * succeeded, never the worker's narrative content inside the block.
 *
 * DEC-0037 role asymmetry (reverses DEC-0023 V4 note 3 —
 * `wiki/plans/PLN-0004/execution/mid_project_review_rulings.md` — for
 * advisory modes only; WK-0125): for `implement`, the `kb-dispatch-
 * recovery.v1` block is diagnostic evidence ONLY — an absent or malformed
 * block never changes this ladder's verdict, because delivery authority is
 * the scope-checked commit (unchanged by DEC-0037 — implement mode gets
 * constrained decoding at the pipeline layer instead, which makes the block
 * more reliably parseable without touching this ladder). For
 * `code_review`/`redteam`, the block is now opportunistic, not the
 * deliverable: a valid block drives mechanical merge gating (`delivered`,
 * `delivery_method: structured`); an absent or invalid block falls back to
 * prose (`delivered`, `delivery_method: prose_fallback`) instead of the old
 * hard `failed`/`missing_review_artifact` — the review's prose is the
 * deliverable when the structured shortcut isn't available, never a
 * discarded artifact.
 *
 * Ladder:
 *   1. Delivery-gate refusals (out-of-scope / secret-in-diff) -> `refused`.
 *   2. Delivery-gate errors (conflict / git error) -> `failed`.
 *   3. Mode-specific deliverable check:
 *      - implement: an in-scope diff landed on the branch -> `delivered`;
 *        an idempotent redelivery (`no_changes` — the exact same tree is
 *        already on the branch from the same base) -> also `delivered`;
 *        an empty delta (`no_delta` — the worker's tree matches the base
 *        tree, so no branch was ever created) -> `failed` (`no_deliverable`
 *        — DEC-0010's "silence plus no deliverable is failure, never
 *        success"). `recoveryEvidence` is never consulted in this branch.
 *      - code_review: a crashed/errored worker process (`piResult.outcome`
 *        `failed`/`error`) fails with reason `process_error`, checked FIRST,
 *        whatever transcript or block it left. Next, before the
 *        block-validity fallback
 *        (WK-0187 backstop, below): an empty accumulated transcript ->
 *        `failed` (`empty_transcript`) — structural, mode-wide, since for an
 *        advisory mode the transcript IS the product (no diff ever lands).
 *        Otherwise: a valid block -> `delivered` (`delivery_method:
 *        structured`, no reason); an invalid/absent block -> `delivered`,
 *        reason `prose_fallback` (`delivery_method: prose_fallback`,
 *        DEC-0037) — the chat transcript (`## Worker Report`) is the
 *        deliverable in that case.
 *      - redteam: same empty-transcript backstop and block-validity fallback
 *        as code_review, but a crashed/errored worker process
 *        (`piResult.outcome` `failed`/`error`) still fails with reason
 *        `process_error` regardless of transcript/block — checked FIRST and
 *        dominant over both, so prose fallback only ever covers a
 *        malformed/absent BLOCK from a process that otherwise ran and
 *        produced real output, never a process that produced no real output
 *        at all (DEC-0010: no worker-authored content can manufacture a
 *        success verdict).
 *      - research: no deliverable block exists for this mode (prose-only,
 *        ruling 1 item 1) — the transcript IS the product (`## Worker
 *        Report`); `delivered` here claims only "the process ran to
 *        completion", never findings quality. A crashed/errored process
 *        still fails (checked first, same as redteam), then the same
 *        empty-transcript backstop.
 *      - explore_code (WK-0183): mirrors research exactly — read-only
 *        codebase exploration, no diff ever lands, the transcript/prose is
 *        the product. A crashed/errored process still fails (checked first),
 *        then the same empty-transcript backstop, otherwise `delivered`.
 *
 * WK-0187 backstop predicate: keyed off `accumulatedText` (the WHOLE
 * transcript), never `lastAssistantText`/`worker_report_chars` (last message
 * only) — a legitimate run ending on a pure-tool-call final turn has an
 * empty last message but a non-empty transcript, and must not false-flip to
 * `failed`. Only fires when `accumulatedText` is present (an empty STRING,
 * not merely absent) and trims to nothing; absent (caller didn't thread it
 * through) skips the check entirely — no behavior change for such callers.
 */
function isEmptyTranscript(accumulatedText: string | undefined): boolean {
  return accumulatedText !== undefined && accumulatedText.trim().length === 0;
}

function deriveVerdict(
  delivery: DeliveryOutcome,
  handoffMode: HandoffMode,
  piResult?: CaptureOpts['piResult'],
  recoveryEvidence?: RecoveryBlockEvidence,
  accumulatedText?: string,
): VerdictResult {
  if (delivery.status === 'refused_out_of_scope' || delivery.status === 'secret_in_diff') {
    return { outcome: 'refused', reason: delivery.status };
  }
  if (delivery.status === 'conflict') {
    return { outcome: 'failed', reason: 'delivery_conflict' };
  }
  if (delivery.status === 'error') {
    return { outcome: 'failed', reason: 'delivery_error' };
  }
  if (handoffMode === 'implement') {
    if (delivery.status === 'delivered') return { outcome: 'delivered' };
    if (delivery.status === 'no_changes') return { outcome: 'delivered' }; // F1: idempotent redelivery
    if (delivery.status === 'no_delta') return { outcome: 'failed', reason: 'no_deliverable' }; // F2: empty delta
  }
  if (handoffMode === 'code_review') {
    // A crashed/errored worker process is not a finished review, whatever
    // transcript or block it left — checked first, as for redteam.
    if (piResult?.outcome === 'failed' || piResult?.outcome === 'error') {
      return { outcome: 'failed', reason: 'process_error' };
    }
    // WK-0187 backstop: structural, mode-wide — see the ladder doc comment.
    if (isEmptyTranscript(accumulatedText)) {
      return { outcome: 'failed', reason: 'empty_transcript' };
    }
    // DEC-0037 (reverses DEC-0023 V4 note 3 for advisory modes; WK-0125):
    // the block is opportunistic, not the deliverable — never hard-fail a
    // genuine review over a JSON shape mismatch.
    if (!recoveryEvidence?.valid) {
      return { outcome: 'delivered', reason: 'prose_fallback', deliveryMethod: 'prose_fallback' };
    }
    return { outcome: 'delivered', deliveryMethod: 'structured' };
  }
  if (handoffMode === 'redteam') {
    // Crash detection is UNCHANGED and dominant (checked before the
    // empty-transcript backstop and the block-validity fallback) — see the
    // ladder doc comment above.
    if (piResult?.outcome === 'failed' || piResult?.outcome === 'error') {
      return { outcome: 'failed', reason: 'process_error' };
    }
    if (isEmptyTranscript(accumulatedText)) {
      return { outcome: 'failed', reason: 'empty_transcript' };
    }
    if (!recoveryEvidence?.valid) {
      return { outcome: 'delivered', reason: 'prose_fallback', deliveryMethod: 'prose_fallback' };
    }
    return { outcome: 'delivered', deliveryMethod: 'structured' };
  }
  if (handoffMode === 'research') {
    if (piResult?.outcome === 'failed' || piResult?.outcome === 'error') {
      return { outcome: 'failed', reason: 'process_error' };
    }
    if (isEmptyTranscript(accumulatedText)) {
      return { outcome: 'failed', reason: 'empty_transcript' };
    }
    return { outcome: 'delivered' };
  }
  if (handoffMode === 'explore_code') {
    if (piResult?.outcome === 'failed' || piResult?.outcome === 'error') {
      return { outcome: 'failed', reason: 'process_error' };
    }
    if (isEmptyTranscript(accumulatedText)) {
      return { outcome: 'failed', reason: 'empty_transcript' };
    }
    return { outcome: 'delivered' };
  }
  return { outcome: 'failed', reason: 'unknown_mode' };
}

function describeBaseline(b: HostValidationBaselineSummary | undefined): string {
  if (b === undefined) return '';
  if (b.status === 'not_run') return ` The same steps did not run on the base commit (${b.reason.replace(/\s+/g, ' ').trim()}).`;
  if (b.alsoFailing.length === 0) return ' The base commit passes the same commands, so this delivery introduced the failure.';
  return ` Also failing on the base commit: ${b.alsoFailing.join(', ')}.`;
}

/** Facts only: the limit, and the host's own load average and CPU count when the step ended. */
function describeTimedOutStep(t: TimedOutStepSummary): string {
  return `${t.name}'s host load average (1 min) was ${t.loadAvg1m} across ${t.cpuCount} CPUs when it ended.`;
}

function describeHostValidation(v: HostValidationSummary): string {
  switch (v.status) {
    case 'pass':
      return v.commandCount === 0
        ? 'Host validation: no command ran (none registered in wiki/.dispatch/validation.json); merge-delivery refuses NO_VALIDATION_REGISTRY unless an operator overrides.'
        : 'Host validation: pass.';
    case 'fail': {
      const timedOut = v.timedOutCommands ?? [];
      // The setup step is told apart by its own marked field, never by its name
      // (a registered command can itself be named "setup").
      const setupTimedOut = timedOut.find((t) => t.isSetup);
      if (setupTimedOut !== undefined) {
        return `Host validation: fail (setup timed out at ${setupTimedOut.limitSeconds} s, so no registered command ran). ${describeTimedOutStep(setupTimedOut)} A timeout is not a test failure and needs no fix-up. The next dispatch call (a review, the next slice, or a fix-up) or merge-delivery runs the validation again. The limit is timeout_ms in wiki/.dispatch/validation.json.${describeBaseline(v.baseline)}`;
      }
      // Point 1: a timed-out step is named apart from a failed one, with its limit in seconds.
      const failedPart = v.failedCommands.join(', ');
      const timedOutPart = timedOut.map((t) => `${t.name}: timed out at ${t.limitSeconds} s`).join(', ');
      const commandsPart = [failedPart, timedOutPart].filter((p) => p.length > 0).join('; ');
      // Point 2: the load, the CPU count, that it is not a test failure, the gate calls that
      // re-run it, and where the limit lives.
      const timedOutNote =
        timedOut.length > 0
          ? ` ${timedOut.map(describeTimedOutStep).join(' ')} A timeout is not a test failure and needs no fix-up. The next dispatch call (a review, the next slice, or a fix-up) or merge-delivery runs the validation again. The limit is timeout_ms in wiki/.dispatch/validation.json.`
          : '';
      return `Host validation: fail (${commandsPart}).${timedOutNote}${describeBaseline(v.baseline)}`;
    }
    case 'not_run':
      return `Host validation: not run (${v.reason.replace(/\s+/g, ' ').trim()}).`;
  }
}

function describeOutcome(delivery: DeliveryOutcome): string {
  switch (delivery.status) {
    case 'delivered': {
      const base = `Delivered to \`${delivery.branch}\` at commit \`${delivery.commitSha}\`.`;
      if (delivery.ignoredFiles && delivery.ignoredFiles.length > 0) {
        return `${base} Note: ${delivery.ignoredFiles.length} gitignored file(s) under write_scope were skipped: ${delivery.ignoredFiles.join(', ')}.`;
      }
      return base;
    }
    case 'no_changes':
      return 'No changes were delivered (either the worker made none, or this is an idempotent redelivery already landed on the branch).';
    case 'no_delta':
      if (delivery.ignoredFiles && delivery.ignoredFiles.length > 0) {
        return `No changes: worker wrote only gitignored paths (${delivery.ignoredFiles.join(', ')}); delivery's "git add -A" cannot capture them.`;
      }
      return 'No changes: the worker produced no diff from the base tree. No branch was created.';
    case 'refused_out_of_scope':
      if (delivery.cause === 'conflict_markers') {
        return `Refused: ${delivery.offendingPaths.join(', ')} still holds a conflict block git wrote (a "<<<<<<<"/"======="/">>>>>>>" marker left in). Diff quarantined at \`${delivery.quarantinePath}\`.`;
      }
      return `Refused: changes touched paths outside the declared write_scope (${delivery.offendingPaths.join(', ')}). Diff quarantined at \`${delivery.quarantinePath}\`.`;
    case 'secret_in_diff':
      return `Refused: the delivered tree holds credential value(s) (${delivery.names.join(', ')}). Diff quarantined at \`${delivery.quarantinePath}\`.`;
    case 'conflict':
      return `Delivery conflict: the branch already carries a different tree from the same base (existing tree \`${delivery.existingTree}\`, new tree \`${delivery.newTree}\`). Nothing was landed.`;
    case 'error':
      return `Delivery error: ${delivery.message}`;
    default: {
      const exhaustiveCheck: never = delivery;
      return exhaustiveCheck;
    }
  }
}

function formatChangedFilesSection(delivery: DeliveryOutcome): string {
  const files = delivery.status === 'delivered' ? delivery.changedFiles : [];
  if (files.length === 0) return '(none)';
  return files.map((file) => `- ${file}`).join('\n');
}

/**
 * Render `## Usage` (item 5): the tokens line reads `unavailable` under the
 * same `no_usage` condition the frontmatter's `total_tokens: null` uses; the
 * cost line always names both figures — `billed $X` or `billed unknown
 * (<code>)` — followed by `estimate <E>`, where `<E>` is exactly the
 * `est_cost_usd` Token Detail row's own value (the caller computes both from
 * the same inputs).
 */
function formatUsageSection(
  piResult: CaptureOpts['piResult'],
  costUsd: CostUsdResolution,
  estCostUsd: string,
): string {
  const noUsage = costUsd.reason === 'no_usage';
  const tokensLine = noUsage ? '- Tokens: unavailable' : `- Tokens: ${piResult?.usage.totalTokens ?? 0}`;
  const costLine =
    costUsd.value !== null
      ? `- Cost: billed ${formatDollarAmount(costUsd.value)}; estimate ${estCostUsd}`
      : `- Cost: billed unknown (${costUsd.reason}); estimate ${estCostUsd}`;
  return `${tokensLine}\n${costLine}`;
}

/**
 * Resolve the text rendered into the `## Worker Report` section AND counted
 * into `worker_report_chars` (WK-0251) — always the SAME source, so the
 * stamped fact matches what a reader of the section actually sees. Prefers
 * a valid recovery block's non-empty `report` field (claude/codex implement:
 * DEC-0037 constrained decoding forces the final message to be schema-only
 * JSON, so the human-readable report has nowhere else to live but this
 * field); falls back to `lastAssistantText` verbatim otherwise — pi
 * implement (no constrained decoding) and every reviewer/redteam/explorer/
 * research run, none of which populate `report`, see no change. `report`
 * fully REPLACES `lastAssistantText` when present; the two are never
 * concatenated.
 */
function resolveWorkerReportText(
  lastAssistantText: string | undefined,
  recoveryEvidence: RecoveryBlockEvidence | undefined,
): string | undefined {
  const report = recoveryEvidence?.valid ? recoveryEvidence.result?.report : null;
  if (typeof report === 'string' && report.trim().length > 0) {
    return report;
  }
  return lastAssistantText;
}

/**
 * Render the `## Worker Report` section body (DEC-0010 diagnosis channel):
 * `resolveWorkerReportText`'s resolved text, embedded VERBATIM as evidence —
 * never parsed, never consulted by `deriveVerdict` above. Absent/empty text
 * (no final message or `report` captured at all, e.g. a crashed or empty
 * event stream) renders an explicit placeholder rather than a blank section.
 */
function formatWorkerReportSection(workerReportText: string | undefined): string {
  return workerReportText && workerReportText.length > 0 ? workerReportText : '(no final message captured)';
}

/**
 * Render the `## Recovery Signal` section (D1 ruling 1; V4 note 3) from the
 * `kb-dispatch-recovery.v1` evidence extracted from the worker/reviewer/
 * redteam's terminal output block. An absent/invalid block renders a
 * `**Parse failed:**` notice instead of a table, listing every diagnostic
 * `extractRecoveryBlock`/`validateRecoveryPayload` collected — this keeps a
 * missing section from reading as silent success. This rendering is always
 * diagnostic-only from `writeResponseDoc`'s point of view; whether it also
 * drives the run's verdict is `deriveVerdict`'s call (V4 note 3 role
 * asymmetry), not this function's.
 */
function formatRecoveryBlockSection(evidence: RecoveryBlockEvidence): string[] {
  const lines: string[] = ['## Recovery Signal', ''];

  if (!evidence.valid || !evidence.result) {
    const detail = evidence.diagnostics
      .map((d) => `${d.code}: ${d.message}${d.path ? ` (${d.path})` : ''}`)
      .join('; ');
    lines.push(`**Parse failed:** ${detail || 'no diagnostics recorded'}`, '');
    return lines;
  }

  const payload: RecoveryBlockPayload = evidence.result;
  lines.push(`**Reported outcome:** ${payload.reported_outcome}`);
  if (payload.kind) {
    lines.push(`**Kind:** ${payload.kind}`);
  }
  if (payload.summary) {
    lines.push('', payload.summary);
  }

  if (payload.findings.length > 0) {
    lines.push('', '### Findings', '| ID | Severity | Blocking | Title |', '|----|----------|----------|-------|');
    for (const finding of payload.findings) {
      lines.push(`| ${finding.id} | ${finding.severity} | ${finding.blocking ? 'yes' : 'no'} | ${finding.title} |`);
    }
  }

  // One line per dropped `affected_paths` entry, outside the `### Findings`
  // table, naming the finding id and the entry's position — never the
  // dropped path value (a response doc is committed, and the committed
  // copy rewrites only three host roots).
  if (payload.droppedAffectedPaths.length > 0) {
    lines.push('');
    for (const dropped of payload.droppedAffectedPaths) {
      lines.push(`- Dropped affected path: finding ${dropped.findingId}, position ${dropped.position} (not repo-relative)`);
    }
  }

  if (payload.reviewed_controls.length > 0) {
    lines.push('', '### Reviewed Controls', '| Control | Result |', '|---------|--------|');
    for (const control of payload.reviewed_controls) {
      lines.push(`| ${control.control_id} | ${control.result} |`);
    }
  }

  lines.push('');
  return lines;
}

/**
 * Render the `## Mount Writes` section (WK-0164) — a per-mount subsection
 * (mount path as heading) listing the relative file paths the host-side walk
 * found newer than run start. Returns an empty array (nothing rendered) when
 * `mountWrites` is absent/empty.
 */
function formatMountWritesSection(mountWrites: CaptureOpts['mountWrites']): string[] {
  if (!mountWrites || mountWrites.length === 0) return [];
  const lines: string[] = ['## Mount Writes', ''];
  for (const mount of mountWrites) {
    lines.push(`### ${mount.mountPath}`, '');
    if (mount.files.length === 0) {
      lines.push('(none)');
    } else {
      lines.push(...mount.files.map((file) => `- ${file}`));
    }
    lines.push('');
  }
  return lines;
}

/** Lines rendered before a "and N more destinations" summary line takes over. */
const MAX_RENDERED_DENIED_DESTINATIONS = 20;

/**
 * Render the `## Denied Destinations` section from the run's parsed
 * `tunnel-destinations.log` (tunnel.ts's `parseDeniedDestinations`) — host
 * and port only, never a path, query or header. Caps the rendered list at
 * `MAX_RENDERED_DENIED_DESTINATIONS` (the parser itself returns every
 * distinct destination; the cap lives here), collapsing the rest into one
 * "and N more destinations" line. Returns an empty array when there is
 * nothing to show: no destinations and no unreadable line.
 */
function formatDeniedDestinationsSection(deniedDestinations: CaptureOpts['deniedDestinations']): string[] {
  if (!deniedDestinations) return [];
  const { destinations, unreadable } = deniedDestinations;
  if (destinations.length === 0 && unreadable === 0) return [];

  const lines: string[] = ['## Denied Destinations', ''];
  const shown = destinations.slice(0, MAX_RENDERED_DENIED_DESTINATIONS);
  for (const entry of shown) {
    lines.push(`- ${entry.destination} (${entry.count} ${entry.count === 1 ? 'request' : 'requests'})`);
  }
  const remaining = destinations.length - shown.length;
  if (remaining > 0) {
    lines.push(`- and ${remaining} more destinations`);
  }
  if (unreadable !== 0) {
    lines.push(`${unreadable} destination log lines could not be read.`);
  }
  lines.push('');
  return lines;
}

/**
 * Serialize a `BackendFingerprint` for the `backend_fingerprint` provenance
 * field. host/model are written even when `serverVersion` is null (no
 * version endpoint for this backend kind, or the probe failed) — losing
 * host/model just because the version half is unprobeable throws away real
 * signal (this was the bug: the caller used to narrow to `serverVersion`
 * alone and drop the whole fingerprint whenever it was null).
 */
function formatBackendFingerprint(fingerprint: BackendFingerprint): string {
  return `${fingerprint.host}|${fingerprint.model}|${fingerprint.serverVersion ?? 'unknown'}`;
}

/** Placeholder fed to `computeEstCostUsd` when no `piResult` reached capture at all — every category unknown, total 0, so the estimate reads `unavailable (no_usage)` same as a genuinely empty stream. */
const EMPTY_USAGE: WorkerUsageDetail = {
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  cacheWrite1hTokens: null,
  reasoningTokens: null,
  totalTokens: 0,
  costUsd: null,
};

/**
 * Lowercase hex SHA-256 of a run folder's `worker-output.log` bytes (every
 * family's own transcript file, docs/run_metrics.md), or `null` when that
 * file does not exist. Never throws — `createHash` from `node:crypto`, the
 * same as the hashes of the agent files.
 */
export function computeTranscriptSha256(runDir: string): string | null {
  try {
    const raw = readFileSync(join(runDir, 'worker-output.log'));
    return createHash('sha256').update(raw).digest('hex');
  } catch {
    return null;
  }
}

/**
 * Build the `HO-XXXX.response.md` content and write it into the run dir.
 * Structured frontmatter header (outcome/model/isolation/usage/branch/changed
 * files) followed by a free-form findings body (spec §5).
 */
export async function writeResponseDoc(opts: CaptureOpts): Promise<DispatchResult<CaptureResult>> {
  const { runDir, handoff, delivery, piResult, model, isolationBackend } = opts;

  const verdict = deriveVerdict(delivery, handoff.mode as HandoffMode, piResult, opts.recoveryEvidence, opts.accumulatedText);
  const branch = deriveBranch(delivery);
  const changedFiles = delivery.status === 'delivered' ? delivery.changedFiles : [];
  const costUsd = resolveCostUsd(piResult, opts.billing, opts.providerCostCoverage);
  const noUsage = costUsd.reason === 'no_usage';
  const totalTokens = noUsage ? null : (piResult?.usage.totalTokens ?? 0);
  const usageForEstimate = piResult?.usage ?? EMPTY_USAGE;
  const estCostUsd = computeEstCostUsd(usageForEstimate, opts.modelId, opts.billing, opts.rateKeyPrefix, opts.rateTableLoad, opts.claudeReportedModels);
  const changedFilesYaml = `[${changedFiles.map((file) => JSON.stringify(file)).join(', ')}]`;
  const credentialsGrantedYaml = `[${(opts.credentialsGranted ?? []).map((name) => JSON.stringify(name)).join(', ')}]`;

  const frontmatterLines = [
    '---',
    `handoff_id: ${handoff.id}`,
    `outcome: ${verdict.outcome}`,
    `model: ${model ?? ''}`,
    `isolation_backend: ${isolationBackend ?? ''}`,
    `total_tokens: ${totalTokens === null ? 'null' : totalTokens}`,
    ...(costUsd.value !== null
      ? [`cost_usd: ${toPlainDecimalString(costUsd.value)}`]
      : [`cost_usd: null`, `cost_usd_reason: ${costUsd.reason}`]),
    `branch: ${branch}`,
    `changed_files: ${changedFilesYaml}`,
    `credentials_granted: ${credentialsGrantedYaml}`,
    `web_granted: ${opts.webGranted ?? false}`,
    `effort_requested: ${opts.effort ?? ''}`,
    ...(opts.startedAt ? [`started_at: ${opts.startedAt}`] : []),
    `completed_at: ${new Date().toISOString()}`,
  ];
  if (opts.agentFiles && opts.agentFiles.length > 0) {
    frontmatterLines.push(`agent_files: [${opts.agentFiles.map((f) => JSON.stringify(`${f.path}@${f.sha256}`)).join(', ')}]`);
  }
  if (opts.transcriptSha256) {
    frontmatterLines.push(`transcript_sha256: ${opts.transcriptSha256}`);
  }
  if (opts.compaction && opts.compaction.total > 0) {
    frontmatterLines.push(`compaction_total: ${opts.compaction.total}`);
    frontmatterLines.push(`compaction_succeeded: ${opts.compaction.succeeded}`);
    frontmatterLines.push(`compaction_failed: ${opts.compaction.failed}`);
  }
  if (verdict.reason) frontmatterLines.push(`reason: ${verdict.reason}`);
  // WK-0125/DEC-0037: observability for the code_review/redteam
  // structured-vs-prose-fallback fork (never set for implement/research).
  if (verdict.deliveryMethod) frontmatterLines.push(`delivery_method: ${verdict.deliveryMethod}`);
  // Resolved-value provenance (S3 ruling 8): stamped only when the caller has
  // them (e.g. never for the delivery-gate refusal callers, which pass no
  // model/backend at all) — RESOLVED runtime values only, never a template.
  if (opts.baseUrl) frontmatterLines.push(`base_url: ${opts.baseUrl}`);
  if (opts.backend) frontmatterLines.push(`backend: ${opts.backend}`);
  if (opts.piVersion) frontmatterLines.push(`pi_version: ${opts.piVersion}`);
  // WK-0187: surfaces the adapter's final-message/process stopReason (e.g.
  // `error`/`length`/`all_attempts_errored`) so an operator can distinguish
  // an infra-refusal from a truncation without opening worker-output.log.
  // Diagnostic only — never consulted by deriveVerdict above.
  if (opts.piResult?.stopReason) frontmatterLines.push(`worker_stop_reason: ${opts.piResult.stopReason}`);
  if (opts.backendFingerprint) frontmatterLines.push(`backend_fingerprint: ${formatBackendFingerprint(opts.backendFingerprint)}`);
  if (opts.wikiCommit) frontmatterLines.push(`wiki_commit: ${opts.wikiCommit}`);
  if (opts.inferenceProvider) frontmatterLines.push(`inference_provider: ${opts.inferenceProvider}`);
  if (opts.resumedFrom && opts.resumedFrom.length > 0) {
    frontmatterLines.push(`resumed_from: [${opts.resumedFrom.map((sha) => JSON.stringify(sha)).join(', ')}]`);
  }
  // WK-0166: stamp the recovery evidence merge-delivery needs so it can read
  // frontmatter instead of re-parsing the rendered `## Worker Report` markdown
  // (the regex it used to run stopped at the FIRST `\n## `, which is the
  // worker's own heading when its report starts with one — see WK-0166).
  const recoveryOutcome =
    opts.recoveryEvidence?.valid && opts.recoveryEvidence.result ? opts.recoveryEvidence.result.reported_outcome : '';
  const recoveryValid = opts.recoveryEvidence?.valid ?? false;
  // WK-0251: `worker_report_chars` keeps its existing meaning — "length of
  // what the `## Worker Report` section shows" — but what that section
  // shows now prefers a valid block's `report` field over the raw final
  // message (resolveWorkerReportText below), so the two must be computed
  // from the exact same resolved string or merge-delivery's "did a review/
  // run actually happen" fact (checkReviewEvidence) would drift from the
  // rendered evidence it's a proxy for.
  const workerReportText = resolveWorkerReportText(opts.lastAssistantText, opts.recoveryEvidence);
  const workerReportChars = (workerReportText?.trim() ?? '').length;
  frontmatterLines.push(`recovery_outcome: ${recoveryOutcome}`);
  frontmatterLines.push(`recovery_valid: ${recoveryValid}`);
  frontmatterLines.push(`worker_report_chars: ${workerReportChars}`);
  // The findings merge-delivery needs one judgment for, as one JSON line the frontmatter reader
  // carries. Written only for a valid block that has findings; every other doc is unchanged.
  const findings = opts.recoveryEvidence?.valid ? (opts.recoveryEvidence.result?.findings ?? []) : [];
  if (findings.length > 0) {
    frontmatterLines.push(
      `recovery_findings: ${JSON.stringify(findings.map(({ id, title, severity, blocking }) => ({ id, title, severity, blocking })))}`,
    );
  }
  frontmatterLines.push('---', '');
  const frontmatter = frontmatterLines.join('\n');

  const bodyLines = [
    `# Response: ${handoff.title}`,
    '',
    '## Outcome',
    describeOutcome(delivery),
    ...(opts.hostValidation
      ? [
          '',
          describeHostValidation(opts.hostValidation),
          ...(opts.hostValidation.status !== 'not_run' && opts.hostValidation.acceptanceEvidence
            ? [describeAcceptanceEvidence(opts.hostValidation.acceptanceEvidence)]
            : []),
        ]
      : []),
    '',
    '## Changed Files',
    formatChangedFilesSection(delivery),
    '',
    '## Usage',
    formatUsageSection(piResult, costUsd, estCostUsd),
    '',
    ...formatTokenDetailSection(piResult?.usage, opts.modelId, opts.billing, opts.rateKeyPrefix, opts.providerCostCoverage, opts.rateTableLoad, costUsd, opts.claudeReportedModels),
    '## Worker Report (evidence, not verdict)',
    '',
    formatWorkerReportSection(workerReportText),
    '',
  ];
  if (opts.compaction && opts.compaction.total > 0) {
    bodyLines.push(
      '## Compaction',
      `${opts.compaction.total} compaction events: ${opts.compaction.succeeded} succeeded, ${opts.compaction.failed} failed.`,
      '',
    );
  }
  if (opts.mountWrites && opts.mountWrites.length > 0) {
    bodyLines.push(...formatMountWritesSection(opts.mountWrites));
  }
  bodyLines.push(...formatDeniedDestinationsSection(opts.deniedDestinations));
  if (opts.recoveryEvidence) {
    bodyLines.push(...formatRecoveryBlockSection(opts.recoveryEvidence));
  }
  const body = bodyLines.join('\n');

  const rawResponseContent = `${frontmatter}\n${body}`;
  const responseContent = opts.secretValues === undefined ? rawResponseContent : scrubText(rawResponseContent, opts.secretValues);
  const responsePath = join(runDir, `${handoff.id}.response.md`);

  try {
    await writeFile(responsePath, responseContent, 'utf8');
  } catch (err) {
    return fail('FILE_WRITE_ERROR', `Failed to write response doc to ${responsePath}.`, err);
  }

  return ok({ responsePath, responseContent, outcome: verdict.outcome, ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}) });
}

/**
 * HO frontmatter provenance fields written back after a run (spec §5's
 * "written back by dispatch after the run" block, minus `status`, which the
 * orchestrator sets separately as part of the broader lifecycle). `run_id`
 * is the run dir's basename — v1's proven convention
 * (`paths.ts`: `.../runs/<handoffId>/RUN-<uuid>/`) that v2 keeps (spec §8
 * capture: "run dirs keep today's proven layout"). `credentials_granted`
 * (S3 T10) is the caller-supplied list of granted profile names — names
 * only, never values — defaulting to `[]` when the caller doesn't pass one
 * (e.g. no credentials were requested).
 */
export function buildProvenanceWriteBack(opts: CaptureOpts): ProvenanceWriteBack {
  const { runDir, handoff, delivery, model, family, isolationBackend } = opts;

  const fields: Record<string, string | boolean | string[]> = {
    run_id: basename(runDir),
    // WK-0136: reflect the actual resolved family when the caller has it
    // (pipeline.ts threads `model.family`); fall back to the model string
    // rather than the old hardcoded 'pi' when family is unavailable.
    agent: family ?? model ?? '',
    model: model ?? '',
    enforced: true,
    isolation_backend: isolationBackend ?? '',
    branch: deriveBranch(delivery),
    response: `${handoff.id}.response.md`,
    credentials_granted: opts.credentialsGranted ?? [],
  };

  // Resolved-value provenance (S3 ruling 8) — same RESOLVED-only invariant as
  // writeResponseDoc above; present only when the caller supplied them.
  if (opts.baseUrl) fields.base_url = opts.baseUrl;
  if (opts.backend) fields.backend = opts.backend;
  if (opts.piVersion) fields.pi_version = opts.piVersion;
  if (opts.backendFingerprint) fields.backend_fingerprint = formatBackendFingerprint(opts.backendFingerprint);
  if (opts.wikiCommit) fields.wiki_commit = opts.wikiCommit;
  if (opts.inferenceProvider) fields.inference_provider = opts.inferenceProvider;
  if (opts.compaction && opts.compaction.total > 0) {
    fields.compaction_total = String(opts.compaction.total);
    fields.compaction_succeeded = String(opts.compaction.succeeded);
    fields.compaction_failed = String(opts.compaction.failed);
  }

  return { fields };
}
