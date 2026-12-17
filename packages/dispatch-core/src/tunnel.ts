/**
 * Network egress tunnel — code generation only (T26 S5; spec §11 D21;
 * execution/s5-rulings.md ruling 1, operator-ratified).
 *
 * A jailed worker runs `--unshare-net` (S5 full jail recipe, T15 — not this
 * file): the jail has no network stack at all. Two Node.js processes bridge a
 * single path back out, both generated here as plain strings:
 *
 *   - The FORWARDER runs OUTSIDE bwrap, in WSL2 — it is the process that
 *     actually owns a network interface. It listens on a unix domain socket
 *     staged under the run dir (ext4) and relays HTTP traffic onward: on
 *     `web:false` ONLY to the run's granted endpoint SET (DEC-0011/WK-0104:
 *     Pi = its one model endpoint; codex/claude = their vendor domain set;
 *     plus any granted credential profile's endpoint set — every other
 *     destination is refused and logged); on `web:true` to anywhere
 *     (ruling 4 — the flag itself is the grant). TLS to an `https://` target
 *     originates AT the forwarder; the hop across the socket is always plain
 *     HTTP — kernel-local memory, never a wire.
 *   - The RELAY runs INSIDE bwrap, inside the `--unshare-net` namespace. It is
 *     a dumb TCP<->unix-socket byte shovel on a fixed loopback port (no
 *     HTTP awareness at all), so Pi's plain HTTP client has something to dial
 *     even though the jail itself cannot open a real network socket.
 *
 * Both scripts are self-contained (Node.js built-ins only — `node:http`,
 * `node:https`, `node:net`, `node:fs`, `node:url` — no npm packages) and
 * argv-driven: the values baked in at generation time are the defaults only
 * (e.g. the relay's fallback port); the actual socket path / target URL /
 * web flag / log path are passed as CLI arguments by the bash lines below, so
 * the SAME generated script text works for both `web:true` and `web:false`
 * runs — only the argv differs (this is why `buildTunnelBashLines`'s own test
 * coverage checks that the proxy env vars are identical across the flag:
 * routing never changes, only the policy the forwarder enforces at runtime).
 *
 * Routing (pipeline.ts's job, not this module's — W2): dispatch rewrites the
 * per-worker `models.json` `baseUrl` to `http://127.0.0.1:<relayPort>` at
 * generation time (Node's fetch/undici ignores `HTTP_PROXY` by default, so
 * this rewrite is the routing mechanism that actually works for Pi). The
 * `HTTP_PROXY`/`HTTPS_PROXY`/lowercase variants exported below point at the
 * same address for bash tools (curl/wget honor them).
 *
 * This module never starts a process, opens a socket, or touches the
 * filesystem itself — it only assembles strings. Nothing here can fail, so
 * nothing here returns a `DispatchResult`.
 */

export interface TunnelConfig {
  /** Unix socket path on ext4 (under run dir) */
  socketPath: string;
  /** The real inference endpoint URL — used for origin-form routing (Pi sends requests directly to this address via the relay). SaaS families use proxy protocol instead. */
  targetUrl: string;
  /** Allowed destinations, each a host-and-port pair (`<host>:<port>`, exact or
   *  `*.suffix:<port>`). Pi = [the host and port of targetUrl]. Codex/Claude = the
   *  vendor domain set, each on port 443. Credential profile endpoints are appended
   *  by the pipeline, with `:443` added to an entry that names no port of its own.
   *  web:true short-circuits past this list. */
  allowedHosts: string[];
  /** web:true = open egress; web:false = allowlist-restricted (DEC-0011/WK-0104) */
  webEnabled: boolean;
  /** In-jail relay port (default 18787) */
  relayPort?: number;
  /** Path for destination log */
  logPath?: string;
}

export interface TunnelScripts {
  /** Self-contained Node.js forwarder script content */
  forwarderScript: string;
  /** Self-contained Node.js relay script content */
  relayScript: string;
}

export interface TunnelBashLines {
  /** Lines to add BEFORE bwrap in the execution script (start forwarder, export proxy env) */
  preJailLines: string[];
  /** Lines to run INSIDE bwrap before the worker (bring up lo, start relay, wait) */
  inJailPrefix: string[];
  /** Lines to run INSIDE bwrap after the worker (kill relay) */
  inJailSuffix: string[];
  /** Lines to add AFTER bwrap in the execution script (kill forwarder) */
  postJailLines: string[];
}

/** Default in-jail relay port — fixed, since it lives inside its own `--unshare-net` namespace and can never collide with anything else. */
export const TUNNEL_RELAY_PORT = 18787;

/** Socket filename convention, staged under the run dir on ext4. */
export const TUNNEL_SOCKET_NAME = 'tunnel.sock';

/**
 * Env var the host-side forwarder reads its forced pi backend key from. Set
 * only in the forwarder's own spawn environment (never `argv`, never the
 * generated script text, never a log line) so the key never enters the jail
 * for a pi run — the forwarder, outside bwrap, is the one process that can
 * carry it to the real endpoint.
 */
