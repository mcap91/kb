#!/usr/bin/env node
// Regenerates contract/token-rates.json whole, from LiteLLM's raw
// model_prices_and_context_window.json (https://github.com/BerriAI/litellm) at a
// named upstream commit. Node standard library only (built-in fetch, crypto, fs); no
// new package. One row per upstream entry that carries at least one of the five rates
// below and a real (non-placeholder) litellm_provider; a rate the upstream entry lacks
// is omitted. Refuses, writing nothing, if the result would shrink the table or drop a
// key this repo's dispatch registries name and that --accept-lost does not name.

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const KB_ROOT = resolve(SCRIPT_DIR, '..');
const RAW_URL_BASE = 'https://raw.githubusercontent.com/BerriAI/litellm';
const RAW_FILE_NAME = 'model_prices_and_context_window.json';

const USAGE = `refresh-token-rates.mjs — regenerate contract/token-rates.json whole, from
LiteLLM's raw model_prices_and_context_window.json (https://github.com/BerriAI/litellm),
at a named upstream commit.

Usage:
  node scripts/refresh-token-rates.mjs --commit <sha> [--registry <dir>] [--accept-lost <key>]...
      Fetch https://raw.githubusercontent.com/BerriAI/litellm/<sha>/model_prices_and_context_window.json
      and regenerate contract/token-rates.json from it.

  node scripts/refresh-token-rates.mjs --commit <sha> --from <path> [--registry <dir>] [--accept-lost <key>]...
      Read the raw file's exact bytes from <path> instead of fetching.

  node scripts/refresh-token-rates.mjs --commit <sha> --check [--from <path>] [--registry <dir>]
      Report whether the read bytes' sha256 differs from the current table's
      _upstream_sha256, and which registry-named rows' rates would change. Writes nothing.

Options:
  --commit <sha>        Upstream commit (required in every mode).
  --from <path>         A local copy of the raw file's exact bytes, read instead of fetching.
  --registry <dir>      Dispatch registry folder holding models.json and backends.json
                         (default: wiki/.dispatch under the repo root).
  --accept-lost <key>   Accept the loss of this named, registry-named key (repeatable).
                         Every other lost registry-named key still refuses, and fewer rows
                         still refuses. A key named here that is not actually lost is an
                         error (no stale argument stays in a command).
  --check                Report-only mode (see above); writes nothing.
  -h, --help             Show this text.

Refuses, writing nothing and exiting nonzero, when the regenerated table would carry
fewer model rows than the current one, or would drop a key that is both in the current
table and named by the dispatch registries (each models.json entry's model_id, prefixed
by the rate_key_prefix of each backend in its available_on) and is not named by
--accept-lost, or when an --accept-lost key is not actually lost. An absent registry
folder is reported and is not a refusal. There is no override flag beyond --accept-lost's
named, listed losses.`;

// Upstream field -> this table's per-1M field (item 1 of slice s3's Build).
const RATE_FIELD_MAP = {
  input_per_1m: 'input_cost_per_token',
  output_per_1m: 'output_cost_per_token',
  cache_read_per_1m: 'cache_read_input_token_cost',
  cache_write_per_1m: 'cache_creation_input_token_cost',
  cache_write_1h_per_1m: 'cache_creation_input_token_cost_above_1hr',
};

// Rounds to 12 significant digits so a per-token-cost-times-1e6 conversion carries no
// float noise (1e-06 becomes `1`, not `0.9999999999999999`).
export function roundToSignificantDigits(value) {
  if (value === 0) return 0;
  return Number(value.toPrecision(12));
}

// A model row's `litellm_provider` names a real provider id (e.g. "anthropic",
// "openrouter") — always a single token, never containing whitespace. The upstream
// `sample_spec` template entry sets `litellm_provider` to a sentence of documentation
// ("one of https://docs.litellm.ai/docs/providers"), the only value in the file that
// does; alias entries (e.g. "claude-sonnet-latest") carry no `litellm_provider` at all.
// Both are excluded here, never by matching a key name.
export function isModelRow(value) {
  if (typeof value !== 'object' || value === null) return false;
  const provider = value.litellm_provider;
  return typeof provider === 'string' && provider.length > 0 && !/\s/.test(provider);
}

// Converts one upstream entry to its per-1M row, or `null` when the entry is not a
// model row or carries none of the five rates.
export function convertEntry(value) {
  if (!isModelRow(value)) return null;
  const row = {};
  let any = false;
  for (const [outKey, sourceKey] of Object.entries(RATE_FIELD_MAP)) {
    const raw = value[sourceKey];
    if (typeof raw === 'number') {
      row[outKey] = roundToSignificantDigits(raw * 1_000_000);
      any = true;
    }
  }
  return any ? row : null;
}

