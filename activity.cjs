'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const http = require('node:http');

const stateDir = path.join(os.homedir(), '.local', 'state', 'openshorts-live-map');
const eventFile = path.join(stateDir, 'activity.jsonl');
const ttl = 120000;
const allowedOrigins = new Set([
  'https://semg9gold-web.github.io',
  'http://localhost:8765',
  'http://127.0.0.1:8765',
]);

function parseArgs(value) {
  if (typeof value !== 'string') return value && typeof value === 'object' ? value : {};
  try { return JSON.parse(value); } catch { return {}; }
}

function sources(tool, args) {
  const found = new Set(['agent']);
  if (/blender/i.test(tool)) found.add('blender');
  if (/magnific/i.test(tool)) found.add('magnific');
  if (!/composio/i.test(tool)) return [...found];
  found.add('composio');
  const names = [args.tool_slug, args.toolkit_slug];
  if (Array.isArray(args.tools)) names.push(...args.tools.map((item) => item && item.tool_slug));
  for (const name of names) {
    if (typeof name !== 'string') continue;
    if (!/^[A-Z0-9]+(?:_[A-Z0-9]+)*$/.test(name)) continue;
    const prefix = name.toLowerCase().split('_')[0];
    if (prefix !== 'composio') found.add(prefix);
  }
  return [...found];
}

function recordHook(phase, input) {
  const tool = String(input.tool_name || input.toolName || '');
  const args = parseArgs(input.tool_input || input.toolArgs);
  const session = String(input.session_id || input.sessionId || 'unknown');
  const toolId = String(input.tool_use_id || input.toolUseId || tool);
  const key = crypto.createHash('sha256').update(`${session}:${toolId}`).digest('hex').slice(0, 24);
  const entry = { time: Date.now(), phase, key, sources: sources(tool, args) };
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(eventFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

function currentActivity(now = Date.now()) {
  let contents;
  try { contents = fs.readFileSync(eventFile, 'utf8'); } catch { return { available: false, active: [], recent: [] }; }
  const pending = new Map();
  const recent = new Map();
  for (const line of contents.split('\n')) {
    if (!line) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!Number.isFinite(event.time) || event.time > now || now - event.time > ttl || !Array.isArray(event.sources)) continue;
    if (event.phase === 'start') pending.set(event.key, event);
    if (event.phase === 'finish') pending.delete(event.key);
    for (const source of event.sources) if (typeof source === 'string') recent.set(source, event.time);
  }
  const active = new Set();
  for (const event of pending.values()) for (const source of event.sources) active.add(source);
  return { available: recent.size > 0, active: [...active], recent: [...recent].map(([source, time]) => ({ source, time })) };
}

function serve() {
  http.createServer((request, response) => {
    const origin = request.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
    }
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Content-Type', 'application/json; charset=utf-8');
    if (request.method !== 'GET' || request.url !== '/activity') {
      response.writeHead(404).end('{}');
      return;
    }
    response.end(JSON.stringify(currentActivity()));
  }).listen(8766, '127.0.0.1');
}

if (require.main === module) {
  if (process.argv[2] === '--serve') serve();
  else {
    try { recordHook(process.argv[2], JSON.parse(fs.readFileSync(0, 'utf8'))); } catch {}
    process.stdout.write('{}\n');
  }
}

module.exports = { sources, recordHook, currentActivity };