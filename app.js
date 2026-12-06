'use strict';

// Live view of the clip automation running on the PC Mammouth.
// Two real sources, nothing simulated:
//   - OpenShorts backend (local): /api/status/{job_id}, polled every 2 s.
//   - live.json (next to this page): the agent's journal (tracked job,
//     Composio apps, actions taken), rewritten by the agent when it acts.

const API_BASE = 'http://localhost:8000';
const ACTIVITY_URL = 'http://127.0.0.1:8766/activity';
const STATUS_POLL_MS = 2000;
const SLOW_POLL_MS = 15000;
const RETRY_POLL_MS = 5000;
const JOURNAL_POLL_MS = 15000;
const FLOW_WINDOW_MS = 90000; // an agent action keeps its branch lit this long
const RAW_KEEP = 400;
const FEED_ROWS = 200;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const STAGES = [
  { id: 'download', title: 'téléchargement', about: 'récupère la vidéo source' },
  { id: 'transcribe', title: 'transcription', about: 'audio vers texte horodaté' },
  { id: 'analyze', title: 'analyse ia', about: 'repère les moments viraux' },
  { id: 'render', title: 'rendu des clips', about: 'recadrage 9:16, sous-titres, accroche' },
];

const STATUS_LABEL = {
  queued: "en file d'attente",
  processing: 'en cours',
  completed: 'terminé',
  failed: 'échec',
  error: 'échec',
  missing: 'introuvable',
};

const SRC_LABEL = {
  agent: 'agent',
  composio: 'composio',
  openshorts: 'openshorts',
  googlesheets: 'sheets',
};

const state = {
  journal: null,
  journalOk: null,
  activity: null,
  backend: 'unknown', // unknown | live | off
  jobId: null,
  jobStatus: null,
  logCount: 0,
  firstLogAt: null,
  lastLogAt: null,
  stages: {},
  clips: new Map(),
  currentClip: null,
  clipsTotal: null,
  agentEvents: [],
  humanFeed: [],
  rawFeed: [],
  showRaw: false,
  seq: 0,
  feedDirty: true,
  clipsDirty: true,
};

const $ = (id) => document.getElementById(id);
const treeEl = $('tree');
const nodes = new Map();
const flows = new Map();
const wirePaths = new Map();
let edges = [];
let toolkitSig = null;
let lastWireKey = '';
const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
svg.setAttribute('class', 'wires');
svg.setAttribute('aria-hidden', 'true');

