'use strict';

/**
 * A minimal MCP server (Streamable HTTP) with two scopes, decided by the token:
 *
 *   owner    Authorization: <MCP_TOKEN>          run_command (a root shell)
 *   brother  Authorization: <MCP_BROTHER_TOKEN>  price data, and a workspace
 *                                               to write in — never a shell
 *
 *   - POST /mcp   JSON-RPC: initialize, tools/list, tools/call
 *   - GET  /mcp   405 (stateless; no SSE stream)
 *
 * The scope is decided before any tool runs, so the brother's token cannot reach
 * run_command at all — it is not in his tool list, and a call by name is refused
 * rather than run. Nothing he can write leaves his own directory.
 *
 * Environment:
 *   MCP_TOKEN           required — the owner's secret (a root shell)
 *   MCP_BROTHER_TOKEN   optional — the brother's secret (data + workspace only)
 *   MCP_BROTHER_SPACE   his directory          (default /srv/xecutr/brother)
 *   MCP_PRICE_DATA      the candle files        (default /root/candlestick-research/data/clean)
 *   MCP_PORT            listen port (default 8888, loopback only; Caddy fronts it)
 *   MCP_CWD             working directory for commands (default /root/xecutr-app)
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { exec } = require('node:child_process');
const crypto = require('node:crypto');

const OWNER_TOKEN = process.env.MCP_TOKEN || '';
const BROTHER_TOKEN = process.env.MCP_BROTHER_TOKEN || '';
const SPACE = path.resolve(process.env.MCP_BROTHER_SPACE || '/srv/xecutr/brother');
const DATA = path.resolve(process.env.MCP_PRICE_DATA || '/root/candlestick-research/data/clean');
const PORT = Number(process.env.MCP_PORT || '8888');
const CWD = process.env.MCP_CWD || '/root/xecutr-app';
const MAX_TIMEOUT_MS = 120000;
/** What one reply may carry, and what one written file may hold. */
const MAX_READ_BYTES = 1500000;
const MAX_WRITE_BYTES = 1000000;
const MAX_ROWS = 5000;

if (!OWNER_TOKEN) {
  console.error('[mcp] MCP_TOKEN is required — refusing to start without a secret.');
  process.exit(1);
}

const safeEqual = (a, b) => {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
};

const scopeFromToken = (token) => {
  if (!token) return '';
  if (safeEqual(token, OWNER_TOKEN)) return 'owner';
  if (BROTHER_TOKEN && safeEqual(token, BROTHER_TOKEN)) return 'brother';
  return '';
};

/**
 * Which scope the request carries: the token in the header, or in the path.
 *
 * A client that cannot send an Authorization header — ChatGPT's custom connector
 * with no authentication — puts the token in the URL instead, as
 * /mcp/<token>. Caddy passes /mcp* through untouched, so both arrive here.
 */
const scopeOf = (req) => {
  const header = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  const fromHeader = scopeFromToken(header);
  if (fromHeader) return fromHeader;

  const parts = String(req.url || '').split('?')[0].split('/').filter(Boolean);
  // /mcp/<token>, /prices/<token>, /datasets/<token> — a client that cannot
  // send a header, which is how ChatGPT's connector works and how curl is
  // easiest; the route and the token are two segments, nothing else.
  const pathToken = parts.length === 2 && ['mcp', 'prices', 'datasets', 'workspace'].includes(parts[0]) ? parts[1] : '';
  return scopeFromToken(pathToken);
};

/**
 * The routes as an OpenAPI document, for a ChatGPT "Action" — the way a Plus
 * account reaches this server when its chat has no custom-connector setting.
 * It describes the paths only; every call still needs the guest's token.
 */