export const FORWARDER_API_KEY_ENV = 'KB_FORWARDER_API_KEY';

/**
 * Build the forwarder child's spawn environment from the parent's. A copy is
 * always returned; the parent object is never mutated. When `apiKey` is a
 * non-empty string the forwarder's key var is set to it; when `apiKey` is
 * empty or undefined the name is deleted from the copy, so an ambient
 * `KB_FORWARDER_API_KEY` in the parent environment can never leak into a
 * non-pi run's forwarder (fail-closed on every other family).
 */
export function buildForwarderEnv(
  parentEnv: NodeJS.ProcessEnv,
  apiKey: string | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...parentEnv };
  if (typeof apiKey === 'string' && apiKey.length > 0) {
    env[FORWARDER_API_KEY_ENV] = apiKey;
  } else {
    delete env[FORWARDER_API_KEY_ENV];
  }
  return env;
}

/**
 * Forwarder/relay script filename convention, staged under the run dir
 * alongside `TUNNEL_SOCKET_NAME`. `.cjs`, never `.js` — Node resolves a
 * `.js` file's module type from the nearest `package.json`, which for the
 * written-script case is the TARGET repo's own root; a target declaring
 * `"type": "module"` would then make Node parse these self-contained
 * CommonJS scripts (`require(...)`) as ES modules and crash at startup
 * before the forwarder ever creates its socket. `.cjs` pins CommonJS
 * regardless of that field, so the target repo's own module type can never
 * affect how these load.
 */
export const TUNNEL_FORWARDER_SCRIPT_NAME = 'forwarder.cjs';
export const TUNNEL_RELAY_SCRIPT_NAME = 'relay.cjs';

/** Single-quote a value for safe embedding in generated bash (mirrors pipeline.ts's / credentials.ts's private helper). */
function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Generate the two self-contained Node.js scripts (host-side forwarder,
 * in-jail relay). Both are plain CommonJS text (`require(...)`, no imports
 * from this package, no npm packages) so they run standalone via a bare
 * `node <file> <args>` — no TS toolchain, no `node_modules` needed wherever
 * they land. The caller (pipeline.ts) writes them with a `.cjs` extension
 * specifically so Node's module-type resolution always treats them as
 * CommonJS regardless of the nearest `package.json`'s own `"type"` field —
 * a `.js` extension would let a `"type": "module"` target repo override
 * that and fail at startup instead. Pure and synchronous: this only builds
 * strings.
 *
 * The scripts themselves parse their configuration from `process.argv` at
 * spawn time (see `buildTunnelBashLines`) rather than baking `config` into
 * the generated text — `config.relayPort` is used only as the relay's
 * fallback default (belt-and-suspenders; the bash lines always pass it
 * explicitly too).
 */