/* ---------- helpers ---------- */

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function setText(e, text) {
  if (e && e.textContent !== text) e.textContent = text;
}

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtDur(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${pad(s % 60)}`;
  return `${Math.floor(m / 60)} h ${pad(m % 60)}`;
}

function fmtAgo(ms) {
  const s = Math.round(ms / 1000);
  if (s < 5) return "à l'instant";
  if (s < 60) return `il y a ${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `il y a ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return `il y a ${h} h`;
  return `il y a ${Math.floor(h / 24)} j`;
}

function fmtTc(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const rest = `${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
  return h ? `${h}:${rest}` : rest;
}

function fmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const d = v >= 100 ? 0 : v >= 10 ? 1 : 2;
  return `${v.toFixed(d)} ${units[i]}`;
}

function fmtClock(t) {
  const d = new Date(t);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === new Date().toDateString()) return `${hm}:${pad(d.getSeconds())}`;
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${hm}`;
}

// Only https links from the journal are ever rendered as links.
function safeUrl(u) {
  try {
    const x = new URL(String(u));
    return x.protocol === 'https:' ? x.href : null;
  } catch {
    return null;
  }
}

function clipUrl(path) {
  if (typeof path !== 'string' || !path.startsWith('/videos/')) return null;
  return new URL(path, API_BASE).href;
}

async function getJson(url, timeoutMs = 8000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(url, { cache: 'no-store', signal: ctl.signal });
    return { status: r.status, data: r.ok ? await r.json() : null };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- pipeline state, rebuilt from the backend's real log lines ---------- */

function resetPipeline() {
  state.jobStatus = null;
  state.logCount = 0;
  state.firstLogAt = null;
  state.lastLogAt = null;
  state.stages = {};
  for (const s of STAGES) state.stages[s.id] = { state: 'wait', startedAt: null, doneAt: null, detail: '' };
  state.clips = new Map();
  state.currentClip = null;
  state.clipsTotal = null;
  state.download = {
    downloaded: null,
    total: null,
    percent: null,
    sourcePresent: null,
  };
  state.transcriptionPercent = null;
  state.humanFeed = [];
  state.rawFeed = [];
  state.feedDirty = true;
  state.clipsDirty = true;
}

function startStage(id, t) {
  const s = state.stages[id];
  if (s.state !== 'wait') return;
  s.state = 'active';
  s.startedAt = t;
}

function finishStage(id, t) {
  const s = state.stages[id];
  if (s.state === 'done') return;
  if (s.startedAt === null) s.startedAt = t;
  s.state = 'done';
  s.doneAt = t;
}

function setDetail(id, text) {
  state.stages[id].detail = text;
}

function renderProgress() {
  let ready = 0;
  for (const c of state.clips.values()) if (c.state === 'ready') ready += 1;
  const total = state.clipsTotal || state.clips.size;
  setDetail('render', `${ready}/${total || '—'} clips prêts`);
  state.clipsDirty = true;
}

// [pattern, handler]. A handler updates the state and returns the line shown
// in the journal ('' = handled, nothing to show). Unmatched lines are kept as
// technical lines.
const RULES = [
  [/^Job \S+ queued/, () => "job mis en file d'attente"],
  [/^Job started by worker/, () => 'job pris en charge par le worker'],
  [/Job recovered from disk/, () => 'job relu depuis le disque après un redémarrage du serveur'],
  [/Downloading video from YouTube|Direct file URL/, (m, t) => {
    startStage('download', t);
    return 'téléchargement de la vidéo source';
  }],
  [/Download attempt '(.+?)' failed/, (m) => ({ text: `tentative « ${m[1]} » échouée, essai suivant`, level: 'warn' })],
  [/Download attempt: (.+)/, (m) => {
    setDetail('download', `tentative : ${m[1]}`);
    return `tentative de téléchargement : ${m[1]}`;
  }],
  [/Audio ready ahead of the video/, () => {
    setDetail('download', 'piste audio prête, vidéo encore en cours');
    return 'piste audio prête avant la vidéo : la transcription peut démarrer';
  }],
  [/Video downloaded in ([\d.]+)s/, (m, t) => {
    finishStage('download', t);
    setDetail('download', 'source complète sur le disque');
    return `vidéo source téléchargée en ${fmtDur(m[1] * 1000)}`;
  }],
  [/Transcribing(?: video|…|\.\.\.)\s*(\d+(?:\.\d+)?)?%?/, (m, t) => {
    startStage('transcribe', t);
    if (m[1] != null) {
      state.transcriptionPercent = Math.min(100, Number(m[1]));
      setDetail('transcribe', `${Math.round(state.transcriptionPercent)}%`);
    }
    return 'transcription de la piste audio';
  }],
  [/Detected language '([^']+)'/, (m) => {
    setDetail('transcribe', `langue détectée : ${m[1]}`);
    return `langue détectée : ${m[1]}`;
  }],
  [/^\[(\d+(?:\.\d+)?)s -> (\d+(?:\.\d+)?)s\]/, (m) => {
    setDetail('transcribe', `transcrit jusqu'à ${fmtTc(Number(m[2]))}`);
    return '';
  }],
  [/(?:Using|Reusing) (?:the |precomputed )?transcript/, (m, t) => {
    finishStage('transcribe', t);
    return 'transcription déjà disponible, réutilisée';
  }],
  [/Analyzing with (?:Gemini|local LLM)|analyzing with Gemini vision/i, (m, t) => {
    finishStage('transcribe', t);
    startStage('analyze', t);
    return 'analyse ia : recherche des moments viraux';
  }],
  [/Model: ([^ |]+)/, (m) => {
    setDetail('analyze', `modèle : ${m[1]}`);
    return `modèle d'analyse : ${m[1]}`;
  }],
  [/Built (\d+) scoring window/, (m) => {
    setDetail('analyze', `${m[1]} passages à noter`);
    return `${m[1]} passages de la vidéo à noter`;
  }],
  [/Shortlisted (\d+) window/, (m) => {
    setDetail('analyze', `${m[1]} passages présélectionnés`);
    return `${m[1]} passages présélectionnés`;
  }],
  [/Found (\d+) clips!/, (m, t) => {
    state.clipsTotal = Number(m[1]);
    finishStage('transcribe', t);
    finishStage('analyze', t);
    setDetail('analyze', `${m[1]} moments retenus`);
    return `${m[1]} moments viraux retenus`;
  }],
  [/Using the clips|Reusing \d+ precomputed clips/, (m, t) => {
    finishStage('analyze', t);
    return 'sélection des clips déjà disponible, réutilisée';
  }],
  [/Total cost \(.*?\): \$([\d.]+)/, (m) => `coût de l'analyse : ${m[1]} $`],
  [/Processing Clip (\d+): ([\d.]+)s - ([\d.]+)s/, (m, t) => {
    for (const id of ['download', 'transcribe', 'analyze']) finishStage(id, t);
    startStage('render', t);
    const n = Number(m[1]);
    state.clips.set(n, { n, start: Number(m[2]), end: Number(m[3]), title: '', state: 'rendering' });
    state.currentClip = n;
    renderProgress();
    return `rendu du clip ${n} (${fmtTc(Number(m[2]))} → ${fmtTc(Number(m[3]))})`;
  }],
  [/^Title: (.+)/, (m) => {
    const c = state.clips.get(state.currentClip);
    if (c) c.title = m[1];
    state.clipsDirty = true;
    return '';
  }],
  [/Clip (\d+) ready/, (m) => {
    const c = state.clips.get(Number(m[1]));
    if (c) c.state = 'ready';
    renderProgress();
    return `clip ${m[1]} prêt`;
  }],
  [/Clip (\d+) failed/, (m) => {
    const c = state.clips.get(Number(m[1]));
    if (c) c.state = 'failed';
    renderProgress();
    return { text: `clip ${m[1]} en échec`, level: 'error' };
  }],
  [/Total execution time: ([\d.]+)s/, (m, t) => {
    for (const s of STAGES) finishStage(s.id, t);
    return `traitement terminé en ${fmtDur(m[1] * 1000)}`;
  }],
];