const openapi = () => ({
  openapi: '3.1.0',
  info: {
    title: 'Xecutr price data',
    version: '1.0.0',
    description:
      'Kraken candles and a private space. Read the symbols with /datasets, then fetch candles with /prices. ' +
      'Write code or notes with POST /workspace, and read them back with GET /workspace.',
  },
  servers: [{ url: `https://${process.env.APP_DOMAIN || 'xecutr.cloud'}` }],
  security: [{ bearer: [] }],
  components: {
    securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } },
  },
  paths: {
    '/datasets': {
      get: {
        operationId: 'listDatasets',
        summary: 'List the candle datasets',
        responses: {
          200: {
            description: 'One line per symbol and timeframe',
            content: { 'text/plain': { schema: { type: 'string' } } },
          },
        },
      },
    },
    '/prices': {
      get: {
        operationId: 'readPrices',
        summary: 'Candles as CSV, oldest first',
        parameters: [
          { name: 'symbol', in: 'query', required: true, schema: { type: 'string', enum: ['XBT', 'ETH', 'SOL', 'ADA', 'XRP'] } },
          { name: 'timeframe', in: 'query', required: true, schema: { type: 'string', enum: ['1d', '4h'] } },
          { name: 'from', in: 'query', required: false, schema: { type: 'integer' }, description: 'Unix seconds' },
          { name: 'to', in: 'query', required: false, schema: { type: 'integer' }, description: 'Unix seconds' },
          { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 500, maximum: 5000 } },
        ],
        responses: {
          200: {
            description: 'CSV with the header ts,o,h,l,c,v',
            content: { 'text/csv': { schema: { type: 'string' } } },
          },
          400: { description: 'No candles for that symbol and timeframe' },
        },
      },
    },
    '/workspace': {
      get: {
        operationId: 'listWorkspace',
        summary: 'List the files in the private space',
        parameters: [{ name: 'path', in: 'query', required: false, schema: { type: 'string' }, description: 'One file to read instead of listing' }],
        responses: { 200: { description: 'A file list, or one file', content: { 'text/plain': { schema: { type: 'string' } } } } },
      },
      post: {
        operationId: 'writeWorkspace',
        summary: 'Write one file in the private space',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  path: { type: 'string', description: 'Like bot/backtest.py — four folders deep at most' },
                  content: { type: 'string', description: 'The whole file' },
                },
                required: ['path', 'content'],
              },
            },
          },
        },
        responses: { 200: { description: 'How many bytes were written', content: { 'application/json': { schema: { type: 'object' } } } } },
      },
    },
  },
});

const text = (value, isError = false) => ({ content: [{ type: 'text', text: value }], isError });

/* --------------------------------------------------------------------------
 * the owner: one command, run as root
 * ------------------------------------------------------------------------ */

const runCommand = (command, timeoutSec) =>
  new Promise((resolve) => {
    const timeout = Math.min(Number(timeoutSec) || 60, MAX_TIMEOUT_MS / 1000);
    exec(command, { cwd: CWD, timeout: timeout * 1000, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve(text(`${stdout || ''}${stderr ? `\n[stderr]\n${stderr}` : ''}`.trimEnd() || '(no output)', Boolean(error)));
    });
  });

/* --------------------------------------------------------------------------
 * the brother: price data to read, and his own space to write in
 * ------------------------------------------------------------------------ */

/** One plain path segment; `..` and an absolute path never reach the filesystem. */
const segment = (value) =>
  /^[A-Za-z0-9._-]{1,80}$/.test(String(value || '')) && !/^\.\.?$/.test(value) ? String(value) : '';

/** The candle files he may read: kraken_<SYMBOL>_<timeframe>.csv. */
const datasets = () => {
  let names = [];
  try {
    names = fs.readdirSync(DATA).filter((name) => /^kraken_[A-Za-z0-9]+_[0-9a-z]+\.csv$/.test(name));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const [, symbol, timeframe] = /^kraken_([A-Za-z0-9]+)_([0-9a-z]+)\.csv$/.exec(name);
      const file = path.join(DATA, name);
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      const first = Number((lines[1] || '').split(',')[0]) || 0;
      const last = Number((lines[lines.length - 1] || '').split(',')[0]) || 0;
      return {
        symbol,
        timeframe,
        file: name,
        rows: Math.max(0, lines.length - 1),
        bytes: fs.statSync(file).size,
        from: first,
        to: last,
      };
    })
    .sort((a, b) => a.symbol.localeCompare(b.symbol) || a.timeframe.localeCompare(b.timeframe));
};