export function buildTunnelScripts(config: TunnelConfig): TunnelScripts {
  const defaultRelayPort = config.relayPort ?? TUNNEL_RELAY_PORT;

  const forwarderScript = `'use strict';

// Dispatch network-egress tunnel — HOST-SIDE FORWARDER. Runs OUTSIDE bwrap,
// in WSL2 (PLN-0004 S5 T26; spec S11 D21; execution/s5-rulings.md ruling 1).
//
// Bridges a unix domain socket to the run's granted inference endpoint (or,
// on web:true, to any destination). The in-jail relay bridges
// 127.0.0.1:<port> inside its own network namespace to this same socket via
// a bind mount, so this forwarder is the only process in the whole run that
// ever touches a real network interface for egress.
//
// Self-contained: Node.js built-ins only, no npm packages.
// Usage: node forwarder.cjs <socketPath> <targetUrl> <webEnabled:true|false> <logPath> <allowedHostsJson> [providerUsagePath]

const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const fs = require('node:fs');
const { URL } = require('node:url');

const SOCKET_PATH = process.argv[2];
const TARGET_URL = process.argv[3];
const WEB_ENABLED_ARG = process.argv[4];
const LOG_PATH = process.argv[5];
const ALLOWED_HOSTS_JSON = process.argv[6];
const PROVIDER_USAGE_PATH = process.argv[7];

// Pi backend key handed to this process by the pipeline's spawn env
// Read ONCE here so the request path never touches process.env again.
// Never logged, never written to any file, never put on argv -- it is only
// spliced into the authorization header of the one request shape that needs
// it (origin-form POST <TARGET path>/chat/completions, below).
const FORWARDER_API_KEY = process.env.${FORWARDER_API_KEY_ENV} || '';

if (!SOCKET_PATH || !TARGET_URL || !WEB_ENABLED_ARG || !LOG_PATH) {
  console.error('usage: node forwarder.cjs <socketPath> <targetUrl> <webEnabled:true|false> <logPath> <allowedHostsJson> [providerUsagePath]');
  process.exit(1);
}

// Provider-usage tap (WK-0266 rulings 1-3, 6, 8): one JSON line per relayed
// HTTP response (never a CONNECT-tunnelled one -- that traffic is opaque TLS,
// out of scope per WK-0266) appended to PROVIDER_USAGE_PATH. The tap never
// touches the RELAYED bytes themselves -- upstreamRes.pipe(res) below is
// unmodified, never setEncoding()'d. The tap adds its OWN 'data' listener and
// keeps its OWN decode state (a persistent TextDecoder across chunks, so a
// multibyte character split across chunk boundaries decodes correctly), so a
// parse failure or an over-long line here can never change what the client
// actually receives.
const MAX_PENDING_LINE_BYTES = 1024 * 1024; // 1 MiB cap (ruling 2)
const openUsageRecords = new Set();

function newUsageRecord(statusCode, contentType, headerProvider) {
  return {
    status: statusCode,
    content_type: contentType || '',
    generation_id: null,
    providers: [],
    header_provider: headerProvider || null,
    cost: null,
    cost_details: null,
    ended: false,
    dropped_lines: 0,
    parse_errors: 0,
    recorded: false,
    pending: '',
    decoder: new TextDecoder('utf-8'),
  };
}

// Writes the record exactly once (ruling 3: "every response that started
// gets exactly one record") -- a late duplicate call (e.g. 'close' firing
// after 'end' already recorded it) is a no-op. ended:false always forces
// cost:null, even if a usage line had already been parsed, because the
// spec's own early-close case is defined that way (ruling 3).
function writeUsageRecord(record, ended) {
  if (record.recorded) return;
  record.recorded = true;
  record.ended = ended;
  if (!ended) record.cost = null;
  openUsageRecords.delete(record);
  if (!PROVIDER_USAGE_PATH) return;
  const line = JSON.stringify({
    status: record.status,
    content_type: record.content_type,
    generation_id: record.generation_id,
    providers: record.providers,
    header_provider: record.header_provider,
    cost: record.cost,
    cost_details: record.cost_details,
    ended: record.ended,
    dropped_lines: record.dropped_lines,
    parse_errors: record.parse_errors,
  }) + '\\n';
  try {
    fs.appendFileSync(PROVIDER_USAGE_PATH, line);
  } catch (err) {
    // Best-effort, like every other write in this forwarder -- a failure
    // here must never crash the process or block the relayed response. The
    // pipeline's own n/k coverage math treats a response with no line in the
    // file as uncovered, never as silently fully covered (rule 24).
  }
}

// SSE line parser (ruling 2): skips ':'-prefixed comment lines (OpenRouter's
// "OPENROUTER PROCESSING" keepalives) and 'data: [DONE]'; a JSON parse
// failure on a data line increments parse_errors and is never thrown.
function processUsageLine(record, rawLine) {
  const line = rawLine.length > 0 && rawLine.charAt(rawLine.length - 1) === '\\r' ? rawLine.slice(0, -1) : rawLine;
  if (line.length === 0) return;
  if (line.charAt(0) === ':') return;
  if (line.slice(0, 5) !== 'data:') return;
  const payload = line.slice(5).trim();
  if (payload === '[DONE]') return;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch (err) {
    record.parse_errors += 1;
    return;
  }
  if (parsed && typeof parsed.id === 'string') {
    record.generation_id = parsed.id;
  }
  if (parsed && typeof parsed.provider === 'string' && record.providers.indexOf(parsed.provider) === -1) {
    record.providers.push(parsed.provider);
  }
  if (parsed && parsed.usage && typeof parsed.usage.cost === 'number') {
    record.cost = parsed.usage.cost;
    record.cost_details = parsed.usage.cost_details !== undefined ? parsed.usage.cost_details : null;
  }
}

// Feeds one raw Buffer chunk into the tap's own decode/line-buffer state.
// record.pending holds only the partial TRAILING line (ruling 2) -- every
// complete line is parsed and discarded immediately. If the still-incomplete
// tail ever exceeds the 1 MiB cap, it is dropped and counted rather than
// grown without bound.
function feedUsageTap(record, chunk) {
  record.pending += record.decoder.decode(chunk, { stream: true });
  let newlineIndex;
  while ((newlineIndex = record.pending.indexOf('\\n')) !== -1) {
    const rawLine = record.pending.slice(0, newlineIndex);
    record.pending = record.pending.slice(newlineIndex + 1);
    processUsageLine(record, rawLine);
  }
  if (record.pending.length > MAX_PENDING_LINE_BYTES) {
    record.dropped_lines += 1;
    record.pending = '';
  }
}

// On SIGTERM (pipeline.ts kills this process once the worker exits): flush a
// record for every response still open BEFORE exiting (ruling 3) -- the
// pipeline waits, with a bounded timeout, for this exit before it reads the
// file.
process.on('SIGTERM', () => {
  for (const record of Array.from(openUsageRecords)) {
    writeUsageRecord(record, false);
  }
  process.exit(0);
});

const WEB_ENABLED = WEB_ENABLED_ARG === 'true';
const TARGET = new URL(TARGET_URL);
const TARGET_IS_TLS = TARGET.protocol === 'https:';
const TARGET_PORT = Number(TARGET.port) || (TARGET_IS_TLS ? 443 : 80);

// Allowed destinations: each entry is a host-and-port pair, '<host>:<port>'
// (exact or '*.suffix:<port>'), JSON-encoded by pipeline.ts (buildAllowedHosts)
// and passed as argv[6]. Falls back to an empty allowlist on missing/malformed
// JSON, and a non-string entry is dropped right here — a closed default,
// never an open one.
const ALLOWED_HOSTS = (() => {
  let parsed;
  try { parsed = JSON.parse(ALLOWED_HOSTS_JSON || '[]'); }
  catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry) => typeof entry === 'string');
})();

// Host-part forms: a plain host name/IPv4 literal (dot-joined
// labels of [A-Za-z0-9_-], no trailing dot, at most 253 chars) or a
// bracketed IPv6 literal ('[' + [0-9a-f:.] + ']'). A request host outside
// this form never matches anything, wildcard entry or not.
function isValidHostForm(host) {
  if (/^\\[[0-9a-f:.]+\\]$/.test(host)) return true;
  if (host.length === 0 || host.length > 253) return false;
  return /^[a-z0-9_-]+(\\.[a-z0-9_-]+)*$/.test(host);
}

// Splits one ALLOWED_HOSTS entry into { host, port }, or returns null when
// the entry names no port at all — such an entry never matches anything
// (closed). An entry "names a port" only when it ends in ':<digits>' AND the
// part before that colon is a bracketed IPv6 literal or holds no colon of
// its own (the same split rule repo-config.ts's isValidEndpointEntry and
// pipeline.ts's buildAllowedHosts use).
function parseAllowlistEntry(entry) {
  const match = /^(.*):([0-9]+)$/.exec(entry);
  if (!match) return null;
  const host = match[1];
  const isBracketedV6 = /^\\[[0-9a-f:.]+\\]$/.test(host.toLowerCase());
  if (!isBracketedV6 && host.indexOf(':') !== -1) return null;
  if (!/^[0-9]{1,5}$/.test(match[2])) return null;
  const port = Number(match[2]);
  if (port < 1 || port > 65535) return null;
  return { host, port };
}

// Matches a request's (hostname, port) against ALLOWED_HOSTS: both the host
// and the port must match the same entry. Host comparison is
// case-insensitive (both sides lowercased); a '*.suffix' entry matches the
// bare suffix and every name under it, on its own port only.
function matchesAllowlist(hostname, port) {
  const reqHost = String(hostname).toLowerCase();
  if (!isValidHostForm(reqHost)) return false;
  for (const rawEntry of ALLOWED_HOSTS) {
    const parsed = parseAllowlistEntry(rawEntry);
    if (!parsed) continue;
    if (parsed.port !== port) continue;
    const entryHost = parsed.host.toLowerCase();
    if (entryHost.startsWith('*.')) {
      const suffix = entryHost.slice(1);
      if (reqHost === entryHost.slice(2) || reqHost.endsWith(suffix)) return true;
    } else if (reqHost === entryHost) {
      return true;
    }
  }
  return false;
}

// Every attempted destination is logged, allowed or not — redteam forensics
// (execution/s5-rulings.md ruling 1): timestamp, method, destination, verdict.
function logDestination(method, destination, allowed) {
  const line = new Date().toISOString() + ' ' + method + ' ' + destination + ' ' + (allowed ? 'allowed' : 'denied') + '\\n';
  try {
    fs.appendFileSync(LOG_PATH, line);
  } catch (err) {
    // Best-effort logging only — never block a request on a logging failure.
  }
}

// Strips the brackets off a bracketed IPv6 literal for dialling — matching/
// display keep the brackets, net.connect()/http(s).request() need the bare
// address.
function dialHost(host) {
  if (host.length > 1 && host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') {
    return host.slice(1, -1);
  }
  return host;
}

// web:false — the granted endpoint set only: Pi's one model endpoint, or
// the SaaS family's vendor domain set, plus any granted credential profile's
// endpoint set — all folded into ALLOWED_HOSTS by pipeline.ts before spawn,
// every entry a host-and-port pair. Origin-form requests (no destination
// named at all — Pi's baseUrl points straight at this forwarder) still
// resolve to TARGET below, which the pipeline always includes in
// ALLOWED_HOSTS for the "pi" family, so this check alone is sufficient —
// no separate TARGET special-case is needed here.
// web:true — open egress: the flag itself is the grant.
function destinationAllowed(hostname, port) {
  if (WEB_ENABLED) return true;
  return matchesAllowlist(hostname, port);
}

// Builds the standard denial body: shared by a denied plain
// request and a denied CONNECT, including the malformed-authority case,
// which substitutes the raw authority text in place of '<host>:<port>'.
function deniedBody(destination) {
  return 'tunnel: destination ' + destination + " denied: not in this run's granted endpoints (web: false)";
}

// Parses a CONNECT authority (web:false path) by the entry-form rule:
// 'host:port', '[v6]:port', or a host alone ('[::1]', 'example.com') meaning
// port 443. Returns null when a port part is present but is not an integer
// 1-65535 (e.g. 'example.com:abc', 'example.com:0') -- such an authority is
// denied, never read as 443.
function parseAuthority(raw) {
  if (/^\\[[0-9a-f:.]+\\]$/.test(raw.toLowerCase())) {
    return { host: raw, port: 443 };
  }
  const lastColon = raw.lastIndexOf(':');
  if (lastColon === -1) {
    return { host: raw, port: 443 };
  }
  const before = raw.slice(0, lastColon);
  const after = raw.slice(lastColon + 1);
  const beforeIsBracketedV6 = /^\\[[0-9a-f:.]+\\]$/.test(before.toLowerCase());
  if (beforeIsBracketedV6 || before.indexOf(':') === -1) {
    if (!/^[0-9]{1,5}$/.test(after)) return null;
    const port = Number(after);
    if (port < 1 || port > 65535) return null;
    return { host: before, port };
  }
  return { host: raw, port: 443 };
}

// Builds a raw 'HTTP/1.1 403 Forbidden' response for a denied
// CONNECT -- a correct Content-Length, then the same denial body a plain
// request gets, then the caller closes the socket.
function buildConnectDenial(body) {
  return (
    'HTTP/1.1 403 Forbidden\\r\\n' +
    'Content-Type: text/plain\\r\\n' +
    'Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' +
    body
  );
}

// Plain HTTP: handles an absolute-URI request line (a bash tool under
// HTTP_PROXY naming a real destination) and a plain origin-form request (no
// third-party destination named at all — Pi's baseUrl points straight at
// this forwarder, so an origin-form request always means the one granted
// inference endpoint).
const server = http.createServer((req, res) => {
  const url = req.url || '';
  const isAbsolute = url.startsWith('http://') || url.startsWith('https://');
  let destHostname;
  let destPort;
  let destPath;
  let destIsTls;

  if (isAbsolute) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (err) {
      // Today this throws uncaught and kills the forwarder process -- a
      // malformed absolute-URI request line must instead get a clean 400
      // and leave the forwarder running for the next request.
      logDestination(req.method || 'GET', url, false);
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('tunnel: destination not a valid URL');
      return;
    }
    destHostname = parsed.hostname;
    destIsTls = parsed.protocol === 'https:';
    destPort = Number(parsed.port) || (destIsTls ? 443 : 80);
    destPath = parsed.pathname + parsed.search;
  } else {
    destHostname = TARGET.hostname;
    destIsTls = TARGET_IS_TLS;
    destPort = TARGET_PORT;
    destPath = url || '/';
  }

  const allowed = destinationAllowed(destHostname, destPort);
  const destDisplay = destHostname + ':' + destPort;
  logDestination(req.method || 'GET', destDisplay, allowed);

  if (!allowed) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end(deniedBody(destDisplay));
    return;
  }

  // TLS originates HERE when the real endpoint is HTTPS — the in-jail hop is
  // always plain HTTP over the unix socket, never a wire.
  const transport = destIsTls ? https : http;
  const outHeaders = Object.assign({}, req.headers);
  delete outHeaders['proxy-connection'];
  outHeaders.host = destPort === (destIsTls ? 443 : 80) ? destHostname : destHostname + ':' + destPort;

  // Pi's backend key: pi's own models.json holds the literal
  // placeholder, so THIS process substitutes the real key -- but only for the
  // one request shape pi sends to its configured chat route. An absolute-URI
  // request names its own destination (a proxy client), a GET is a different
  // call, and any other path is not the completion route, so all of those
  // keep the client's headers unchanged. Header keys are lowercase in Node's
  // req.headers, so assigning authorization replaces any incoming value.
  if (FORWARDER_API_KEY && !isAbsolute && req.method === 'POST') {
    const requestPath = url.split('?')[0];
    const targetBasePath = TARGET.pathname.replace(/\\/$/, '');
    if (requestPath === targetBasePath + '/chat/completions') {
      outHeaders.authorization = 'Bearer ' + FORWARDER_API_KEY;
    }
  }

  const upstreamReq = transport.request(
    {
      hostname: dialHost(destHostname),
      port: destPort,
      method: req.method,
      path: destPath,
      headers: outHeaders,
    },
    (upstreamRes) => {
      if (PROVIDER_USAGE_PATH) {
        const headerProviderRaw = upstreamRes.headers['x-inference-provider'];
        const headerProvider = typeof headerProviderRaw === 'string'
          ? headerProviderRaw
          : (Array.isArray(headerProviderRaw) ? headerProviderRaw[0] : undefined);
        const contentTypeRaw = upstreamRes.headers['content-type'];
        const contentType = typeof contentTypeRaw === 'string'
          ? contentTypeRaw
          : (Array.isArray(contentTypeRaw) ? contentTypeRaw[0] : '');
        const usageRecord = newUsageRecord(upstreamRes.statusCode || 0, contentType, headerProvider);
        openUsageRecords.add(usageRecord);
        // The tap's OWN listener, added NEXT TO the relay pipe below (ruling
        // 2) -- never setEncoding() on upstreamRes itself, which would change
        // what EVERY listener (including the relay pipe) receives. The tap
        // keeps its own TextDecoder instead, fed the identical raw chunks.
        upstreamRes.on('data', (chunk) => feedUsageTap(usageRecord, chunk));
        upstreamRes.on('end', () => writeUsageRecord(usageRecord, true));
        upstreamRes.on('aborted', () => writeUsageRecord(usageRecord, false));
        upstreamRes.on('error', () => writeUsageRecord(usageRecord, false));
        // Client (worker) disconnect: 'close' on the CLIENT-facing response
        // fires before upstream's own 'end' in that case, so this path wins
        // the race and records ended:false (ruling 3). A normal completion
        // already recorded ended:true via 'end' above by the time 'close'
        // eventually fires here too -- writeUsageRecord's one-shot guard
        // makes that second call a no-op.
        res.on('close', () => writeUsageRecord(usageRecord, false));
      }
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );

  upstreamReq.on('error', (err) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain' });
    }
    res.end('tunnel: upstream request failed: ' + err.message);
  });

  // Pipe the request body upstream too — never buffer it either.
  req.pipe(upstreamReq);
});

// CONNECT tunneling — bash tools under HTTPS_PROXY (web:true) or an HTTPS
// call straight at the granted endpoint's own host:port.
server.on('connect', (req, clientSocket, head) => {
  const target = req.url || '';

  if (WEB_ENABLED) {
    // web:true — the flag itself is the grant; unchanged parsing of
    // the authority (a later change widens this further).
    const sepIndex = target.lastIndexOf(':');
    const hostname = sepIndex === -1 ? target : target.slice(0, sepIndex);
    const port = Number(sepIndex === -1 ? '443' : target.slice(sepIndex + 1)) || 443;
    logDestination('CONNECT', hostname + ':' + port, true);
    const upstreamSocket = net.connect(port, hostname, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
      if (head && head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });
    upstreamSocket.on('error', () => {
      clientSocket.destroy();
    });
    clientSocket.on('error', () => {
      upstreamSocket.destroy();
    });
    return;
  }

  // web:false: the authority is parsed strictly — a malformed port part
  // denies before ever dialing out, printing the authority exactly as
  // received in place of '<host>:<port>'.
  const parsedAuthority = parseAuthority(target);
  if (parsedAuthority === null) {
    logDestination('CONNECT', target, false);
    clientSocket.end(buildConnectDenial(deniedBody(target)));
    return;
  }

  const destDisplay = parsedAuthority.host + ':' + parsedAuthority.port;
  const allowed = matchesAllowlist(parsedAuthority.host, parsedAuthority.port);
  logDestination('CONNECT', destDisplay, allowed);

  if (!allowed) {
    clientSocket.end(buildConnectDenial(deniedBody(destDisplay)));
    return;
  }

  const upstreamSocket = net.connect(parsedAuthority.port, dialHost(parsedAuthority.host), () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
    if (head && head.length) upstreamSocket.write(head);
    // Bidirectional pipe — no buffering, so the TLS handshake and everything
    // after it passes through untouched, end to end between the client and
    // the real destination.
    upstreamSocket.pipe(clientSocket);
    clientSocket.pipe(upstreamSocket);
  });

  upstreamSocket.on('error', () => {
    clientSocket.destroy();
  });
  clientSocket.on('error', () => {
    upstreamSocket.destroy();
  });
});

server.on('error', (err) => {
  console.error('tunnel forwarder error: ' + err.message);
});

server.on('clientError', (err, socket) => {
  if (socket.writable) {
    socket.end('HTTP/1.1 400 Bad Request\\r\\n\\r\\n');
  }
});

// A stale socket file left over from a prior run fails EADDRINUSE on
// listen() even though nothing is actually listening any more — clear it
// first (ENOENT here just means there was no stale socket, which is fine).
try {
  fs.unlinkSync(SOCKET_PATH);
} catch (err) {
  // ignore — no stale socket to remove
}

server.listen(SOCKET_PATH, () => {
  console.log('tunnel forwarder listening on ' + SOCKET_PATH + ' -> ' + TARGET_URL + ' (web:' + WEB_ENABLED + ')');
});
`;

  const relayScript = `'use strict';

// Dispatch network-egress tunnel — IN-JAIL RELAY. Runs INSIDE bwrap, inside
// the --unshare-net network namespace (PLN-0004 S5 T26; spec S11 D21;
// execution/s5-rulings.md ruling 1).
//
// A fresh network namespace starts with lo DOWN — the run script brings it
// up ("ip link set lo up") before this relay ever binds (known wrinkle,
// execution/s5-rulings.md). TCP listener on 127.0.0.1:<port> shovels bytes
// bidirectionally into the bind-mounted unix socket that bridges out to the
// host-side forwarder. No HTTP awareness at all here — a pure byte pipe, so
// it never buffers and never breaks SSE.
//
// Self-contained: Node.js built-ins only, no npm packages.
// Usage: node relay.cjs <relayPort> <socketPath>

const net = require('node:net');

const PORT_ARG = process.argv[2];
const SOCKET_PATH = process.argv[3];

if (!PORT_ARG || !SOCKET_PATH) {
  console.error('usage: node relay.cjs <relayPort> <socketPath>');
  process.exit(1);
}

const PORT = Number(PORT_ARG) || ${defaultRelayPort};

const server = net.createServer((clientSocket) => {
  const upstream = net.connect(SOCKET_PATH);

  const closeBoth = () => {
    clientSocket.destroy();
    upstream.destroy();
  };

  upstream.on('connect', () => {
    // Pure bidirectional byte shovel — pipe, never buffer, so SSE and any
    // other streamed protocol riding over this socket passes through
    // untouched.
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  });

  clientSocket.on('error', closeBoth);
  upstream.on('error', closeBoth);
  clientSocket.on('close', closeBoth);
  upstream.on('close', closeBoth);
});

server.on('error', (err) => {
  console.error('tunnel relay error: ' + err.message);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('tunnel relay listening on 127.0.0.1:' + PORT + ' -> ' + SOCKET_PATH);
});
`;

  return { forwarderScript, relayScript };
}