function handleLine(raw, t) {
  const line = raw.trim();
  if (!line) return;
  if (state.firstLogAt === null) state.firstLogAt = t;
  state.lastLogAt = t;
  state.seq += 1;

  for (const [re, handler] of RULES) {
    const m = re.exec(line);
    if (!m) continue;
    const out = handler(m, t);
    const text = typeof out === 'string' ? out : out.text;
    if (text) {
      state.humanFeed.push({ t, seq: state.seq, src: 'openshorts', text, level: out.level || 'info', raw: false });
      state.feedDirty = true;
    }
    return;
  }

  const level = /❌|ERROR/.test(line) ? 'error' : /⚠️|WARNING/.test(line) ? 'warn' : 'info';
  state.rawFeed.push({ t, seq: state.seq, src: 'openshorts', text: line, level, raw: true });
  if (state.rawFeed.length > RAW_KEEP * 2) state.rawFeed.splice(0, state.rawFeed.length - RAW_KEEP);
  if (state.showRaw) state.feedDirty = true;
}

function ingestLogs(logs, times) {
  if (!Array.isArray(logs)) return;
  if (logs.length < state.logCount) resetPipeline();
  for (let i = state.logCount; i < logs.length; i += 1) {
    const sec = Array.isArray(times) ? times[i] : null;
    const t = typeof sec === 'number' ? sec * 1000 : state.lastLogAt || Date.now();
    handleLine(String(logs[i]), t);
  }
  state.logCount = logs.length;
}

function applyResult(result) {
  const list = result && Array.isArray(result.clips) ? result.clips : [];
  list.forEach((c, i) => {
    const n = i + 1;
    const prev = state.clips.get(n) || {};
    state.clips.set(n, {
      n,
      title: c.video_title_for_youtube_short || prev.title || '',
      start: num(c.start) ?? prev.start ?? null,
      end: num(c.end) ?? prev.end ?? null,
      score: num(c.predicted_score),
      url: clipUrl(c.video_url),
      state: 'ready',
    });
  });
  if (list.length) {
    state.clipsTotal = list.length;
    renderProgress();
  }
}

function applyStatus(status) {
  state.jobStatus = status;
  const end = state.lastLogAt || Date.now();
  if (status === 'completed') {
    for (const s of STAGES) finishStage(s.id, end);
  } else if (status === 'failed' || status === 'error') {
    const hit = STAGES.map((s) => state.stages[s.id]);
    const target = hit.find((g) => g.state === 'active') || hit.find((g) => g.state === 'wait');
    for (const g of hit) if (g.state === 'active') g.state = 'error';
    if (target) target.state = 'error';
  }
}

function applyDownloadProgress(data) {
  if (!data || typeof data !== 'object') return;
  state.download = {
    downloaded: num(data.bytes_downloaded),
    total: num(data.bytes_total),
    percent: num(data.percent),
    sourcePresent: Boolean(data.source_present),
  };

  const d = state.download;
  if (d.downloaded != null && d.total != null && d.total > 0) {
    setDetail('download', `${fmtBytes(d.downloaded)} / ${fmtBytes(d.total)} · ${Math.round(d.percent || 0)}%`);
  } else if (d.downloaded != null) {
    setDetail('download', `${fmtBytes(d.downloaded)} téléchargés`);
  }
}