const labelled = (rows) =>
  rows
    .map(
      (row) =>
        // The files are named XBTUSD, ETHUSD…; a bare XBT is what reads best.
        `${row.symbol.replace(/USD$/, '')} ${row.timeframe} — ${row.rows} candles, ${row.bytes} bytes, ${row.from}..${row.to}`,
    )
    .join('\n');

/**
 * Candles for one symbol and timeframe, oldest first, as CSV with the header
 * ts,o,h,l,c,v. `limit` keeps the most recent rows in the window, so asking for
 * the latest few hundred candles never drags a whole file into the reply.
 *
 * "XBT" matches XBTUSD — the bare name and the file's own name both work, and
 * a name that matches nothing says what is on the server instead of guessing.
 */
const readPrices = (args = {}) => {
  const symbol = String(args.symbol || '').toUpperCase();
  const timeframe = String(args.timeframe || '').toLowerCase();
  const match = datasets().find(
    (set) => set.timeframe === timeframe && (set.symbol === symbol || set.symbol === `${symbol}USD`),
  );
  if (!match) {
    return text(`No candles for ${symbol || '?'} ${timeframe || '?'}. Available:\n${labelled(datasets())}`, true);
  }

  const from = Number(args.from) || 0;
  const to = Number(args.to) || Number.MAX_SAFE_INTEGER;
  const limit = Math.max(1, Math.min(Number(args.limit) || MAX_ROWS, MAX_ROWS));

  const lines = fs.readFileSync(path.join(DATA, match.file), 'utf8').trim().split('\n');
  const picked = [];
  for (const line of lines.slice(1)) {
    const ts = Number(line.split(',')[0]);
    if (ts < from || ts > to) continue;
    picked.push(line);
  }

  const tail = picked.slice(-limit);
  if (!tail.length) return text(`No candles for ${symbol} ${timeframe} in that window.`, true);
  return text(`${lines[0]}\n${tail.join('\n')}`);
};

/** A path inside his space, or '' when it would leave it. */
const inSpace = (raw) => {
  const parts = String(raw || '').split('/').filter(Boolean);
  if (!parts.length || parts.length > 4) return '';
  const safe = parts.map(segment);
  if (safe.some((part) => !part)) return '';
  const full = path.join(SPACE, ...safe);
  return full.startsWith(`${SPACE}${path.sep}`) ? full : '';
};

const listSpace = () => {
  const walk = (dir, prefix = '') => {
    let rows = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (rows.length < 400) rows = rows.concat(walk(path.join(dir, entry.name), relative));
        continue;
      }
      rows.push(`${relative} — ${fs.statSync(path.join(dir, entry.name)).size} bytes`);
      if (rows.length >= 500) return rows;
    }
    return rows;
  };
  try {
    const rows = walk(SPACE);
    return text(rows.length ? rows.join('\n') : '(his space is empty)');
  } catch (err) {
    return text(`His space could not be listed: ${err.message}`, true);
  }
};

const readSpaceFile = (args = {}) => {
  const full = inSpace(args.path);
  if (!full) return text('Give a path inside your space, like notes/idea.md.', true);
  try {
    const stat = fs.statSync(full);
    if (stat.size > MAX_READ_BYTES) return text(`That file is ${stat.size} bytes — too large to read.`, true);
    return text(fs.readFileSync(full, 'utf8'));
  } catch {
    return text(`No file at ${args.path} in your space.`, true);
  }
};