/**
 * Generate the bash line groups pipeline.ts (W2) splices into the execution
 * script around the bwrap invocation. Pure and synchronous — string assembly
 * only, never spawns anything.
 *
 * Path convention: the forwarder/relay script files and the destination log
 * are all written under `runDirWsl` (the same run directory pipeline.ts
 * already uses for `prompt.txt` / `worker-output.log`, e.g. via
 * `windowsToWslPath(runDir)`); `config.socketPath` is expected to already be
 * a full path under the same run dir (e.g. `` `${runDirWsl}/tunnel.sock` ``
 * via `TUNNEL_SOCKET_NAME`) — this function uses it as given rather than
 * constructing it. `inJailPrefix`/`inJailSuffix` reference those same
 * absolute paths on the assumption that the caller bind-mounts the run dir
 * (or at least the relay script + socket) onto itself inside the jail — the
 * established bwrap convention already used for the clone path (jail.ts).
 *
 * Background-process hygiene: both the forwarder and the relay are started
 * with `< /dev/null` and their own stdout/stderr redirected away from the
 * script's own descriptors. Without this, a backgrounded process that
 * inherits the parent script's stdout keeps that pipe open after the
 * foreground command exits, which can hang whatever is reading the overall
 * script's output (`execViaWsl2` capturing the whole run). The forwarder
 * (outside the jail, plain WSL2 filesystem) logs to a real file under
 * `runDirWsl` for debugging; the relay (inside the jail, where write access
 * to a bind-mounted path is not guaranteed) redirects to `/dev/null`, which
 * WK-0086's `--dev /dev` jail mount guarantees exists.
 */