/* ---------- polling ---------- */

async function pollStatus() {
  try {
    if (!state.jobId) {
      const r = await getJson(`${API_BASE}/health`);
      state.backend = r.status === 200 ? 'live' : 'off';
      return;
    }
    const r = await getJson(`${API_BASE}/api/status/${state.jobId}`);
    state.backend = 'live';
    if (r.status === 404) {
      state.jobStatus = 'missing';
      return;
    }
    if (!r.data) return;
    ingestLogs(r.data.logs, r.data.log_times);
    applyResult(r.data.result);
    applyStatus(String(r.data.status || ''));
    try {
      const p = await getJson(`${API_BASE}/api/download-progress/${state.jobId}`);
      if (p.status === 200) applyDownloadProgress(p.data);
    } catch {
      state.download = { downloaded: null, total: null, percent: null, sourcePresent: null };
    }
  } catch {
    state.backend = 'off';
  }
}

async function statusLoop() {
  await pollStatus();
  render();
  let delay = STATUS_POLL_MS;
  if (state.backend !== 'live') delay = RETRY_POLL_MS;
  else if (!state.jobId || ['completed', 'failed', 'error', 'missing'].includes(state.jobStatus)) delay = SLOW_POLL_MS;
  setTimeout(statusLoop, delay);
}

async function activityLoop() {
  try {
    const result = await getJson(ACTIVITY_URL);
    state.activity = result.status === 200 && result.data && result.data.available ? result.data : null;
  } catch {
    state.activity = null;
  }
  render();
  setTimeout(activityLoop, STATUS_POLL_MS);
}

function pickJobId() {
  const fromUrl = new URLSearchParams(location.search).get('job');
  if (fromUrl && UUID_RE.test(fromUrl)) return fromUrl.toLowerCase();
  const fromJournal = state.journal && state.journal.job && state.journal.job.id;
  return typeof fromJournal === 'string' && UUID_RE.test(fromJournal) ? fromJournal.toLowerCase() : null;
}

async function pollJournal() {
  try {
    const r = await getJson(`live.json?ts=${Date.now()}`);
    if (!r.data) throw new Error('journal');
    state.journal = r.data;
    state.journalOk = true;
    const events = Array.isArray(r.data.events) ? r.data.events : [];
    state.agentEvents = events
      .map((e, i) => ({
        t: Date.parse(e.t),
        seq: -i,
        src: String(e.tool || 'agent'),
        text: String(e.text || ''),
        url: safeUrl(e.url),
        level: 'info',
        raw: false,
      }))
      .filter((e) => Number.isFinite(e.t) && e.text)
      .sort((a, b) => b.t - a.t);
    state.feedDirty = true;
    state.clipsDirty = true;
  } catch {
    state.journalOk = false;
  }
  const id = pickJobId();
  if (id !== state.jobId) {
    state.jobId = id;
    resetPipeline();
  }
  syncTree();
  render();
}

/* ---------- tree ---------- */

function toolkits() {
  const list = state.journal && Array.isArray(state.journal.toolkits) ? state.journal.toolkits : [];
  return list.filter((k) => k && typeof k.id === 'string' && /^[a-z0-9_-]+$/.test(k.id));
}

