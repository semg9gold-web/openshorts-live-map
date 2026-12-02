const nodeInfo = {
  pc: {
    title: 'PC Mammouth',
    details: 'Machine locale qui déclenche le job OpenShorts.',
    status: 'idle',
    edges: ['pc-open']
  },
  openshorts: {
    title: 'OpenShorts',
    details: 'Orchestration du process: transcription, clips, export.',
    status: 'running',
    edges: ['pc-open', 'open-comp']
  },
  composio: {
    title: 'Composio',
    details: 'Route active: accès YouTube + update Google Sheets.',
    status: 'live',
    edges: ['open-comp', 'comp-yt', 'comp-sheets']
  },
  youtube: {
    title: 'YouTube',
    details: 'Source vidéo détectée et analysée.',
    status: 'live',
    edges: ['comp-yt']
  },
  github: {
    title: 'GitHub',
    details: 'Repo connecté pour versionner les ajustements.',
    status: 'ok',
    edges: ['comp-gh']
  },
  sheets: {
    title: 'Google Sheets',
    details: 'Tracking des clips et statuts alimenté en continu.',
    status: 'ok',
    edges: ['comp-sheets']
  }
};

const titleEl = document.getElementById('title');
const statusEl = document.getElementById('status');
const detailsEl = document.getElementById('details');
const nodes = [...document.querySelectorAll('.node')];
const edges = [...document.querySelectorAll('.edge')];
const svg = document.querySelector('svg.map');

function paint(selected) {
  const info = nodeInfo[selected];
  if (!info) return;

  titleEl.textContent = info.title;
  statusEl.textContent = info.status;
  statusEl.className = 'status status-live';
  detailsEl.textContent = info.details;

  nodes.forEach((n) => n.classList.toggle('active', n.dataset.node === selected));
  edges.forEach((e) => e.classList.toggle('active', info.edges.includes(e.dataset.edge)));
}

nodes.forEach((n) => {
  n.addEventListener('click', () => paint(n.dataset.node));
});

function createBead(path, delayMs) {
  const bead = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
  bead.setAttribute('r', '5');
  bead.setAttribute('class', 'bead');
  svg.appendChild(bead);

  const len = path.getTotalLength();
  let t = 0;
  const speed = 0.0012 + Math.random() * 0.0007;
  const start = performance.now() + delayMs;

  function frame(now) {
    if (now < start) return requestAnimationFrame(frame);
    t = (t + speed) % 1;
    const p = path.getPointAtLength(len * t);
    bead.setAttribute('cx', p.x.toFixed(2));
    bead.setAttribute('cy', p.y.toFixed(2));
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

document.querySelectorAll('.edge').forEach((path, i) => {
  createBead(path, i * 280);
});

paint('composio');