export function buildTunnelBashLines(config: TunnelConfig, runDirWsl: string): TunnelBashLines {
  const relayPort = config.relayPort ?? TUNNEL_RELAY_PORT;
  const logPath = config.logPath ?? `${runDirWsl}/tunnel-destinations.log`;
  const forwarderScriptPath = `${runDirWsl}/${TUNNEL_FORWARDER_SCRIPT_NAME}`;
  const relayScriptPath = `${runDirWsl}/${TUNNEL_RELAY_SCRIPT_NAME}`;
  const forwarderLogPath = `${runDirWsl}/forwarder.log`;
  const { forwarderScript, relayScript } = buildTunnelScripts(config);
  const webEnabledArg = config.webEnabled ? 'true' : 'false';
  const allowedHostsJson = JSON.stringify(config.allowedHosts);
  const proxyUrl = `http://127.0.0.1:${relayPort}`;

  const preJailLines: string[] = [
    '# --- Network egress tunnel: host-side forwarder (T26; spec S11 D21) ---',
    `cat <<'TUNNEL_FORWARDER_EOF' > ${shQuote(forwarderScriptPath)}`,
    forwarderScript,
    'TUNNEL_FORWARDER_EOF',
    '',
    `cat <<'TUNNEL_RELAY_EOF' > ${shQuote(relayScriptPath)}`,
    relayScript,
    'TUNNEL_RELAY_EOF',
    '',
    `node ${shQuote(forwarderScriptPath)} ${shQuote(config.socketPath)} ${shQuote(config.targetUrl)} ${shQuote(webEnabledArg)} ${shQuote(logPath)} ${shQuote(allowedHostsJson)} < /dev/null > ${shQuote(forwarderLogPath)} 2>&1 &`,
    'FORWARDER_PID=$!',
    '# brief sleep so the forwarder is bound before the jail (and its relay) starts',
    'sleep 0.3',
    '',
    `export HTTP_PROXY=${shQuote(proxyUrl)}`,
    `export HTTPS_PROXY=${shQuote(proxyUrl)}`,
    `export http_proxy=${shQuote(proxyUrl)}`,
    `export https_proxy=${shQuote(proxyUrl)}`,
    'export no_proxy=127.0.0.1,localhost',
    'export NO_PROXY=127.0.0.1,localhost',
  ];

  const inJailPrefix: string[] = [
    '# --- Network egress tunnel: in-jail relay (T26; spec S11 D21) ---',
    '# a fresh network namespace starts with lo DOWN -- bring it up before the relay binds',
    'ip link set lo up 2>/dev/null || true',
    `node ${shQuote(relayScriptPath)} ${shQuote(String(relayPort))} ${shQuote(config.socketPath)} < /dev/null > /dev/null 2>&1 &`,
    'RELAY_PID=$!',
    'sleep 0.2',
  ];

  const inJailSuffix: string[] = [
    '# --- Network egress tunnel: stop the in-jail relay ---',
    'kill $RELAY_PID 2>/dev/null || true',
  ];

  const postJailLines: string[] = [
    '# --- Network egress tunnel: stop the host-side forwarder (outside bwrap; --die-with-parent does not reach it) ---',
    'kill $FORWARDER_PID 2>/dev/null || true',
    'wait $FORWARDER_PID 2>/dev/null || true',
  ];

  return { preJailLines, inJailPrefix, inJailSuffix, postJailLines };
}