function extraModules() {
  const seen = new Set();
  const parse = (items, depth) => {
    if (!Array.isArray(items) || depth > 8) return [];
    return items.filter((item) => {
      if (!item || typeof item.id !== 'string' || !/^[a-z0-9_-]+$/.test(item.id) || seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    }).map((item) => ({
      id: item.id,
      name: String(item.name || item.id),
      description: String(item.description || ''),
      state: item.state,
      children: parse(item.children, depth + 1),
    }));
  };
  return parse(state.journal && state.journal.modules, 0);
}

function treeDef() {
  const moduleNode = (item) => ({
    id: `module-${item.id}`,
    kind: 'module',
    title: item.name,
    leaf: !item.children.length,
    children: item.children.map(moduleNode),
  });
  return {
    id: 'pc',
    kind: 'machine',
    title: 'pc mammouth',
    children: [
      {
        id: 'agent',
        kind: 'agent',
        title: 'agent copilot',
        children: [
          {
            id: 'composio',
            kind: 'mcp',
            title: 'mcp composio',
            children: toolkits().map((k, i) => ({
              id: `app-${k.id}`,
              kind: `app ${pad(i + 1)}`,
              title: String(k.name || k.id).toLowerCase(),
              tip: k.account ? `compte : ${k.account}` : '',
              leaf: true,
            })),
          },
          ...extraModules().map(moduleNode),
        ],
      },
      {
        id: 'openshorts',
        kind: 'moteur local',
        title: 'openshorts',
        children: [
          {
            id: 'job',
            kind: 'job',
            title: 'aucun job suivi',
            children: STAGES.map((s, i) => ({ id: s.id, kind: `étape ${pad(i + 1)}`, title: s.title, leaf: true })),
          },
        ],
      },
    ],
  };
}

const collapsedNodes = new Set(['composio', 'openshorts']);

function buildNode(def) {
  const li = el('li');
  const node = el('div', def.leaf ? 'node is-leaf' : 'node');
  if (def.id === 'composio' || def.id.startsWith('module-')) node.classList.add('is-integration');
  node.dataset.state = 'idle';
  if (def.tip) node.title = def.tip;
  const status = el('p', 'node-status');
  status.append(el('span', 'dot'), el('span', 'status-text'));
  node.append(
    el('p', 'eyebrow', def.kind),
    el('p', 'node-title', def.title),
    status,
    el('p', 'node-meta'),
    el('p', 'node-detail'),
  );
  li.append(node);
  nodes.set(def.id, node);
  if (def.children && def.children.length) {
    const ul = el('ul');
    if (def.id === 'composio') ul.classList.add('app-list');
    ul.hidden = collapsedNodes.has(def.id);
    node.setAttribute('role', 'button');
    node.setAttribute('tabindex', '0');
    node.setAttribute('aria-expanded', String(!ul.hidden));
    const indicator = el('span', 'node-toggle', ul.hidden ? '+' : '−');
    indicator.setAttribute('aria-hidden', 'true');
    node.append(indicator);
    const toggle = () => {
      ul.hidden = !ul.hidden;
      if (ul.hidden) collapsedNodes.add(def.id);
      else collapsedNodes.delete(def.id);
      node.setAttribute('aria-expanded', String(!ul.hidden));
      setText(indicator, ul.hidden ? '+' : '−');
      drawWires();
    };
    node.addEventListener('click', toggle);
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    for (const child of def.children) {
      edges.push([def.id, child.id]);
      ul.append(buildNode(child));
    }
    li.append(ul);
  }
  return li;
}

function syncTree() {
  const sig = JSON.stringify([toolkits(), extraModules()]);
  if (sig === toolkitSig) return;
  toolkitSig = sig;
  nodes.clear();
  flows.clear();
  wirePaths.clear();
  edges = [];
  svg.replaceChildren();
  const root = el('ul');
  root.append(buildNode(treeDef()));
  treeEl.replaceChildren(svg, root);
  lastWireKey = '';
}

function setNode(id, view) {
  const n = nodes.get(id);
  if (!n) return;
  n.dataset.state = view.state;
  setText(n.querySelector('.status-text'), view.status);
  setText(n.querySelector('.node-meta'), view.meta || '');
  setText(n.querySelector('.node-detail'), view.detail || '');
  if (view.title != null) setText(n.querySelector('.node-title'), view.title);
  flows.set(id, Boolean(view.flow));
}

function drawWires() {
  const first = treeEl.querySelector('ul ul');
  if (!first) return;
  const box = treeEl.getBoundingClientRect();
  svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`);
  const rel = (node) => {
    const r = node.getBoundingClientRect();
    return { left: r.left - box.left, top: r.top - box.top, width: r.width, height: r.height, bottom: r.bottom - box.top };
  };
  for (const [parentId, childId] of edges) {
    const key = `${parentId}>${childId}`;
    if (!nodes.get(parentId).getClientRects().length || !nodes.get(childId).getClientRects().length) {
      const path = wirePaths.get(key);
      if (path) path.remove();
      continue;
    }
    const p = rel(nodes.get(parentId));
    const c = rel(nodes.get(childId));
    const stacked = getComputedStyle(nodes.get(childId).parentElement.parentElement).flexDirection === 'column';
    let d;
    if (stacked) {
      const x = Math.round(p.left + 15);
      d = `M${x} ${Math.round(p.bottom)}V${Math.round(c.top + c.height / 2)}H${Math.round(c.left)}`;
    } else {
      const px = Math.round(p.left + p.width / 2);
      const cx = Math.round(c.left + c.width / 2);
      const mid = Math.round((p.bottom + c.top) / 2);
      d = `M${px} ${Math.round(p.bottom)}V${mid}H${cx}V${Math.round(c.top)}`;
    }
    let path = wirePaths.get(key);
    if (!path) {
      path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      wirePaths.set(key, path);
    }
    path.setAttribute('d', d);
    const flowing = Boolean(flows.get(childId));
    path.setAttribute('class', flowing ? 'wire is-flow' : 'wire');
    // lit wires are drawn last so they sit on top of the shared trunk
    if (flowing) svg.append(path);
    else svg.prepend(path);
  }
}

function lastEvent(match) {
  return state.agentEvents.find(match) || null;
}

function renderTree(now) {
  const live = state.backend === 'live';
  const st = state.jobStatus;
  const known = live && state.jobId && st && st !== 'missing';
  const running = known && (st === 'processing' || st === 'queued');
  const journalJob = state.journal && state.journal.job && state.journal.job.id === state.jobId ? state.journal.job : null;

  // right branch: openshorts
  for (const s of STAGES) {
    const g = state.stages[s.id];
    let view = g.state;
    let status;
    let meta = '';
    if (!known) {
      view = 'off';
      status = 'inconnu';
    } else if (g.state === 'wait') status = 'en attente';
    else if (g.state === 'active') {
      status = 'en cours';
      meta = fmtDur(now - g.startedAt);
    } else if (g.state === 'done') {
      status = 'terminé';
      const took = g.doneAt - g.startedAt;
      if (took >= 1000) meta = fmtDur(took);
    } else status = 'échec';
    setNode(s.id, { state: view, status, meta, detail: g.detail || s.about, flow: running && g.state === 'active' });
  }

  let jobView = 'off';
  let jobStatus = 'aucun job suivi';
  if (state.jobId) {
    if (!live) jobStatus = 'état inconnu';
    else if (!st) jobStatus = 'lecture';
    else {
      jobStatus = STATUS_LABEL[st] || st;
      if (st === 'processing' && state.firstLogAt) jobStatus += ` · ${fmtDur(now - state.firstLogAt)}`;
      jobView = running ? 'active' : st === 'completed' ? 'done' : st === 'missing' ? 'off' : 'error';
    }
  }
  setNode('job', {
    state: jobView,
    status: jobStatus,
    title: state.jobId ? `job ${state.jobId.slice(0, 8)}` : 'aucun job suivi',
    detail: journalJob ? String(journalJob.source_title || '') : '',
    flow: running,
  });

  setNode('openshorts', {
    state: live ? (running ? 'active' : 'ready') : state.backend === 'off' ? 'off' : 'idle',
    status: live ? 'en ligne · localhost:8000' : state.backend === 'off' ? 'injoignable' : 'connexion',
    detail: live
      ? running ? 'un job en cours de traitement' : st === 'missing' ? 'job suivi introuvable' : 'aucune activité connue pour ce job'
      : state.backend === 'off' ? "backend local non joignable depuis ce navigateur" : '',
    flow: running,
  });

  // left branch: agent > composio > apps
  const kits = toolkits();
  const kitIds = new Set(kits.map((k) => k.id));
  const fresh = (e) => Boolean(e) && now - e.t < FLOW_WINDOW_MS;
  const active = new Set(state.activity && Array.isArray(state.activity.active) ? state.activity.active : []);
  const recent = new Map(state.activity && Array.isArray(state.activity.recent) ? state.activity.recent.map((event) => [event.source, event.time]) : []);
  let composioFlow = false;
  let connected = 0;
  for (const k of kits) {
    const isOn = k.state === 'connected';
    if (isOn) connected += 1;
    const last = lastEvent((e) => e.src === k.id);
    const flow = active.has(k.id);
    composioFlow = composioFlow || flow;
    setNode(`app-${k.id}`, {
      state: flow ? 'active' : !isOn ? 'off' : state.activity ? 'ready' : 'idle',
      status: flow ? 'en cours' : !state.activity ? 'activité inconnue' : 'aucun appel en cours',
      meta: recent.has(k.id) ? `dernière activité ${fmtAgo(now - recent.get(k.id))}` : '',
      detail: String(k.role || ''),
      flow,
    });
  }

  const lastComposio = lastEvent((e) => e.src === 'composio' || kitIds.has(e.src));
  composioFlow = composioFlow || active.has('composio');
  setNode('composio', {
    state: composioFlow ? 'active' : state.activity ? 'ready' : 'idle',
    status: composioFlow ? 'en cours' : state.activity ? 'aucun appel en cours' : 'activité inconnue',
    detail: `${connected} app${connected > 1 ? 's' : ''} dans le journal`,
    flow: composioFlow,
  });

  const lastAny = state.agentEvents[0] || null;
  const renderModule = (item) => {
    const last = lastEvent((event) => event.src === item.id);
    const childFlow = item.children.map(renderModule).some(Boolean);
    const flow = active.has(item.id) || childFlow;
    setNode(`module-${item.id}`, {
      state: flow ? 'active' : item.state === 'connected' ? 'ready' : item.state === 'off' ? 'off' : 'idle',
      status: flow ? 'activité récente' : item.state === 'connected' ? 'connecté · journal' : item.state === 'off' ? 'hors ligne · journal' : 'état inconnu',
      detail: item.description,
      flow,
    });
    return flow;
  };
  const moduleFlow = extraModules().map(renderModule).some(Boolean);
  const agentFlow = active.has('agent') || composioFlow || moduleFlow;
  setNode('agent', {
    state: agentFlow ? 'active' : state.activity ? 'ready' : 'idle',
    status: agentFlow ? 'outil en cours' : state.activity ? 'aucun outil en cours' : 'activité inconnue',
    detail: 'pilote composio et openshorts depuis vs code',
    flow: agentFlow,
  });

  setNode('pc', {
    state: agentFlow || running ? 'active' : live ? 'ready' : 'idle',
    status: live ? 'en ligne' : 'état inconnu depuis ce navigateur',
    detail: "héberge l'agent et openshorts",
    flow: false,
  });

  const key = [...flows].map(([id, on]) => `${id}:${on ? 1 : 0}`).join('|');
  if (key !== lastWireKey) {
    lastWireKey = key;
    drawWires();
  }
}

/* ---------- header, job card, journal, clips ---------- */

function setChip(id, chipState, text) {
  const chip = $(id);
  chip.dataset.state = chipState;
  setText(chip.querySelector('.chip-text'), text);
}

function renderChips(now) {
  if (state.backend === 'live') setChip('chip-backend', 'live', 'openshorts · en direct');
  else if (state.backend === 'off') setChip('chip-backend', 'off', 'openshorts · injoignable');
  else setChip('chip-backend', 'wait', 'openshorts · connexion');

  if (state.journalOk === null) setChip('chip-journal', 'wait', 'journal agent · chargement');
  else if (!state.journalOk) setChip('chip-journal', 'off', 'journal agent · indisponible');
  else {
    const at = Date.parse(state.journal.updated_at);
    setChip('chip-journal', 'ok', Number.isFinite(at) ? `journal agent · maj ${fmtAgo(now - at)}` : 'journal agent · chargé');
  }
}

let jobSubSig = '';

function renderJob(now) {
  const live = state.backend === 'live';
  const st = state.jobStatus;
  const journalJob = state.journal && state.journal.job && state.journal.job.id === state.jobId ? state.journal.job : null;

  setText($('job-eyebrow'), state.jobId ? `job suivi · ${state.jobId.slice(0, 8)}` : 'job suivi');
  setText($('job-title'), !state.jobId ? 'aucun job suivi' : journalJob && journalJob.source_title ? String(journalJob.source_title) : `job ${state.jobId.slice(0, 8)}`);

  const hint = state.jobId && state.backend === 'off'
    ? 'backend openshorts injoignable depuis ce navigateur. ouvre cette page sur le pc mammouth pour le suivi en direct.'
    : st === 'missing' ? 'job introuvable : renseigne un identifiant de job existant.' : '';
  const channel = journalJob && journalJob.channel ? String(journalJob.channel) : '';
  const source = journalJob ? safeUrl(journalJob.source_url) : null;
  const sig = [hint, channel, source].join('|');
  if (sig !== jobSubSig) {
    jobSubSig = sig;
    const sub = $('job-sub');
    sub.replaceChildren();
    if (hint) sub.append(hint);
    else {
      if (channel) sub.append(`${channel}${source ? ' · ' : ''}`);
      if (source) {
        const a = el('a', null, 'vidéo source');
        a.href = source;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        sub.append(a);
      }
    }
  }

  const status = $('ro-status');
  const known = live && st;
  setText(status, known ? STATUS_LABEL[st] || st : '—');
  status.dataset.tone = !known ? '' : st === 'completed' ? 'ok' : st === 'processing' || st === 'queued' ? 'active' : 'error';

  const active = STAGES.filter((s) => state.stages[s.id] && state.stages[s.id].state === 'active').map((s) => s.title);
  setText($('ro-stage'), known && active.length ? active.join(' + ') : '—');

  const d = state.download || {};
  const hasDownloaded = known && d.downloaded != null;
  const hasTotal = hasDownloaded && d.total != null && d.total > 0;
  setText($('ro-download'), hasDownloaded ? (hasTotal ? `${fmtBytes(d.downloaded)} / ${fmtBytes(d.total)}` : fmtBytes(d.downloaded)) : '—');
  let ready = 0;
  for (const c of state.clips.values()) if (c.state === 'ready') ready += 1;
  const total = state.clipsTotal || (journalJob && num(journalJob.target_clips)) || null;
  const transcription = state.stages.transcribe;
  const progress = transcription && transcription.state === 'active' && state.transcriptionPercent != null
    ? `transcription ${Math.round(state.transcriptionPercent)}%`
    : state.stages.render && state.stages.render.state === 'active' && state.clipsTotal
      ? `clips ${Math.round(ready / state.clipsTotal * 100)}%`
      : state.stages.download && state.stages.download.state === 'active' && hasTotal && d.percent != null
        ? `téléchargement ${Math.round(d.percent)}%` : '—';
  setText($('ro-progress'), known ? progress : '—');

  let elapsed = '—';
  if (known && state.firstLogAt) {
    const end = st === 'processing' || st === 'queued' ? now : state.lastLogAt;
    if (end - state.firstLogAt >= 1000) elapsed = fmtDur(end - state.firstLogAt);
  }
  setText($('ro-elapsed'), elapsed);

  setText($('ro-clips'), known && st !== 'missing' ? `${ready}/${total || '—'}` : '—');
}

function renderFeed() {
  state.feedDirty = false;
  const items = [...state.agentEvents, ...state.humanFeed, ...(state.showRaw ? state.rawFeed : [])]
    .sort((a, b) => b.t - a.t || b.seq - a.seq)
    .slice(0, FEED_ROWS);
  const rows = items.map((it) => {
    const li = el('li', 'feed-row');
    li.dataset.level = it.level;
    li.dataset.raw = String(it.raw);
    const text = el('span', 'feed-text', it.text);
    if (it.url) {
      const a = el('a', null, 'ouvrir');
      a.href = it.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      text.append(a);
    }
    li.append(el('span', 'feed-time', fmtClock(it.t)), el('span', 'feed-src', SRC_LABEL[it.src] || it.src), text);
    return li;
  });
  $('feed').replaceChildren(...rows);
  $('feed-empty').hidden = rows.length > 0;
}

function renderClips() {
  state.clipsDirty = false;
  const journalJob = state.journal && state.journal.job && state.journal.job.id === state.jobId ? state.journal.job : null;
  const published = new Map();
  for (const p of journalJob && Array.isArray(journalJob.published) ? journalJob.published : []) {
    const url = safeUrl(p.url);
    if (url && Number.isInteger(p.clip)) published.set(p.clip, url);
  }
  const rows = [...state.clips.values()].sort((a, b) => a.n - b.n).map((c) => {
    const li = el('li', 'clip-row');
    const body = el('div');
    const meta = [];
    if (c.start != null && c.end != null) meta.push(`${fmtTc(c.start)} → ${fmtTc(c.end)}`, `${Math.round(c.end - c.start)} s`);
    if (c.score != null) meta.push(`score ${c.score}`);
    body.append(el('p', 'clip-title', c.title || `clip ${c.n}`), el('p', 'clip-meta', meta.join(' · ')));

    const side = el('div', 'clip-links');
    const pub = published.get(c.n);
    const badge = el('span', 'badge', pub ? 'publié' : c.state === 'ready' ? 'prêt' : c.state === 'failed' ? 'échec' : 'rendu');
    badge.dataset.tone = pub || c.state === 'ready' ? 'ok' : c.state === 'failed' ? 'error' : 'active';
    side.append(badge);
    for (const [label, href] of [['voir le clip', c.url], ['sur youtube', pub]]) {
      if (!href) continue;
      const a = el('a', null, label);
      a.href = href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      side.append(a);
    }
    li.append(el('span', 'clip-n', pad(c.n)), body, side);
    return li;
  });
  $('clips').replaceChildren(...rows);
  $('clips-empty').hidden = rows.length > 0;
}

function render() {
  const now = Date.now();
  renderTree(now);
}

/* ---------- start ---------- */

new ResizeObserver(drawWires).observe(treeEl);
if (document.fonts && document.fonts.ready) document.fonts.ready.then(drawWires);

resetPipeline();
syncTree();
render();
pollJournal().then(statusLoop);
activityLoop();
setInterval(pollJournal, JOURNAL_POLL_MS);
setInterval(render, 1000);