// Builds the whole regenerated table object (stamp keys first, then model rows in
// sorted key order) from the raw upstream JSON text.
export function buildRateTable(rawText, { commit, sha256, captured }) {
  const parsed = JSON.parse(rawText);
  const rows = {};
  for (const [key, value] of Object.entries(parsed)) {
    const row = convertEntry(value);
    if (row) rows[key] = row;
  }
  const sortedKeys = Object.keys(rows).sort();
  const table = {
    _source: 'LiteLLM model_prices_and_context_window.json (MIT)',
    _upstream_commit: commit,
    _upstream_sha256: sha256,
    _captured: captured,
    _model_count: sortedKeys.length,
    _notes:
      'Per-1M-token rates. Fields the upstream row lacks are omitted. Keyed by LiteLLM canonical model id. Regenerated whole by scripts/refresh-token-rates.mjs.',
  };
  for (const key of sortedKeys) table[key] = rows[key];
  return table;
}

// The current table's model-row count: every key not starting with `_`, minus
// `sample_spec` (which the ORIGINAL, hand-converted table carries as a row today).
export function currentModelRowCount(table) {
  return Object.keys(table).filter((key) => !key.startsWith('_') && key !== 'sample_spec').length;
}

function newModelRowCount(table) {
  return Object.keys(table).filter((key) => !key.startsWith('_')).length;
}

// Every rate-table lookup key this repo's dispatch registries name: each
// `models.json` entry's `model_id`, prefixed by the `rate_key_prefix` of each backend
// in its `available_on`. Returns `null` when the registry folder (or either file in
// it) can't be read — "absent registry", never a refusal on its own.
export function collectRegistryKeys(registryDir) {
  const modelsPath = join(registryDir, 'models.json');
  const backendsPath = join(registryDir, 'backends.json');
  if (!existsSync(modelsPath) || !existsSync(backendsPath)) return null;
  let models;
  let backends;
  try {
    models = JSON.parse(readFileSync(modelsPath, 'utf8'));
    backends = JSON.parse(readFileSync(backendsPath, 'utf8'));
  } catch {
    return null;
  }
  const keys = new Set();
  for (const model of Object.values(models)) {
    for (const backendName of model.available_on ?? []) {
      const backend = backends[backendName];
      const prefix = backend?.rate_key_prefix ?? '';
      keys.add(prefix + model.model_id);
    }
  }
  return keys;
}

// The refusal check (item 1's Build bullet 3, amended by the --accept-lost fix-up):
// fewer model rows than today; the loss of a key that is both in the current table and
// named by the registries, unless it is named by `acceptLost`; or an `acceptLost` key
// that is not actually lost (a stale argument).
export function checkRefusal({ currentTable, newTable, registryKeys, acceptLost = [] }) {
  const currentCount = currentModelRowCount(currentTable);
  const newCount = newModelRowCount(newTable);
  const fewerRows = newCount < currentCount;
  const allLostKeys = [];
  if (registryKeys) {
    for (const key of registryKeys) {
      if (key in currentTable && !(key in newTable)) allLostKeys.push(key);
    }
  }
  const acceptSet = new Set(acceptLost);
  const acceptedKeys = allLostKeys.filter((key) => acceptSet.has(key)).sort();
  const droppedKeys = allLostKeys.filter((key) => !acceptSet.has(key)).sort();
  const staleAcceptLost = acceptLost.filter((key) => !allLostKeys.includes(key)).sort();
  return {
    refuse: fewerRows || droppedKeys.length > 0 || staleAcceptLost.length > 0,
    currentCount,
    newCount,
    fewerRows,
    droppedKeys,
    acceptedKeys,
    staleAcceptLost,
  };
}

function readCurrentTable(tokenRatesPath) {
  if (!existsSync(tokenRatesPath)) return null;
  return JSON.parse(readFileSync(tokenRatesPath, 'utf8'));
}

function writeAtomic(targetPath, content) {
  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.${basename(targetPath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    writeFileSync(tmpPath, content);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    // A write_scope bind grants this exact file, never the directory around
    // it (AGENTS.md) — the temp-file-plus-rename dance needs to create and
    // unlink a directory entry, which such a mount refuses even though the
    // file's own bytes are writable. Fall back to writing the file in
    // place; the normal (unsandboxed) path above stays atomic.
    if (err.code === 'EROFS' || err.code === 'EACCES') {
      writeFileSync(targetPath, content);
      return;
    }
    throw err;
  }
}

function formatRefusal({ currentCount, newCount, fewerRows, droppedKeys, staleAcceptLost }) {
  const lines = ['refresh-token-rates.mjs: refusing — writing nothing.'];
  lines.push(`current model rows: ${currentCount}; new model rows: ${newCount}.`);
  if (fewerRows) {
    lines.push(`the new table has fewer model rows than the current one (${newCount} < ${currentCount}).`);
  }
  if (droppedKeys.length > 0) {
    lines.push(
      `registry-named key(s) present in the current table and missing from the new table: ${droppedKeys.join(', ')}`,
    );
  }
  if (staleAcceptLost.length > 0) {
    lines.push(`--accept-lost name(s) a key that is not lost: ${staleAcceptLost.join(', ')}`);
  }
  return lines.join('\n');
}

function formatSuccess({ currentCount, newCount }) {
  return `refresh-token-rates.mjs: wrote contract/token-rates.json (${currentCount} -> ${newCount} model rows).`;
}

// Registry-named rows whose rate object would change (added, removed or different) --
// --check's report; never consulted by the refusal check above.
function diffRegistryRates(currentTable, newTable, registryKeys) {
  const lines = [];
  for (const key of [...registryKeys].sort()) {
    const before = currentTable[key];
    const after = newTable[key];
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      lines.push(
        `  ${key}: ${before ? JSON.stringify(before) : '(absent)'} -> ${after ? JSON.stringify(after) : '(absent)'}`,
      );
    }
  }
  return lines;
}