/** One distinct `<host>:<port>` denied destination, with how many denied lines named it. */
export interface DeniedDestinationCount {
  destination: string;
  count: number;
}

/** Return shape of {@link parseDeniedDestinations}. */
export interface ParsedDeniedDestinations {
  destinations: DeniedDestinationCount[];
  unreadable: number;
}

/** Bracketed IPv6 literal, e.g. `[::1]` or `[2001:db8::1]`. */
const BRACKETED_V6_RE = /^\[[0-9a-fA-F:.]+\]$/;

/** Dot-joined labels of `[A-Za-z0-9_-]`, no trailing dot — a plain host name or IPv4 literal. */
const PLAIN_HOST_RE = /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/;

/**
 * The host form the forwarder itself ever names (mirrors the generated
 * forwarder script's own `isValidHostForm`, case-preserving): a bracketed
 * IPv6 literal, or a dot-joined label chain of at most 253 characters. A host
 * outside this form is never trusted as a destination — its text is dropped,
 * not returned.
 */
function isValidDestinationHost(host: string): boolean {
  if (BRACKETED_V6_RE.test(host)) return true;
  if (host.length === 0 || host.length > 253) return false;
  return PLAIN_HOST_RE.test(host);
}

/**
 * Resolves one denied log line's destination token to `{ host, port }`, or
 * `null` when it can't be read as one. An absolute `http://`/`https://` form
 * is resolved with `new URL` (a parse failure is unreadable); its port
 * defaults to the scheme's own (80/443) when `URL` drops it as redundant. Any
 * other form is read as a `CONNECT` authority, split on its last colon, with
 * a decimal 1-65535 port required on the right.
 */