const writeSpaceFile = (args = {}) => {
  const full = inSpace(args.path);
  if (!full) return text('Give a path inside your space, like notes/idea.md.', true);
  const content = typeof args.content === 'string' ? args.content : '';
  const bytes = Buffer.byteLength(content);
  if (bytes > MAX_WRITE_BYTES) {
    return text(`That file is ${bytes} bytes — the limit is ${MAX_WRITE_BYTES}.`, true);
  }
  try {
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return text(`Wrote ${bytes} bytes to ${args.path}.`);
  } catch (err) {
    return text(`Could not write ${args.path}: ${err.message}`, true);
  }
};

/* --------------------------------------------------------------------------
 * the tool lists, one per scope
 * ------------------------------------------------------------------------ */

const OWNER_TOOLS = [
  {
    name: 'run_command',
    description:
      'Run a shell command on the VPS as root, from /root/xecutr-app, and return its output. ' +
      'Use for diagnostics and admin: status, logs, systemctl, docker, ollama list, curl, git, npm.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to run.' },
        timeout: { type: 'number', description: 'Seconds to wait before killing it (default 60, max 120).' },
      },
      required: ['command'],
    },
  },
];

const BROTHER_TOOLS = [
  {
    name: 'list_datasets',
    description:
      'List the Kraken candle datasets: symbol, timeframe (1d or 4h), rows, size, and the first and last timestamp. Start here.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_prices',
    description:
      'Read candles for one symbol and timeframe (XBT, ETH, SOL, ADA, XRP at 1d or 4h), oldest first, as CSV ' +
      'with the header ts,o,h,l,c,v (ts in unix seconds). Bounded to 5000 rows; the last ones in the window are returned.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'XBT, ETH, SOL, ADA or XRP.' },
        timeframe: { type: 'string', description: '1d or 4h.' },
        from: { type: 'number', description: 'Only candles at or after this unix second (optional).' },
        to: { type: 'number', description: 'Only candles at or before this unix second (optional).' },
        limit: { type: 'number', description: 'Most rows to return (default and max 5000).' },
      },
      required: ['symbol', 'timeframe'],
    },
  },
  {
    name: 'list_workspace',
    description: 'List the files in your own space — where a bot is built — with their sizes.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_workspace_file',
    description: 'Read one file from your own space, by a path like notes/idea.md.',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Path inside your space, up to four folders deep.' } },
      required: ['path'],
    },
  },
  {
    name: 'write_workspace_file',
    description:
      'Write one file in your own space — code, notes, results. Folders are created as needed, the file is ' +
      'replaced if it exists, and nothing outside your space can be written.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path inside your space, like bot/backtest.py.' },
        content: { type: 'string', description: 'The whole file.' },
      },
      required: ['path', 'content'],
    },
  },
];

const toolsFor = (scope) => (scope === 'owner' ? OWNER_TOOLS : BROTHER_TOOLS);

/* --------------------------------------------------------------------------
 * request handling
 * ------------------------------------------------------------------------ */

/** JSON-RPC result or error for one request, for the scope the token carries. */
const handle = async (message, scope) => {
  const { id, method, params } = message;
  try {
    if (method === 'initialize') {
      return {
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: scope === 'brother' ? 'xecutr-brother' : 'xecutr-vps', version: '1.1.0' },
        },
      };
    }
    if (method === 'tools/list') {
      return { id, result: { tools: toolsFor(scope) } };
    }
    if (method === 'tools/call') {
      const name = params?.name;
      // A tool of the other scope is refused by name too: the token decides
      // what exists here, not the request body.
      if (!toolsFor(scope).some((tool) => tool.name === name)) {
        return {
          id,
          error: {
            code: -32602,
            message: `Unknown tool ${name} for this token. Available: ${toolsFor(scope).map((t) => t.name).join(', ')}`,
          },
        };
      }

      const args = params?.arguments || {};
      let result;
      if (name === 'run_command') result = await runCommand(args.command || '', args.timeout);
      else if (name === 'list_datasets') result = text(labelled(datasets()) || 'No price data is on this server.');
      else if (name === 'read_prices') result = readPrices(args);
      else if (name === 'list_workspace') result = listSpace();
      else if (name === 'read_workspace_file') result = readSpaceFile(args);
      else result = writeSpaceFile(args);
      return { id, result };
    }
    if (method?.startsWith('notifications/')) return null; // notifications expect no reply
    return { id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    return { id, error: { code: -32603, message: String(err?.message || err) } };
  }
};