function parseArgs(argv) {
  const args = { commit: undefined, from: undefined, registry: undefined, check: false, help: false, acceptLost: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--commit') args.commit = argv[++i];
    else if (arg === '--from') args.from = argv[++i];
    else if (arg === '--registry') args.registry = argv[++i];
    else if (arg === '--accept-lost') args.acceptLost.push(argv[++i]);
    else if (arg === '--check') args.check = true;
    else if (arg === '-h' || arg === '--help') args.help = true;
    else throw new Error(`unrecognized argument: ${arg}`);
  }
  return args;
}

async function readRawBytes({ commit, from }) {
  if (from) return readFileSync(from);
  const url = `${RAW_URL_BASE}/${commit}/${RAW_FILE_NAME}`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`fetch failed: ${response.status} ${response.statusText} (${url})`);
  }
  return Buffer.from(await response.arrayBuffer());
}

// Runs one invocation; returns the process exit code. `kbRoot` is a test seam (default:
// this script's own checkout) so a test can point the whole run at a temp directory.
export async function run(argv, { kbRoot = KB_ROOT, stdout = process.stdout, stderr = process.stderr } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    stderr.write(`${USAGE}\n\nrefresh-token-rates.mjs: ${err.message}\n`);
    return 1;
  }
  if (args.help) {
    stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (!args.commit) {
    stderr.write(`${USAGE}\n\nrefresh-token-rates.mjs: --commit <sha> is required.\n`);
    return 1;
  }

  const tokenRatesPath = join(kbRoot, 'contract', 'token-rates.json');
  const registryDir = args.registry ?? join(kbRoot, 'wiki', '.dispatch');

  const rawBuffer = await readRawBytes({ commit: args.commit, from: args.from });
  const sha256 = createHash('sha256').update(rawBuffer).digest('hex');
  const rawText = rawBuffer.toString('utf8');
  const captured = new Date().toISOString().slice(0, 10);

  const registryKeys = collectRegistryKeys(registryDir);
  if (registryKeys === null) {
    stdout.write(
      `refresh-token-rates.mjs: no registry at ${registryDir} (models.json/backends.json not found) — the registry-named-key check is skipped, not refused.\n`,
    );
  }

  const newTable = buildRateTable(rawText, { commit: args.commit, sha256, captured });
  const currentTable = readCurrentTable(tokenRatesPath) ?? {};

  if (args.check) {
    stdout.write(`upstream sha256: ${sha256}\n`);
    const currentSha = typeof currentTable._upstream_sha256 === 'string' ? currentTable._upstream_sha256 : null;
    if (currentSha === null) {
      stdout.write('the current table carries no _upstream_sha256 to compare against.\n');
    } else if (currentSha === sha256) {
      stdout.write("matches the current table's _upstream_sha256 — no upstream change.\n");
    } else {
      stdout.write(`differs from the current table's _upstream_sha256 (${currentSha}).\n`);
    }
    if (registryKeys) {
      const changes = diffRegistryRates(currentTable, newTable, registryKeys);
      if (changes.length === 0) {
        stdout.write('no registry-named row would change.\n');
      } else {
        stdout.write('registry-named row(s) that would change:\n');
        for (const line of changes) stdout.write(`${line}\n`);
      }
    }
    return 0;
  }

  const refusal = checkRefusal({ currentTable, newTable, registryKeys, acceptLost: args.acceptLost });
  if (refusal.refuse) {
    stderr.write(`${formatRefusal(refusal)}\n`);
    return 1;
  }

  if (refusal.acceptedKeys.length > 0) {
    for (const key of refusal.acceptedKeys) {
      stdout.write(`refresh-token-rates.mjs: accepted lost key (--accept-lost): ${key}\n`);
    }
    newTable._notes = `${newTable._notes} Accepted lost registry-named key(s) (--accept-lost): ${refusal.acceptedKeys.join(', ')}.`;
  }

  writeAtomic(tokenRatesPath, `${JSON.stringify(newTable, null, 2)}\n`);
  stdout.write(`${formatSuccess(refusal)}\n`);
  return 0;
}

const isMain = process.argv[1] && import.meta.url === `file://${resolve(process.argv[1])}`;
if (isMain) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`refresh-token-rates.mjs: ${err.message}\n`);
      process.exit(1);
    });
}