function parseDestinationHostPort(destination: string): { host: string; port: number } | null {
  if (destination.startsWith('http://') || destination.startsWith('https://')) {
    let url: URL;
    try {
      url = new URL(destination);
    } catch {
      return null;
    }
    const host = url.hostname;
    const port = url.port !== '' ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    if (!isValidDestinationHost(host)) return null;
    return { host, port };
  }

  const lastColon = destination.lastIndexOf(':');
  if (lastColon === -1) return null;
  const host = destination.slice(0, lastColon);
  const portText = destination.slice(lastColon + 1);
  if (!/^[0-9]{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  if (!isValidDestinationHost(host)) return null;
  return { host, port };
}

/**
 * Pure parse of a run's `tunnel-destinations.log` text (the format
 * `logDestination` in the generated forwarder writes — see the module
 * comment above) into the distinct denied destinations it names, in
 * first-seen order, each with how many denied lines named it, plus a count of
 * lines this parser could not read at all. `allowed` lines are counted
 * towards neither return value — they are simply skipped. An empty or
 * blank line is skipped too, without adding to `unreadable`. Pure and
 * synchronous: never touches the filesystem itself.
 */
export function parseDeniedDestinations(logText: string): ParsedDeniedDestinations {
  const order: string[] = [];
  const counts = new Map<string, number>();
  let unreadable = 0;

  for (const rawLine of logText.split('\n')) {
    if (rawLine.trim().length === 0) continue;

    const tokens = rawLine.split(' ');
    if (tokens.length !== 4) {
      unreadable += 1;
      continue;
    }
    const [, , destination, verdict] = tokens;
    if (verdict !== 'allowed' && verdict !== 'denied') {
      unreadable += 1;
      continue;
    }
    if (verdict === 'allowed') continue;

    const hostPort = parseDestinationHostPort(destination);
    if (hostPort === null) {
      unreadable += 1;
      continue;
    }

    const key = `${hostPort.host}:${hostPort.port}`;
    if (!counts.has(key)) {
      order.push(key);
      counts.set(key, 0);
    }
    counts.set(key, counts.get(key)! + 1);
  }

  return {
    destinations: order.map((destination) => ({ destination, count: counts.get(destination)! })),
    unreadable,
  };
}