const server = http.createServer((req, res) => {
  if (req.method === 'GET') {
    // A plain GET is what a bot can use: a trading bot can fetch a URL in one
    // line, where JSON-RPC is a handshake nobody wants to write. Same token,
    // same scopes, same bounds as the tools — a shell never appears here.
    const url = new URL(req.url || '/', 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean);
    const route = parts[0] || '';

    // The schema is a description, not data: it needs no token, so a ChatGPT
    // Action can import it before the token is pasted in.
    if (route === 'openapi.json') {
      const body = JSON.stringify(openapi());
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }

    const scope = scopeOf(req);
    const labelledPath = parts.length === 2 ? `/${route}/<token>` : url.pathname;
    console.error(`[mcp] GET ${labelledPath} scope=${scope || 'FAIL'}`);

    if (!scope) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (route === 'workspace') {
      const path = url.searchParams.get('path') || '';
      if (path) {
        const file = readSpaceFile({ path });
        res.writeHead(file.isError ? 404 : 200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(file.content[0].text);
        return;
      }
      const list = listSpace();
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(list.content[0].text);
      return;
    }
    if (route === 'datasets') {
      const body = labelled(datasets()) || 'No price data is on this server.';
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(body);
      return;
    }
    if (route === 'prices') {
      const result = readPrices({
        symbol: url.searchParams.get('symbol') || '',
        timeframe: url.searchParams.get('timeframe') || '',
        from: url.searchParams.get('from') || undefined,
        to: url.searchParams.get('to') || undefined,
        limit: url.searchParams.get('limit') || undefined,
      });
      res.writeHead(result.isError ? 400 : 200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(result.content[0].text);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }

  // A ChatGPT Action writes a file through a plain POST; MCP itself posts JSON-RPC
  // to /mcp. Both are the same scope check, and neither can reach a shell.
  const incoming = new URL(req.url || '/', 'http://localhost');
  if (incoming.pathname.replace(/\/+$/, '') === '/workspace') {
    const scope = scopeOf(req);
    console.error(`[mcp] POST /workspace scope=${scope || 'FAIL'}`);
    if (!scope) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Send a JSON body.' }));
        return;
      }
      const written = writeSpaceFile({ path: body.path, content: body.content });
      res.writeHead(written.isError ? 400 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: !written.isError, message: written.content[0].text }));
    });
    return;
  }

  const scope = scopeOf(req);

  if (!scope) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }

  // MCP clients may ask for SSE framing; JSON is equally valid per spec.
  const wantsSse = String(req.headers.accept || '').includes('text/event-stream');
  const respond = (payload) => {
    const json = JSON.stringify(payload);
    if (wantsSse) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: message\ndata: ${json}\n\n`);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(json);
    }
    console.error(`[mcp] replied ${wantsSse ? 'sse' : 'json'}: ${json.slice(0, 200)}`);
  };

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad json' }));
      return;
    }

    // A batch is answered with one JSON array; a single message with one object.
    if (Array.isArray(body)) {
      const replies = (await Promise.all(body.map((message) => handle(message, scope)))).filter(Boolean);
      respond(replies);
      return;
    }

    const reply = await handle(body, scope);
    if (!reply) {
      res.writeHead(202).end(); // a notification: no body expected
      return;
    }
    respond(reply);
  });
});

// His directory exists even on a fresh box, so the first write never fails.
try {
  fs.mkdirSync(SPACE, { recursive: true });
} catch (err) {
  console.error(`[mcp] could not create ${SPACE}: ${err.message}`);
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    `[mcp] listening on 127.0.0.1:${PORT} — owner: shell; brother: ${BROTHER_TOKEN ? 'prices + his space' : 'not set'}`,
  );
});
