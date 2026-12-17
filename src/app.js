// Torcular Reader: a browser PDF reader on the torcular wasm engine.
//
// This file owns only the reader chrome (open, paging, zoom, find, outline,
// thumbnails).  The PDF itself is parsed and rasterised in the engine's worker
// (`src/worker.js` re-exports it), and the selectable text layer is the
// engine's own `text-layer.js`, so no page geometry is re-derived here.

import { buildTextLayer } from '../vendor/torcular-web/examples/text-layer.js';

const BASE_DPI = 96;
const MAX_CACHED_PAGES = 10;

const ui = {
  viewer: document.getElementById('viewer'),
  pages: document.getElementById('pages'),
  empty: document.getElementById('empty'),
  file: document.getElementById('file'),
  open: document.getElementById('open'),
  prev: document.getElementById('prev'),
  next: document.getElementById('next'),
  page: document.getElementById('page'),
  count: document.getElementById('count'),
  zoomIn: document.getElementById('zoom-in'),
  zoomOut: document.getElementById('zoom-out'),
  zoom: document.getElementById('zoom'),
  fit: document.getElementById('fit'),
  find: document.getElementById('find'),
  hits: document.getElementById('hits'),
  sidebar: document.getElementById('sidebar'),
  outline: document.getElementById('outline'),
  thumbs: document.getElementById('thumbs'),
  toggleOutline: document.getElementById('toggle-outline'),
  toggleThumbs: document.getElementById('toggle-thumbs'),
  saveForm: document.getElementById('save-form'),
  notes: document.getElementById('notes'),
  signatures: document.getElementById('signatures'),
  toggleNotes: document.getElementById('toggle-notes'),
  toggleSignatures: document.getElementById('toggle-signatures'),
  xfa: document.getElementById('xfa'),
  toggleXfa: document.getElementById('toggle-xfa'),
  inkToggle: document.getElementById('ink-toggle'),
  selectionMenu: document.getElementById('selection-menu'),
  redactToggle: document.getElementById('redact-toggle'),
  applyRedact: document.getElementById('apply-redact'),
  addNote: document.getElementById('add-note'),
  addBox: document.getElementById('add-box'),
  addCircle: document.getElementById('add-circle'),
  addLine: document.getElementById('add-line'),
  annotDialog: document.getElementById('annot-dialog'),
  annotForm: document.getElementById('annot-form'),
  annotTitle: document.getElementById('annot-title'),
  annotDelete: document.getElementById('annot-delete'),
  metaOpen: document.getElementById('meta-open'),
  metaDialog: document.getElementById('meta-dialog'),
  metaForm: document.getElementById('meta-form'),
  print: document.getElementById('print'),
  xfdfOut: document.getElementById('xfdf-out'),
  xfdfIn: document.getElementById('xfdf-in'),
  xfdfFile: document.getElementById('xfdf-file'),
  renderer: document.getElementById('renderer'),
  status: document.getElementById('status'),
  announce: document.getElementById('announce'),
};

const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
worker.addEventListener('error', (event) => {
  setStatus('worker error: ' + (event.message || 'failed to start'));
});
worker.addEventListener('messageerror', () => setStatus('worker message error'));

const state = {
  id: 0,
  pages: 0,
  zoom: 1.25,
  sizes: [],        // [width, height] in CSS px at zoom 1
  entries: [],      // per page: { el, canvas, textLayer, hitLayer, rendered, textBuilt }
  current: 1,
  hits: [],
  hitIndex: 0,
  observer: null,
  thumbnails: new Map(),
  outline: [],
  fields: [],
  assignments: new Map(),
  savedBytes: 0,
  pointSizes: [],
  file: null,
  editing: false,
  pendingSave: null,
  pendingXfdf: null,
  pendingAnnotate: null,
  reopenTo: 1,
  signatures: [],
  xfa: null,
  userMatrices: [],
  annotations: [],
  links: new Map(),
  saveKind: 'form',
  inkMode: false,
  inkStroke: null,
  redactMode: false,
  redactBoxes: new Map(),
  redactDrag: null,
  annotationTool: null,
  annotDrag: null,
  annotMove: null,
  textItems: new Map(),
  editTarget: null,
  createDraft: null,
  metadata: null,
  afterReloadStatus: null,
  annotPages: new Set(),
};

// ---------------------------------------------------------------- worker I/O

worker.addEventListener('message', (event) => {
  const message = event.data;
  switch (message.type) {
    case 'ready':
      onReady(message);
      break;
    case 'read':
      setStatus(message.total ? `${Math.round((message.loaded / message.total) * 100)}%` : '');
      break;
    case 'sizes':
      onSizes(message);
      break;
    case 'done':
      onRendered(message);
      break;
    case 'text':
      onPageText(message);
      break;
    case 'search':
      onHits(message.hits || []);
      break;
    case 'thumbnail':
      onThumbnail(message);
      break;
    case 'form-fields':
      onFormFields(message);
      break;
    case 'saved':
      onSaved(message);
      break;
    case 'links':
      onLinks(message);
      break;
    case 'annotations':
      onAnnotations(message);
      break;
    case 'signatures':
      if (message.id === state.id) {
        state.signatures = message.signatures || [];
        renderSignatures();
      }
      break;
    case 'page-matrices':
      if (message.id === state.id) {
        state.userMatrices = message.matrices || [];
      }
      break;
    case 'xfa':
      if (message.id === state.id) {
        state.xfa = {
          kind: message.kind || null,
          packets: message.packets || [],
          values: message.values || [],
          pageCount: message.pageCount ?? null,
        };
        renderXfa();
      }
      break;
    case 'xfdf':
      if (message.id === state.id) {
        state.lastXfdf = message.xml;
        downloadBlob(message.xml, 'form-data.xfdf', 'application/vnd.adobe.xfdf');
        setStatus('XFDF exported');
      }
      break;
    case 'error':
      setStatus(`error: ${message.message}`);
      console.error(message.message);
      break;
    default:
      break;
  }
});

function post(message, transfer = []) {
  worker.postMessage(message, transfer);
}

// --------------------------------------------------------------------- open

function openFile(file) {
  if (!file) {
    return;
  }
  const id = ++state.id;
  resetViewer();
  state.pages = 0;
  state.file = file;
  state.editing = false;
  state.pendingSave = null;
  ui.empty.hidden = true;
  setStatus('opening…');
  ui.renderer.textContent = '—';
  // Range loading keeps big files cheap; editing needs the whole file, so a
  // save reopens the same source without the range reader (see saveForm).
  post({ type: 'open-file', id, file, ranged: true });
}

function onReady(message) {
  if (message.id !== state.id) {
    return;
  }
  state.pages = message.pages;
  state.outline = message.outline || [];
  state.metadata = message.metadata || null;
  state.signatures = message.signatures || [];
  renderSignatures();
  // The range reader path does not verify signatures in its ready message;
  // ask explicitly so the panel is correct for ranged documents too.
  post({ type: 'signatures', id: state.id });
  post({ type: 'xfa', id: state.id });
  ui.count.textContent = String(message.pages);
  ui.page.max = String(message.pages);
  ui.page.value = '1';
  setStatus(state.afterReloadStatus || '');
  state.afterReloadStatus = null;
  buildOutline();
  post({ type: 'sizes', id: state.id, dpi: BASE_DPI });
  post({ type: 'form-fields', id: state.id });
  post({ type: 'page-matrices', id: state.id });
  focusPage(state.reopenTo || 1);
  if (state.pendingSave) {
    const assignments = state.pendingSave;
    state.pendingSave = null;
    post({ type: 'save', id: state.id, assignments, incremental: true });
  }
  if (state.pendingXfdf) {
    const xml = state.pendingXfdf;
    state.pendingXfdf = null;
    state.saveKind = 'xfdf';
    post({ type: 'xfdf-in', id: state.id, xml });
  }
  if (state.pendingAnnotate) {
    const message = state.pendingAnnotate;
    state.pendingAnnotate = null;
    state.saveKind = 'annotate';
    post({ ...message, id: state.id });
  }
}

function onSizes(message) {
  if (message.id !== state.id) {
    return;
  }
  state.sizes = message.sizes;
  state.pointSizes = message.sizes.map(([width, height]) => [
    (width * 72) / BASE_DPI,
    (height * 72) / BASE_DPI,
  ]);
  buildPages();
  buildFormOverlays();
  // Open at fit-width: the 125 % default cut the page on narrow windows,
  // which reads as missing content.
  fitWidth();
  observePages();
  focusPage(1);
}

// -------------------------------------------------------------------- layout

function resetViewer() {
  state.observer?.disconnect();
  state.observer = null;
  state.entries = [];
  state.hits = [];
  state.hitIndex = 0;
  state.links = new Map();
  state.annotations = [];
  state.editTarget = null;
  state.annotDrag = null;
  state.annotMove = null;
  state.textItems.clear();
  state.signatures = [];
  state.thumbnails.clear();
  ui.pages.replaceChildren();
  ui.hits.textContent = '';
  ui.thumbs.replaceChildren();
  ui.outline.replaceChildren();
}

function pageCssSize(index) {
  const [width, height] = state.sizes[index] || [612, 792];
  return [width * state.zoom, height * state.zoom];
}

function buildPages() {
  ui.pages.replaceChildren();
  state.entries = [];
  for (let index = 0; index < state.pages; index += 1) {
    const [width, height] = pageCssSize(index);
    const el = document.createElement('div');
    el.className = 'page';
    el.dataset.page = String(index + 1);
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    el.append(canvas);

    const textLayer = document.createElement('div');
    textLayer.className = 'text-layer';
    el.append(textLayer);

    const hitLayer = document.createElement('div');
    hitLayer.className = 'hit-layer';
    el.append(hitLayer);

    const annotLayer = document.createElement('div');
    annotLayer.className = 'annotation-layer';
    el.append(annotLayer);

    ui.pages.append(el);
    state.entries.push({
      el,
      canvas,
      textLayer,
      hitLayer,
      annotLayer,
      rendered: false,
      textBuilt: false,
      scrollSize: [width, height],
    });
  }
}

function observePages() {
  state.observer?.disconnect();
  state.observer = new IntersectionObserver(
    (records) => {
      for (const record of records) {
        if (!record.isIntersecting) {
          continue;
        }
        const index = Number(record.target.dataset.page) - 1;
        state.current = index + 1;
        ui.page.value = String(index + 1);
        markCurrentOutline();
        renderPage(index);
        prefetchNeighbours(index);
        fillThumbnail(index);
      }
    },
    { root: ui.viewer, rootMargin: '800px 0px' },
  );
  for (const entry of state.entries) {
    state.observer.observe(entry.el);
  }
}

function renderPage(index) {
  const entry = state.entries[index];
  if (!entry || entry.rendered) {
    return;
  }
  const ratio = window.devicePixelRatio || 1;
  const dpi = Math.round(BASE_DPI * state.zoom * ratio);
  const message = { type: 'render', id: state.id, page: index + 1, dpi };
  // ?renderer=webgpu|webgl|canvas2d pins the backend (diagnostics and the
  // engine demo share the same parameter).
  const pinned = new URLSearchParams(location.search).get('renderer');
  if (pinned) {
    message.renderer = pinned;
  }
  const transfer = [];
  if (!entry.offscreen) {
    // The worker owns the bitmap; transferring control keeps the DOM canvas
    // as the display surface.  A page is transferred exactly once and later
    // re-renders reuse the handle the worker kept.
    entry.offscreen = entry.canvas.transferControlToOffscreen();
    message.canvas = entry.offscreen;
    transfer.push(entry.offscreen);
  }
  post(message, transfer);
  entry.rendered = true;
}

function prefetchNeighbours(index) {
  for (const offset of [-1, 1]) {
    const neighbour = state.entries[index + offset];
    if (neighbour && !neighbour.rendered) {
      renderPage(index + offset);
    }
  }
  releaseFar(index);
}

function releaseFar(index) {
  const far = [];
  for (let page = 1; page <= state.pages; page += 1) {
    if (Math.abs(page - (index + 1)) > MAX_CACHED_PAGES) {
      far.push(page);
    }
  }
  if (far.length) {
    post({ type: 'release', id: state.id, pages: far });
  }
}

function onRendered(message) {
  if (message.id !== state.id) {
    return;
  }
  ui.renderer.textContent = message.renderer || '—';
  ui.renderer.dataset.renderer = message.renderer || '';
  const index = message.page - 1;
  const entry = state.entries[index];
  if (!entry) {
    return;
  }
  if (!entry.textBuilt) {
    entry.textBuilt = true;
    post({ type: 'text', id: state.id, page: message.page });
    post({ type: 'links', id: state.id, page: message.page });
    post({ type: 'annotations', id: state.id, page: message.page });
  }
  paintHits(index);
}

// ---------------------------------------------------------------- text layer

/// Rebuild a page's text layer from the cached item list, so zooming does not
/// re-run text extraction in the worker.
function rebuildTextLayer(index) {
  const entry = state.entries[index];
  const cached = state.textItems.get(index + 1);
  if (!entry || !cached) {
    return false;
  }
  entry.textLayer.replaceChildren();
  if (cached.items.length) {
    buildTextLayer(entry.textLayer, entry.canvas, cached.items, cached.width, cached.height);
  }
  entry.textBuilt = true;
  return true;
}

function onPageText(message) {
  if (message.id !== state.id) {
    return;
  }
  const entry = state.entries[message.page - 1];
  if (!entry) {
    return;
  }
  state.textItems.set(message.page, {
    items: message.items || [],
    width: message.width,
    height: message.height,
  });
  rebuildTextLayer(message.page - 1);
  paintHits(message.page - 1);
}

// --------------------------------------------------------------------- find

let findTimer = null;
ui.find.addEventListener('input', () => {
  clearTimeout(findTimer);
  findTimer = setTimeout(() => {
    const query = ui.find.value.trim();
    if (!query || !state.pages) {
      onHits([]);
      return;
    }
    post({ type: 'search', id: state.id, query });
  }, 180);
});

ui.find.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    jumpToHit(state.hitIndex + (event.shiftKey ? -1 : 1));
  }
});

function onHits(hits) {
  state.hits = hits;
  state.hitIndex = 0;
  ui.hits.textContent = hits.length ? `${hits.length} hit${hits.length === 1 ? '' : 's'}` : '';
  for (let index = 0; index < state.entries.length; index += 1) {
    paintHits(index);
  }
  if (hits.length) {
    jumpToHit(0);
  }
}

function jumpToHit(index) {
  if (!state.hits.length) {
    return;
  }
  state.hitIndex = (index + state.hits.length) % state.hits.length;
  const hit = state.hits[state.hitIndex];
  focusPage(hit.page);
  ui.hits.textContent = `${state.hitIndex + 1}/${state.hits.length}`;
}

function paintHits(index) {
  const entry = state.entries[index];
  if (!entry) {
    return;
  }
  entry.hitLayer.replaceChildren();
  const pageHits = state.hits.filter((hit) => hit.page === index + 1);
  if (!pageHits.length) {
    return;
  }
  const [cssWidth, cssHeight] = pageCssSize(index);
  const [ptWidth, ptHeight] = state.sizes[index] || [cssWidth, cssHeight];
  const scaleX = cssWidth / ptWidth;
  const scaleY = cssHeight / ptHeight;
  for (const hit of pageHits) {
    const box = document.createElement('div');
    box.className = 'hit';
    box.style.left = `${hit.left * scaleX}px`;
    box.style.top = `${hit.top * scaleY}px`;
    box.style.width = `${Math.max(2, hit.width * scaleX)}px`;
    box.style.height = `${Math.max(2, hit.height * scaleY)}px`;
    entry.hitLayer.append(box);
  }
}

// --------------------------------------------------------------------- links

function onLinks(message) {
  if (message.id !== state.id) {
    return;
  }
  const index = message.page - 1;
  state.links.set(index, message.links || []);
  paintLinks(index);
}

function paintLinks(index) {
  const entry = state.entries[index];
  if (!entry) {
    return;
  }
  if (!entry.linkLayer) {
    entry.linkLayer = document.createElement('div');
    entry.linkLayer.className = 'link-layer';
    entry.el.append(entry.linkLayer);
  }
  entry.linkLayer.replaceChildren();
  const links = state.links.get(index) || [];
  if (!links.length) {
    return;
  }
  const scale = (BASE_DPI / 72) * state.zoom;
  for (const link of links) {
    const target = link.target || {};
    const anchor = document.createElement('a');
    anchor.className = 'link';
    anchor.href = target.uri || '#';
    anchor.style.left = `${link.left * scale}px`;
    anchor.style.top = `${link.top * scale}px`;
    anchor.style.width = `${Math.max(2, link.width * scale)}px`;
    anchor.style.height = `${Math.max(2, link.height * scale)}px`;
    anchor.title = target.uri || (target.kind === 'page' ? `Page ${target.page}` : 'link');
    anchor.addEventListener('click', (event) => {
      event.preventDefault();
      if (target.kind === 'uri' && target.uri) {
        window.open(target.uri, '_blank', 'noopener');
      } else if (target.kind === 'page' && target.page) {
        focusPage(target.page);
      }
    });
    entry.linkLayer.append(anchor);
  }
}

// --------------------------------------------------------------- annotations

function onAnnotations(message) {
  if (message.id !== state.id) {
    return;
  }
  // The engine is the source of truth for a page: replace that page's entries
  // so a delete or move is reflected, then repaint only that page.
  state.annotations = state.annotations.filter((item) => item.page !== message.page);
  for (const annotation of message.annotations || []) {
    state.annotations.push({ ...annotation, page: message.page });
  }
  paintAnnotations(message.page - 1);
  renderAnnotations();
}

function renderAnnotations() {
  ui.notes.replaceChildren();
  if (!state.annotations.length) {
    ui.notes.innerHTML = '<p class="muted">No annotations in this document.</p>';
    return;
  }
  for (const annotation of state.annotations) {
    const button = document.createElement('button');
    button.className = 'row';
    const label = annotation.contents?.trim() || annotation.subtype || 'annotation';
    button.textContent = `${label}  ·  p.${annotation.page}`;
    button.title = annotation.subtype || '';
    button.addEventListener('click', () => focusPage(annotation.page));
    ui.notes.append(button);
  }
}

// ---------------------------------------------------------------- signatures

function renderSignatures() {
  ui.signatures.replaceChildren();
  if (!state.signatures.length) {
    ui.signatures.innerHTML = '<p class="muted">No signatures in this document.</p>';
    return;
  }
  for (const signature of state.signatures) {
    const row = document.createElement('div');
    row.className = 'row static';
    const status = signature.verified
      ? `verified${signature.trusted ? ' · trusted' : ''}`
      : `${signature.status || 'not verified'}`;
    row.innerHTML = '';
    const title = document.createElement('strong');
    title.textContent = signature.name || 'signature';
    const detail = document.createElement('span');
    detail.className = 'muted';
    detail.textContent = `${signature.signerName || signature.signerSubject || 'unknown signer'} · ${status}`;
    row.append(title, document.createElement('br'), detail);
    ui.signatures.append(row);
  }
}
// ----------------------------------------------------------------- annotate

// Display-space points are what the engine's annotations()/links()/widgets
// already report, so the reader converts from CSS pixels only once: the
// page's point size divided by its CSS size (uniform, rotation already baked
// into the page box).
function displayPoint(pageIndex, clientX, clientY) {
  const entry = state.entries[pageIndex];
  const rect = entry.el.getBoundingClientRect();
  const [pointWidth, pointHeight] = state.pointSizes[pageIndex] || [612, 792];
  const x = ((clientX - rect.left) / rect.width) * pointWidth;
  const y = ((clientY - rect.top) / rect.height) * pointHeight;
  return [x, y];
}

/// Every annotation edit needs the full bytes; the range reader cannot save.
function sendEdit(message, kind) {
  if (!state.editing) {
    state.pendingAnnotate = message;
    state.saveKind = kind;
    state.reopenTo = state.current;
    state.editing = true;
    setStatus('reloading for editing…');
    post({ type: 'open-file', id: state.id, file: state.file, ranged: false, editing: true });
    return;
  }
  state.saveKind = kind;
  post({ ...message, id: state.id });
}

function sendAnnotate(message) {
  setStatus('adding annotation…');
  sendEdit(message, 'annotate');
}

// ------------------------------------------------------------- text markup

function selectedRectsByPage() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) {
    return new Map();
  }
  const range = selection.getRangeAt(0);
  const rectsByPage = new Map();
  for (const entry of state.entries) {
    const pageIndex = Number(entry.el.dataset.page) - 1;
    const pageRect = entry.el.getBoundingClientRect();
    for (const client of range.getClientRects()) {
      const left = Math.max(client.left, pageRect.left);
      const top = Math.max(client.top, pageRect.top);
      const right = Math.min(client.right, pageRect.right);
      const bottom = Math.min(client.bottom, pageRect.bottom);
      if (right - left < 1 || bottom - top < 1) {
        continue;
      }
      const [x0, y0] = displayPoint(pageIndex, left, top);
      const [x1, y1] = displayPoint(pageIndex, right, bottom);
      const list = rectsByPage.get(pageIndex) || [];
      list.push([x0, y0, x1 - x0, y1 - y0]);
      rectsByPage.set(pageIndex, list);
    }
  }
  return rectsByPage;
}

const MARKUP_STYLE = {
  highlight: { color: [1, 0.85, 0], opacity: 0.4 },
  underline: { color: [0.86, 0.15, 0.15], opacity: 1 },
  strikeout: { color: [0.86, 0.15, 0.15], opacity: 1 },
  squiggly: { color: [0.86, 0.15, 0.15], opacity: 1 },
};

function applyMarkup(subtype) {
  const rectsByPage = selectedRectsByPage();
  if (!rectsByPage.size) {
    setStatus('select text first');
    return;
  }
  const [pageIndex, rects] = [...rectsByPage.entries()][0];
  const style = MARKUP_STYLE[subtype] || MARKUP_STYLE.highlight;
  hideSelectionMenu();
  sendAnnotate({
    type: 'markup',
    page: pageIndex + 1,
    subtype,
    rects,
    color: style.color,
    opacity: style.opacity,
    contents: '',
    incremental: true,
  });
  window.getSelection()?.removeAllRanges();
}

function hideSelectionMenu() {
  ui.selectionMenu.hidden = true;
}

function showSelectionMenu() {
  const selection = window.getSelection();
  if (state.inkMode || state.redactMode || !selection || selection.isCollapsed) {
    hideSelectionMenu();
    return;
  }
  if (!selection.toString().trim()) {
    hideSelectionMenu();
    return;
  }
  const rect = selection.getRangeAt(0).getBoundingClientRect();
  if (!rect.width && !rect.height) {
    hideSelectionMenu();
    return;
  }
  ui.selectionMenu.hidden = false;
  ui.selectionMenu.style.left = `${Math.max(8, Math.min(window.innerWidth - 260, rect.left + rect.width / 2 - 120))}px`;
  ui.selectionMenu.style.top = `${Math.max(8, rect.top - 40)}px`;
}

document.addEventListener('mouseup', () => setTimeout(showSelectionMenu, 0));
document.addEventListener('selectionchange', () => setTimeout(showSelectionMenu, 0));
ui.selectionMenu.addEventListener('click', (event) => {
  const copy = event.target.closest('button[data-copy]');
  if (copy) {
    event.preventDefault();
    const text = window.getSelection()?.toString() || '';
    hideSelectionMenu();
    if (text.trim()) {
      navigator.clipboard?.writeText(text).then(
        () => setStatus('copied selection'),
        () => setStatus('clipboard unavailable'),
      );
    }
    return;
  }
  const button = event.target.closest('button[data-mark]');
  if (!button) {
    return;
  }
  event.preventDefault();
  applyMarkup(button.dataset.mark);
});

// --------------------------------------------------------------------- ink

function setInkMode(on) {
  state.inkMode = on;
  ui.inkToggle.setAttribute('aria-pressed', String(on));
  ui.viewer.classList.toggle('ink-mode', on);
  if (on) {
    setRedactMode(false);
    hideSelectionMenu();
  }
}

ui.inkToggle.addEventListener('click', () => setInkMode(!state.inkMode));

ui.viewer.addEventListener('pointerdown', (event) => {
  if (!state.inkMode || !state.pages || event.button !== 0) {
    return;
  }
  const pageEl = event.target.closest?.('.page');
  if (!pageEl) {
    return;
  }
  event.preventDefault();
  const pageIndex = Number(pageEl.dataset.page) - 1;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('ink-preview');
  pageEl.append(svg);
  state.inkStroke = { pageIndex, points: [displayPoint(pageIndex, event.clientX, event.clientY)], svg };
  ui.viewer.setPointerCapture?.(event.pointerId);
});

ui.viewer.addEventListener('pointermove', (event) => {
  if (!state.inkStroke) {
    return;
  }
  const { pageIndex, points, svg } = state.inkStroke;
  points.push(displayPoint(pageIndex, event.clientX, event.clientY));
  const [pointWidth, pointHeight] = state.pointSizes[pageIndex] || [612, 792];
  svg.setAttribute('viewBox', `0 0 ${pointWidth} ${pointHeight}`);
  svg.replaceChildren();
  const polyline = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
  polyline.setAttribute('points', points.map(([x, y]) => `${x},${y}`).join(' '));
  polyline.setAttribute('fill', 'none');
  polyline.setAttribute('stroke', '#dc2626');
  polyline.setAttribute('stroke-width', '2');
  polyline.setAttribute('stroke-linecap', 'round');
  svg.append(polyline);
});

ui.viewer.addEventListener('pointerup', () => {
  if (!state.inkStroke) {
    return;
  }
  const { pageIndex, points, svg } = state.inkStroke;
  state.inkStroke = null;
  svg.remove();
  if (points.length < 2) {
    return;
  }
  sendAnnotate({
    type: 'ink',
    page: pageIndex + 1,
    strokes: [points],
    color: [0.86, 0.15, 0.15],
    borderWidth: 2,
    incremental: true,
  });
});

// --------------------------------------------------------------- redaction

function setRedactMode(on) {
  state.redactMode = on;
  ui.redactToggle.setAttribute('aria-pressed', String(on));
  ui.applyRedact.hidden = !on;
  ui.viewer.classList.toggle('redact-mode', on);
  if (on) {
    setInkMode(false);
    hideSelectionMenu();
  } else {
    state.redactBoxes.clear();
    for (const entry of state.entries) {
      entry.redactLayer?.replaceChildren();
    }
  }
}

ui.redactToggle.addEventListener('click', () => setRedactMode(!state.redactMode));

function redactLayer(pageIndex) {
  const entry = state.entries[pageIndex];
  if (!entry) {
    return null;
  }
  if (!entry.redactLayer) {
    entry.redactLayer = document.createElement('div');
    entry.redactLayer.className = 'redact-layer';
    entry.el.append(entry.redactLayer);
  }
  return entry.redactLayer;
}

function paintRedactionBoxes(pageIndex) {
  const layer = redactLayer(pageIndex);
  if (!layer) {
    return;
  }
  layer.replaceChildren();
  const [pointWidth, pointHeight] = state.pointSizes[pageIndex] || [612, 792];
  const [cssWidth, cssHeight] = pageCssSize(pageIndex);
  const scaleX = cssWidth / pointWidth;
  const scaleY = cssHeight / pointHeight;
  for (const [x, y, width, height] of state.redactBoxes.get(pageIndex) || []) {
    const box = document.createElement('div');
    box.className = 'redact-box';
    box.style.left = `${x * scaleX}px`;
    box.style.top = `${y * scaleY}px`;
    box.style.width = `${width * scaleX}px`;
    box.style.height = `${height * scaleY}px`;
    layer.append(box);
  }
}

ui.viewer.addEventListener('pointerdown', (event) => {
  if (!state.redactMode || !state.pages || event.button !== 0) {
    return;
  }
  const pageEl = event.target.closest?.('.page');
  if (!pageEl) {
    return;
  }
  event.preventDefault();
  const pageIndex = Number(pageEl.dataset.page) - 1;
  const [x, y] = displayPoint(pageIndex, event.clientX, event.clientY);
  state.redactDrag = { pageIndex, start: [x, y] };
  ui.viewer.setPointerCapture?.(event.pointerId);
});

ui.viewer.addEventListener('pointermove', (event) => {
  if (!state.redactDrag) {
    return;
  }
  const { pageIndex, start } = state.redactDrag;
  const [x, y] = displayPoint(pageIndex, event.clientX, event.clientY);
  const list = state.redactBoxes.get(pageIndex) || [];
  list.length = 0;
  list.push([
    Math.min(start[0], x),
    Math.min(start[1], y),
    Math.abs(x - start[0]),
    Math.abs(y - start[1]),
  ]);
  state.redactBoxes.set(pageIndex, list);
  paintRedactionBoxes(pageIndex);
});

ui.viewer.addEventListener('pointerup', () => {
  if (!state.redactDrag) {
    return;
  }
  const { pageIndex } = state.redactDrag;
  state.redactDrag = null;
  const list = state.redactBoxes.get(pageIndex) || [];
  if (list.length && (list[list.length - 1][2] < 2 || list[list.length - 1][3] < 2)) {
    list.pop();
    paintRedactionBoxes(pageIndex);
  }
});

ui.applyRedact.addEventListener('click', () => {
  const rows = [];
  for (const [pageIndex, boxes] of state.redactBoxes) {
    const [, pageHeight] = state.pointSizes[pageIndex] || [612, 792];
    for (const [x, y, width, height] of boxes) {
      // Display space is top-left; the engine wants PDF user space.
      rows.push([pageIndex + 1, x, pageHeight - (y + height), x + width, pageHeight - y]);
    }
  }
  if (!rows.length) {
    setStatus('draw a redaction box first');
    return;
  }
  sendEdit({ type: 'redact', regions: rows, fromAnnotations: false, incremental: false }, 'redact');
  setStatus('applying redactions…');
});

// ---------------------------------------------------------------- metadata

function openMetadata() {
  const form = ui.metaForm;
  const meta = state.metadata || {};
  for (const key of ['title', 'author', 'subject', 'keywords', 'creator', 'producer']) {
    form.elements[key].value = meta[key] || '';
  }
  ui.metaDialog.showModal();
}

function saveMetadata() {
  const form = ui.metaForm;
  const edits = {};
  for (const key of ['title', 'author', 'subject', 'keywords', 'creator', 'producer']) {
    const value = form.elements[key].value.trim();
    if (value) {
      edits[key] = value;
    }
  }
  ui.metaDialog.close();
  if (!Object.keys(edits).length) {
    setStatus('no changes');
    return;
  }
  sendEdit({ type: 'metadata-set', edits, syncXmp: true, incremental: true }, 'metadata');
  setStatus('saving properties…');
}

ui.metaOpen.addEventListener('click', openMetadata);
ui.metaForm.addEventListener('submit', (event) => {
  if (event.submitter?.value !== 'save') {
    return;
  }
  event.preventDefault();
  saveMetadata();
});
// ---------------------------------------------------------------------- XFDF

function requestXfdf() {
  if (!state.pages) {
    return;
  }
  post({ type: 'xfdf-out', id: state.id });
}

function importXfdf(xml) {
  if (!state.pages || !xml) {
    return;
  }
  if (!state.editing) {
    // Same rule as saving: the range reader cannot edit, so reopen with the
    // full bytes and replay the import once the document is ready.
    state.reopenTo = state.current;
    state.editing = true;
    state.pendingXfdf = xml;
    setStatus('reloading for editing…');
    post({ type: 'open-file', id: state.id, file: state.file, ranged: false, editing: true });
    return;
  }
  setStatus('importing XFDF…');
  post({ type: 'xfdf-in', id: state.id, xml });
}

function downloadBlob(data, name, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
// --------------------------------------------------------------------- forms

function onFormFields(message) {
  if (message.id !== state.id) {
    return;
  }
  state.fields = message.fields || [];
  buildFormOverlays();
}

function buildFormOverlays() {
  for (const entry of state.entries) {
    entry.formLayer?.replaceChildren();
  }
  if (!state.fields.length) {
    return;
  }
  for (const field of state.fields) {
    const nodes = field.widgets?.length
      ? field.widgets
      : field.rect
        ? [{ rect: field.rect, page: 1, onState: null, currentState: null }]
        : [];
    for (const widget of nodes) {
      const index = (widget.page || 1) - 1;
      const entry = state.entries[index];
      if (!entry) {
        continue;
      }
      if (!entry.formLayer) {
        entry.formLayer = document.createElement('div');
        entry.formLayer.className = 'form-layer';
        entry.el.append(entry.formLayer);
      }
      const node = makeWidget(field, widget, index);
      if (node) {
        entry.formLayer.append(node);
      }
    }
  }
}

function widgetKind(field) {
  const type = (field.fieldType || '').toLowerCase();
  if (type.includes('signature')) {
    return 'signature';
  }
  if (type.includes('button') || type.includes('check') || type.includes('radio')) {
    return 'button';
  }
  if (type.includes('choice') || type.includes('combo') || type.includes('list')) {
    return 'choice';
  }
  return 'text';
}

/// The widget box in display space (points, top-left origin).  The engine
/// sends `displayRect` for a placed widget; fall back to converting the
/// user-space `left/bottom/right/top` rect when it is absent.
function displayBox(widget, field, pageHeight) {
  if (widget.displayRect) {
    const { left, top, width, height } = widget.displayRect;
    return [left, top, width, height];
  }
  const rect = widget.rect || field.rect;
  if (!rect) {
    return [0, 0, 0, 0];
  }
  if (Array.isArray(rect)) {
    return [rect[0], pageHeight - rect[3], rect[2] - rect[0], rect[3] - rect[1]];
  }
  return [rect.left, pageHeight - rect.top, rect.right - rect.left, rect.top - rect.bottom];
}

function makeWidget(field, widget, pageIndex) {
  const kind = widgetKind(field);
  if (kind === 'signature') {
    return null;
  }
  const [, pageHeight] = state.pointSizes[pageIndex] || [612, 792];
  const [left, top, width, height] = displayBox(widget, field, pageHeight);
  const scale = (BASE_DPI / 72) * state.zoom;

  let node;
  if (kind === 'choice') {
    node = document.createElement('select');
    const labels = field.optionLabels?.length ? field.optionLabels : field.options || [];
    const values = field.options?.length ? field.options : labels;
    labels.forEach((label, index) => {
      const option = document.createElement('option');
      option.value = values[index] ?? label;
      option.textContent = label;
      node.append(option);
    });
    const selected = field.selectedIndices?.[0];
    if (typeof selected === 'number' && selected >= 0) {
      node.selectedIndex = selected;
    } else if (field.value) {
      node.value = field.value;
    }
  } else if (kind === 'button') {
    const isCheckbox = (widget.onState || '').trim() !== '' && !(field.fieldType || '').toLowerCase().includes('radio');
    node = document.createElement('input');
    node.type = isCheckbox ? 'checkbox' : 'radio';
    node.name = field.name;
    const onState = (widget.onState || '').trim();
    const current = (widget.currentState || '').trim();
    node.checked = !!onState && onState === current;
    node.dataset.onState = onState;
    if (!isCheckbox) {
      node.dataset.radio === undefined;
      node.value = onState;
    }
  } else {
    node = document.createElement('input');
    node.type = 'text';
    node.value = field.value ?? '';
    if (field.maxLen) {
      node.maxLength = field.maxLen;
    }
  }

  node.classList.add('widget');
  if (field.readOnly) {
    node.disabled = true;
  }
  node.style.left = `${left * scale}px`;
  node.style.top = `${top * scale}px`;
  node.style.width = `${Math.max(4, width * scale)}px`;
  node.style.height = `${Math.max(4, height * scale)}px`;
  node.title = field.name;

  node.addEventListener('change', () => {
    commitAssignment(field, node);
  });
  node.addEventListener('blur', () => {
    commitAssignment(field, node);
  });
  return node;
}

function commitAssignment(field, node) {
  let value;
  if (node.type === 'checkbox' || node.type === 'radio') {
    value = node.checked ? node.dataset.onState || node.value : 'Off';
  } else {
    value = node.value;
  }
  state.assignments.set(field.name, value);
  setStatus(`${state.assignments.size} change${state.assignments.size === 1 ? '' : 's'}`);
}

function saveForm() {
  if (!state.pages) {
    return;
  }
  const assignments = [...state.assignments.entries()].map(([name, value]) => ({ name, value }));
  if (!assignments.length) {
    setStatus('nothing to save');
    return;
  }
  if (!state.editing) {
    // The engine refuses to save a document opened through the range reader;
    // reopen the same file with the full bytes, then replay the edits.
    state.reopenTo = state.current;
    state.editing = true;
    state.pendingSave = assignments;
    setStatus('reloading for editing…');
    post({ type: 'open-file', id: state.id, file: state.file, ranged: false, editing: true });
    return;
  }
  setStatus('saving…');
  post({ type: 'save', id: state.id, assignments, incremental: true });
}

/// Re-request the annotations of the pages an `annotate-spec` touched.  The
/// viewer keeps its pages, scroll position, zoom and text layers; only the
/// annotation overlay and the sidebar list are rebuilt from the engine state.
function refreshAnnotatedPages() {
  const pages = state.annotPages.size ? [...state.annotPages] : [state.current];
  state.annotPages = new Set();
  for (const page of pages) {
    if (page >= 1 && page <= state.pages) {
      post({ type: 'annotations', id: state.id, page });
    }
  }
}

function onSaved(message) {
  state.lastBytes = message.bytes || null;
  state.savedBytes = message.bytes?.byteLength || 0;
  setStatus(`saved ${Math.round(state.savedBytes / 1024)} KB`);
  if (!message.bytes) {
    return;
  }
  if (state.saveKind === 'annotate') {
    // An annotation edit does not change the page raster or the pages
    // themselves: swapping the whole document made the reader jump back to
    // the top (the "page refreshed" report).  The worker already keeps the
    // edited bytes, so only the overlay needs a refresh.
    setStatus(`annotation saved ${Math.round(state.savedBytes / 1024)} KB`);
    refreshAnnotatedPages();
    return;
  }
  if (state.saveKind === 'redact' || state.saveKind === 'metadata') {
    // The engine returns new bytes; reload the viewer from them so the edit
    // is painted and the document stays editable.
    if (message.report) {
      const report = message.report;
      state.afterReloadStatus = `redacted: ${report.operationsRemoved} ops, ${report.annotationsRemoved} annots, ${report.objectsRemoved} objects`;
    } else {
      state.afterReloadStatus = `saved ${Math.round(state.savedBytes / 1024)} KB`;
    }
    reopenBytes(message.bytes);
    return;
  }
  const blob = new Blob([message.bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'filled.pdf';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

/// Reopen the document from bytes the engine just produced (after an
/// annotation was added), keeping the current page and editing rights.
function reopenBytes(bytes) {
  const copy = bytes.slice ? bytes.slice() : new Uint8Array(bytes).slice();
  state.lastBytes = copy;
  // The bytes carry a new document: drop the previous annotation/link/outline
  // state so stale entries neither duplicate nor linger after a delete.
  resetViewer();
  state.pages = 0;
  state.saveKind = 'form';
  const file = new File([copy], 'edited.pdf', { type: 'application/pdf' });
  state.file = file;
  state.reopenTo = state.current;
  state.pendingSave = null;
  state.pendingXfdf = null;
  state.pendingAnnotate = null;
  state.editing = true;
  post({ type: 'open-file', id: state.id, file, ranged: false, editing: true });
}
// ------------------------------------------------------------------ outline

function buildOutline() {
  ui.outline.replaceChildren();
  const rows = [];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      rows.push({ node, depth });
      if (node.children?.length) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(state.outline, 0);
  if (!rows.length) {
    ui.outline.innerHTML = '<p class="muted">This document has no outline.</p>';
    return;
  }
  for (const { node, depth } of rows) {
    const button = document.createElement('button');
    button.className = 'row';
    button.style.paddingLeft = `${6 + depth * 14}px`;
    button.textContent = node.title || '(untitled)';
    if (node.page) {
      button.dataset.page = String(node.page);
      button.addEventListener('click', () => focusPage(node.page));
    } else {
      button.disabled = true;
    }
    ui.outline.append(button);
  }
  markCurrentOutline();
}

function markCurrentOutline() {
  for (const row of ui.outline.querySelectorAll('.row')) {
    row.classList.toggle('current', Number(row.dataset.page) === state.current);
    if (Number(row.dataset.page) === state.current) {
      row.setAttribute('aria-current', 'page');
    } else {
      row.removeAttribute('aria-current');
    }
  }
  for (const thumb of ui.thumbs.querySelectorAll('button')) {
    thumb.classList.toggle('current', Number(thumb.dataset.page) === state.current);
    if (Number(thumb.dataset.page) === state.current) {
      thumb.setAttribute('aria-current', 'page');
    } else {
      thumb.removeAttribute('aria-current');
    }
  }
}

// --------------------------------------------------------------- thumbnails

function fillThumbnail(index) {
  if (!ui.thumbs.hidden === false && !state.thumbnails.has(index + 1)) {
    // Only fetch while the Pages panel is open.
  }
  if (ui.thumbs.hidden) {
    return;
  }
  const page = index + 1;
  if (state.thumbnails.has(page)) {
    return;
  }
  state.thumbnails.set(page, null);
  post({ type: 'thumbnail', id: state.id, page, width: 120 });
}

function onThumbnail(message) {
  if (message.id !== state.id) {
    return;
  }
  const button = document.createElement('button');
  button.dataset.page = String(message.page);
  button.title = `Page ${message.page}`;
  button.setAttribute('aria-label', `Page ${message.page}`);
  const canvas = document.createElement('canvas');
  canvas.width = message.width;
  canvas.height = message.height;
  const context = canvas.getContext('2d');
  context.putImageData(
    new ImageData(new Uint8ClampedArray(message.data), message.width, message.height),
    0,
    0,
  );
  button.append(canvas);
  button.addEventListener('click', () => focusPage(message.page));
  ui.thumbs.append(button);
  button.classList.toggle('current', Number(message.page) === state.current);
  if (Number(message.page) === state.current) {
    button.setAttribute('aria-current', 'page');
  } else {
    button.removeAttribute('aria-current');
  }
}

// --------------------------------------------------------------- navigation

function focusPage(page) {
  if (!state.pages) {
    return;
  }
  const target = Math.min(Math.max(1, page), state.pages);
  const entry = state.entries[target - 1];
  if (entry) {
    entry.el.scrollIntoView({ block: 'start', behavior: 'auto' });
  }
  state.current = target;
  ui.page.value = String(target);
  markCurrentOutline();
  announce(`Page ${target} of ${state.pages}`);
}

function setZoom(zoom) {
  const next = Math.min(6, Math.max(0.25, zoom));
  if (Math.abs(next - state.zoom) < 0.001) {
    return;
  }
  const anchor = state.current;
  state.zoom = next;
  ui.zoom.textContent = `${Math.round(next * 100)}%`;
  resetPageCanvases();
  for (const entry of state.entries) {
    const index = Number(entry.el.dataset.page) - 1;
    const [width, height] = pageCssSize(index);
    entry.el.style.width = `${width}px`;
    entry.el.style.height = `${height}px`;
    // The canvas bitmap belongs to the worker's OffscreenCanvas after the
    // first transfer, so only the CSS box changes here.
    if (!rebuildTextLayer(index)) {
      entry.textBuilt = false;
    }
    paintLinks(index);
    paintRedactionBoxes(index);
    paintAnnotations(index);
  }
  buildFormOverlays();
  focusPage(anchor);
}

function resetPageCanvases() {
  // The worker owns an OffscreenCanvas per page once rendered; releasing the
  // pages drops those handles so the next render can transfer a fresh canvas.
  const pages = [];
  for (let page = 1; page <= state.pages; page += 1) {
    pages.push(page);
  }
  if (pages.length) {
    post({ type: 'release', id: state.id, pages });
  }
  for (const entry of state.entries) {
    entry.rendered = false;
    entry.textLayer.replaceChildren();
  }
}

function fitWidth() {
  const index = Math.max(0, state.current - 1);
  const [width] = state.sizes[index] || [612, 792];
  const available = ui.viewer.clientWidth - 48;
  if (width > 0 && available > 0) {
    setZoom(available / width);
  }
}

// ----------------------------------------------------------------- controls

ui.open.addEventListener('click', () => ui.file.click());
ui.file.addEventListener('change', () => {
  openFile(ui.file.files?.[0]);
  ui.file.value = '';
});
ui.prev.addEventListener('click', () => focusPage(state.current - 1));
ui.next.addEventListener('click', () => focusPage(state.current + 1));
ui.page.addEventListener('change', () => focusPage(Number(ui.page.value) || 1));
ui.zoomIn.addEventListener('click', () => setZoom(state.zoom * 1.25));
ui.zoomOut.addEventListener('click', () => setZoom(state.zoom / 1.25));
ui.fit.addEventListener('click', fitWidth);
ui.saveForm.addEventListener('click', saveForm);
ui.print.addEventListener('click', () => window.print());
ui.xfdfOut.addEventListener('click', requestXfdf);
ui.xfdfIn.addEventListener('click', () => ui.xfdfFile.click());
ui.xfdfFile.addEventListener('change', async () => {
  const file = ui.xfdfFile.files?.[0];
  ui.xfdfFile.value = '';
  if (file) {
    importXfdf(await file.text());
  }
});

function syncSidebar() {
  const open = !ui.outline.hidden || !ui.thumbs.hidden || !ui.notes.hidden || !ui.signatures.hidden;
  ui.sidebar.hidden = !open;
}

function bindPanel(button, panel) {
  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-pressed', String(!panel.hidden));
    syncSidebar();
    if (!panel.hidden && panel === ui.thumbs && state.pages) {
      for (let page = 1; page <= Math.min(state.pages, 40); page += 1) {
        fillThumbnail(page - 1);
      }
    }
  });
}

bindPanel(ui.toggleOutline, ui.outline);
bindPanel(ui.toggleThumbs, ui.thumbs);
bindPanel(ui.toggleNotes, ui.notes);
bindPanel(ui.toggleSignatures, ui.signatures);
bindPanel(ui.toggleXfa, ui.xfa);
if (state.signatures.length) {
  ui.signatures.hidden = false;
  syncSidebar();
}

ui.viewer.addEventListener('dragover', (event) => {
  event.preventDefault();
  ui.viewer.classList.add('drop');
});
ui.viewer.addEventListener('dragleave', () => ui.viewer.classList.remove('drop'));
ui.viewer.addEventListener('drop', (event) => {
  event.preventDefault();
  ui.viewer.classList.remove('drop');
  openFile(event.dataTransfer?.files?.[0]);
});

window.addEventListener('keydown', (event) => {
  const typing = /^(INPUT|TEXTAREA)$/.test(event.target.tagName);
  const meta = event.ctrlKey || event.metaKey;
  if (meta && event.key.toLowerCase() === 'o') {
    event.preventDefault();
    ui.file.click();
  } else if (meta && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    ui.find.focus();
  } else if (meta && (event.key === '+' || event.key === '=')) {
    event.preventDefault();
    setZoom(state.zoom * 1.25);
  } else if (meta && event.key === '-') {
    event.preventDefault();
    setZoom(state.zoom / 1.25);
  } else if (meta && event.key.toLowerCase() === 's') {
    event.preventDefault();
    ui.saveForm?.click();
  } else if (event.key === 'Escape' && !ui.selectionMenu.hidden) {
    event.preventDefault();
    hideSelectionMenu();
    ui.viewer.focus();
  } else if (!typing && (event.key === 'PageDown' || event.key === 'ArrowRight' || event.key === 'j')) {
    event.preventDefault();
    focusPage(state.current + 1);
  } else if (!typing && (event.key === 'PageUp' || event.key === 'ArrowLeft' || event.key === 'k')) {
    event.preventDefault();
    focusPage(state.current - 1);
  } else if (!typing && event.key === 'Home') {
    event.preventDefault();
    focusPage(1);
  } else if (!typing && event.key === 'End') {
    event.preventDefault();
    focusPage(state.pages);
  }
});

function setStatus(text) {
  ui.status.textContent = text;
}

// Screen-reader announcements.  The visible status line is also a live
// region, but page/zoom changes must not be lost among transient messages,
// so deliberate navigation writes here (role=status, polite).
function announce(text) {
  if (!ui.announce) {
    return;
  }
  ui.announce.textContent = '';
  window.setTimeout(() => {
    ui.announce.textContent = text;
  }, 30);
}

// Icon-only controls carry a `title` but no accessible name; mirror the
// title into aria-label and expose the shortcuts the handler implements.
function enhanceA11y() {
  for (const el of document.querySelectorAll('button[title], input[title]')) {
    if (!el.getAttribute('aria-label')) {
      el.setAttribute('aria-label', el.title);
    }
  }
  const shortcuts = new Map([
    [ui.open, 'Control+O'],
    [ui.prev, 'PageUp ArrowLeft'],
    [ui.next, 'PageDown ArrowRight'],
    [ui.zoomIn, 'Control+='],
    [ui.zoomOut, 'Control+-'],
    [ui.find, 'Control+F'],
    [ui.saveForm, 'Control+S'],
    [ui.print, 'Control+P'],
  ]);
  for (const [el, keys] of shortcuts) {
    el?.setAttribute('aria-keyshortcuts', keys);
  }
}

enhanceA11y();

ui.zoom.textContent = `${Math.round(state.zoom * 100)}%`;

// Deep link: `?file=samples/a.pdf` opens a document on load (used by the
// headless smoke test and by hosts that embed the reader).
async function openFromQuery() {
  const url = new URLSearchParams(location.search).get('file');
  if (!url) {
    return;
  }
  try {
    setStatus('downloading…');
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`${response.status} ${response.statusText}`);
    }
    const blob = await response.blob();
    const name = url.split('/').pop() || 'document.pdf';
    openFile(new File([blob], name, { type: 'application/pdf' }));
  } catch (error) {
    setStatus(`open failed: ${error.message}`);
  }
}

openFromQuery();
// Test hook: the headless smoke test reads this instead of scraping the DOM.

// ------------------------------------------------------- annotation editing
//
// Annotations are addressed by their object id (the engine's annotations()
// reports `[object, generation]`).  Edits and deletes go through the shared
// `annotate-spec` worker message; creations use the same spec, converting
// display-space points to PDF user space (the engine's spec schema).

const ANNOT_TOOLS = {
  note: 'text',
  square: 'square',
  circle: 'circle',
  line: 'line',
};

function annotationLayer(pageIndex) {
  const entry = state.entries[pageIndex];
  if (!entry) {
    return null;
  }
  if (!entry.annotLayer) {
    entry.annotLayer = document.createElement('div');
    entry.annotLayer.className = 'annotation-layer';
    entry.el.append(entry.annotLayer);
  }
  return entry.annotLayer;
}

function paintAnnotations(pageIndex) {
  const layer = annotationLayer(pageIndex);
  if (!layer) {
    return;
  }
  layer.replaceChildren();
  const [pointWidth, pointHeight] = state.pointSizes[pageIndex] || [612, 792];
  const [cssWidth, cssHeight] = pageCssSize(pageIndex);
  const scaleX = cssWidth / pointWidth;
  const scaleY = cssHeight / pointHeight;
  for (const [order, annotation] of state.annotations.entries()) {
    if (annotation.page !== pageIndex + 1 || !annotation.rect) {
      continue;
    }
    // Link annotations are clickable through the link layer; painting them as
    // editable boxes put a dashed frame and a resize handle on every
    // hyperlink (the page looked corrupted).
    if (annotation.subtype === 'Link') {
      continue;
    }
    const box = document.createElement('div');
    box.className = 'annot-box';
    box.dataset.order = String(order);
    box.style.left = `${annotation.rect.left * scaleX}px`;
    box.style.top = `${annotation.rect.top * scaleY}px`;
    box.style.width = `${annotation.rect.width * scaleX}px`;
    box.style.height = `${annotation.rect.height * scaleY}px`;
    box.title = `${annotation.subtype}${annotation.contents ? `: ${annotation.contents}` : ''}`;
    box.tabIndex = 0;
    box.setAttribute('role', 'button');
    box.setAttribute('aria-label', box.title);
    if (annotation.id && annotation.subtype !== 'Widget') {
      const handle = document.createElement('div');
      handle.className = 'annot-resize';
      handle.title = 'Resize';
      handle.addEventListener('pointerdown', (event) => beginAnnotationResize(event, order));
      box.append(handle);
    }
    box.addEventListener('pointerdown', (event) => beginAnnotationDrag(event, order));
    box.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openAnnotationEditor(order);
      }
    });
    box.addEventListener('click', (event) => {
      event.stopPropagation();
      if (state.annotMoved) {
        state.annotMoved = false;
        return;
      }
      openAnnotationEditor(order);
    });
    layer.append(box);
  }
}

/// Drag a placed annotation to move it.  Movement below the threshold stays a
/// click (the click handler opens the editor); a real move sends one edit with
/// the new user-space rect.
function beginAnnotationDrag(event, order) {
  const annotation = state.annotations[order];
  if (
    state.annotationTool ||
    !annotation ||
    !annotation.rect ||
    !annotation.id ||
    annotation.subtype === 'Widget'
  ) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const pageIndex = annotation.page - 1;
  const [x, y] = displayPoint(pageIndex, event.clientX, event.clientY);
  state.annotMove = {
    order,
    pageIndex,
    start: [x, y],
    rect: annotation.rect,
    moved: false,
    box: event.currentTarget,
  };
  event.currentTarget.classList.add('dragging');
  try {
    event.currentTarget.setPointerCapture?.(event.pointerId);
  } catch {
    // Synthetic pointers (tests) have no capture target.
  }
}

ui.viewer.addEventListener('pointermove', (event) => {
  const move = state.annotMove;
  if (!move) {
    return;
  }
  const [x, y] = displayPoint(move.pageIndex, event.clientX, event.clientY);
  const dx = x - move.start[0];
  const dy = y - move.start[1];
  if (!move.moved && Math.abs(dx) <= 2 && Math.abs(dy) <= 2) {
    return;
  }
  move.moved = true;
  const [pointWidth, pointHeight] = state.pointSizes[move.pageIndex] || [612, 792];
  const [cssWidth, cssHeight] = pageCssSize(move.pageIndex);
  move.box.style.left = `${((move.rect.left + dx) / pointWidth) * cssWidth}px`;
  move.box.style.top = `${((move.rect.top + dy) / pointHeight) * cssHeight}px`;
});

ui.viewer.addEventListener('pointerup', () => {
  const move = state.annotMove;
  if (!move) {
    return;
  }
  state.annotMove = null;
  move.box.classList.remove('dragging');
  if (!move.moved) {
    return;
  }
  const [pointWidth, pointHeight] = state.pointSizes[move.pageIndex] || [612, 792];
  const [cssWidth, cssHeight] = pageCssSize(move.pageIndex);
  const left = (parseFloat(move.box.style.left) / cssWidth) * pointWidth;
  const top = (parseFloat(move.box.style.top) / cssHeight) * pointHeight;
  const rect = userRect(move.pageIndex, left, top, move.rect.width, move.rect.height);
  state.annotMoved = true;
  const annotation = state.annotations[move.order];
  sendAnnotationSpec(
    { edits: [{ id: annotation.id, rect }] },
    'moving annotation...',
  );
});
function rgbHex(color) {
  if (!Array.isArray(color)) {
    return '#ff3b30';
  }
  const channel = (value) =>
    Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${channel(color[0])}${channel(color[1])}${channel(color[2])}`;
}

function hexRgb(value) {
  const match = /^#?([0-9a-f]{6})$/i.exec(String(value || '').trim());
  if (!match) {
    return [1, 0, 0];
  }
  const number = parseInt(match[1], 16);
  return [((number >> 16) & 255) / 255, ((number >> 8) & 255) / 255, (number & 255) / 255];
}

function fillAnnotationForm(values) {
  const form = ui.annotForm;
  form.elements.contents.value = values.contents || '';
  form.elements.color.value = values.color || '#ff3b30';
  form.elements.opacity.value = String(values.opacity ?? 1);
  form.elements.width.value = String(values.width ?? 1);
  form.elements.style.value = values.style || '';
  form.elements.regenerate.checked = values.regenerateAppearance !== false;
  for (const input of form.querySelectorAll('[data-flag]')) {
    input.checked = ((values.flags ?? 4) & Number(input.dataset.flag)) !== 0;
  }
}

function readAnnotationForm() {
  const form = ui.annotForm;
  let flags = 0;
  for (const input of form.querySelectorAll('[data-flag]')) {
    if (input.checked) {
      flags |= Number(input.dataset.flag);
    }
  }
  const style = form.elements.style.value;
  return {
    contents: form.elements.contents.value,
    color: hexRgb(form.elements.color.value),
    opacity: Number(form.elements.opacity.value) || 1,
    width: Number(form.elements.width.value) || 0,
    style: style || undefined,
    flags,
    regenerateAppearance: form.elements.regenerate.checked,
  };
}

function openAnnotationEditor(order) {
  const annotation = state.annotations[order];
  if (!annotation) {
    return;
  }
  state.createDraft = null;
  state.editTarget = { order, id: annotation.id };
  ui.annotTitle.textContent = `${annotation.subtype || 'Annotation'} - page ${annotation.page}`;
  fillAnnotationForm({
    contents: annotation.contents || '',
    color: rgbHex(annotation.color),
    flags: annotation.flags,
  });
  ui.annotDelete.hidden = !annotation.id;
  ui.annotDialog.showModal();
}

function openAnnotationCreator(type, pageIndex) {
  state.editTarget = null;
  state.createDraft = { ...state.createDraft, type, page: pageIndex + 1, pageIndex };
  ui.annotTitle.textContent = `New ${type === 'text' ? 'note' : type}`;
  fillAnnotationForm({ contents: '', color: '#ff3b30', flags: 4 });
  ui.annotDelete.hidden = true;
  ui.annotDialog.showModal();
}

function sendAnnotationSpec(spec, status) {
  setStatus(status);
  // Remember which pages to refresh after the engine applied the spec.
  for (const entry of spec.annotations || []) {
    state.annotPages.add(entry.page);
  }
  for (const id of spec.deletes || []) {
    const annotation = state.annotations.find((item) => item.id === id);
    state.annotPages.add(annotation?.page || state.current);
  }
  for (const edit of spec.edits || []) {
    const annotation = state.annotations.find((item) => item.id === edit.id);
    state.annotPages.add(annotation?.page || state.current);
  }
  sendEdit({ type: 'annotate-spec', spec: JSON.stringify(spec), incremental: true }, 'annotate');
}

function userPoint(pageIndex, x, y) {
  const matrix = state.userMatrices[pageIndex];
  if (!matrix) {
    const [, pageHeight] = state.pointSizes[pageIndex] || [612, 792];
    return [x, pageHeight - y];
  }
  const [a, b, c, d, e, f] = matrix;
  return [a * x + b * y + e, c * x + d * y + f];
}

/// Maps a display-space rect (top-left origin, /Rotate applied) to user space.
function userRect(pageIndex, x, y, width, height) {
  const corners = [
    userPoint(pageIndex, x, y),
    userPoint(pageIndex, x + width, y),
    userPoint(pageIndex, x, y + height),
    userPoint(pageIndex, x + width, y + height),
  ];
  const xs = corners.map((point) => point[0]);
  const ys = corners.map((point) => point[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

ui.annotForm.addEventListener('submit', (event) => {
  const submitter = event.submitter;
  if (!submitter || submitter.id !== 'annot-apply') {
    return;
  }
  event.preventDefault();
  const values = readAnnotationForm();
  const target = state.editTarget;
  const draft = state.createDraft;
  state.editTarget = null;
  state.createDraft = null;
  ui.annotDialog.close();
  if (target) {
    if (!target.id) {
      setStatus('this annotation has no object id');
      return;
    }
    const edit = {
      id: target.id,
      contents: values.contents,
      color: values.color,
      opacity: values.opacity,
      width: values.width,
      flags: values.flags,
      regenerateAppearance: values.regenerateAppearance,
    };
    if (values.style) {
      edit.style = values.style;
    }
    sendAnnotationSpec({ edits: [edit] }, 'updating annotation...');
    return;
  }
  if (draft) {
    const rect = userRect(draft.pageIndex, draft.rect[0], draft.rect[1], draft.rect[2], draft.rect[3]);
    const entry = {
      type: draft.type,
      page: draft.page,
      rect,
      contents: values.contents || undefined,
      color: values.color,
      opacity: values.opacity,
      width: values.width,
      flags: values.flags,
    };
    if (values.style) {
      entry.style = values.style;
    }
    if (draft.line) {
      const [x0, y0] = userPoint(draft.pageIndex, draft.line[0], draft.line[1]);
      const [x1, y1] = userPoint(draft.pageIndex, draft.line[2], draft.line[3]);
      entry.line = [x0, y0, x1, y1];
    }
    sendAnnotationSpec({ annotations: [entry] }, 'adding annotation...');
  }
});

ui.annotDelete.addEventListener('click', () => {
  const target = state.editTarget;
  state.editTarget = null;
  ui.annotDialog.close();
  if (!target || !target.id) {
    return;
  }
  sendAnnotationSpec({ deletes: [target.id] }, 'deleting annotation...');
});

function setAnnotationTool(tool) {
  state.annotationTool = tool;
  const buttons = {
    note: ui.addNote,
    square: ui.addBox,
    circle: ui.addCircle,
    line: ui.addLine,
  };
  for (const [name, button] of Object.entries(buttons)) {
    button.setAttribute('aria-pressed', String(name === tool));
  }
  ui.viewer.classList.toggle('annotate-mode', Boolean(tool));
  if (tool) {
    setInkMode(false);
    setRedactMode(false);
    hideSelectionMenu();
  }
}

ui.addNote.addEventListener('click', () =>
  setAnnotationTool(state.annotationTool === 'note' ? null : 'note'),
);
ui.addBox.addEventListener('click', () =>
  setAnnotationTool(state.annotationTool === 'square' ? null : 'square'),
);
ui.addCircle.addEventListener('click', () =>
  setAnnotationTool(state.annotationTool === 'circle' ? null : 'circle'),
);
ui.addLine.addEventListener('click', () =>
  setAnnotationTool(state.annotationTool === 'line' ? null : 'line'),
);

function annotationPreview(pageIndex) {
  const layer = annotationLayer(pageIndex);
  if (!layer) {
    return null;
  }
  if (!layer.preview) {
    const preview = document.createElement('div');
    preview.className = 'annot-box preview';
    layer.append(preview);
    layer.preview = preview;
  }
  layer.preview.hidden = false;
  return layer.preview;
}

ui.viewer.addEventListener('pointerdown', (event) => {
  if (!state.annotationTool || !state.pages || event.button !== 0) {
    return;
  }
  const pageEl = event.target.closest?.('.page');
  if (!pageEl) {
    return;
  }
  event.preventDefault();
  const pageIndex = Number(pageEl.dataset.page) - 1;
  const [x, y] = displayPoint(pageIndex, event.clientX, event.clientY);
  if (state.annotationTool === 'note') {
    state.createDraft = { page: pageIndex + 1, pageIndex, rect: [x, y, 24, 24] };
    openAnnotationCreator('text', pageIndex);
    return;
  }
  state.annotDrag = { pageIndex, start: [x, y] };
  ui.viewer.setPointerCapture?.(event.pointerId);
});

ui.viewer.addEventListener('pointermove', (event) => {
  if (!state.annotDrag) {
    return;
  }
  const { pageIndex, start } = state.annotDrag;
  const [x, y] = displayPoint(pageIndex, event.clientX, event.clientY);
  const [pointWidth, pointHeight] = state.pointSizes[pageIndex] || [612, 792];
  const [cssWidth, cssHeight] = pageCssSize(pageIndex);
  const preview = annotationPreview(pageIndex);
  if (!preview) {
    return;
  }
  preview.style.left = `${(Math.min(start[0], x) / pointWidth) * cssWidth}px`;
  preview.style.top = `${(Math.min(start[1], y) / pointHeight) * cssHeight}px`;
  preview.style.width = `${(Math.abs(x - start[0]) / pointWidth) * cssWidth}px`;
  preview.style.height = `${(Math.abs(y - start[1]) / pointHeight) * cssHeight}px`;
});

ui.viewer.addEventListener('pointerup', (event) => {
  if (!state.annotDrag) {
    return;
  }
  const { pageIndex, start } = state.annotDrag;
  state.annotDrag = null;
  const layer = annotationLayer(pageIndex);
  if (layer?.preview) {
    layer.preview.remove();
    layer.preview = null;
  }
  const [x, y] = displayPoint(pageIndex, event.clientX, event.clientY);
  const rect = [
    Math.min(start[0], x),
    Math.min(start[1], y),
    Math.abs(x - start[0]),
    Math.abs(y - start[1]),
  ];
  if (rect[2] < 4 || rect[3] < 4) {
    return;
  }
  const type = ANNOT_TOOLS[state.annotationTool] || 'square';
  state.createDraft = {
    page: pageIndex + 1,
    pageIndex,
    rect,
    line: type === 'line' ? [start[0], start[1], x, y] : undefined,
  };
  openAnnotationCreator(type, pageIndex);
});
// ------------------------------------------------------ annotation resize

function beginAnnotationResize(event, order) {
  const annotation = state.annotations[order];
  if (!annotation || !annotation.rect || !annotation.id) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  const pageIndex = annotation.page - 1;
  const [x, y] = displayPoint(pageIndex, event.clientX, event.clientY);
  state.annotResize = {
    order,
    pageIndex,
    start: [x, y],
    rect: annotation.rect,
    delta: [0, 0],
    moved: false,
    box: event.currentTarget.parentElement,
  };
  try {
    event.currentTarget.setPointerCapture?.(event.pointerId);
  } catch {
    // Synthetic pointers (tests) have no capture target.
  }
}

ui.viewer.addEventListener('pointermove', (event) => {
  const resize = state.annotResize;
  if (!resize) {
    return;
  }
  const [x, y] = displayPoint(resize.pageIndex, event.clientX, event.clientY);
  const dx = x - resize.start[0];
  const dy = y - resize.start[1];
  if (!resize.moved && Math.abs(dx) <= 2 && Math.abs(dy) <= 2) {
    return;
  }
  resize.moved = true;
  resize.delta = [dx, dy];
  const width = Math.max(4, resize.rect.width + dx);
  const height = Math.max(4, resize.rect.height + dy);
  const [pointWidth, pointHeight] = state.pointSizes[resize.pageIndex] || [612, 792];
  const [cssWidth, cssHeight] = pageCssSize(resize.pageIndex);
  resize.box.style.width = (width / pointWidth) * cssWidth + 'px';
  resize.box.style.height = (height / pointHeight) * cssHeight + 'px';
});

ui.viewer.addEventListener('pointerup', () => {
  const resize = state.annotResize;
  if (!resize) {
    return;
  }
  state.annotResize = null;
  if (!resize.moved) {
    return;
  }
  const width = Math.max(4, resize.rect.width + resize.delta[0]);
  const height = Math.max(4, resize.rect.height + resize.delta[1]);
  const left = resize.rect.left;
  const top = resize.rect.top;
  const rect = userRect(resize.pageIndex, left, top, width, height);
  state.annotMoved = true;
  const annotation = state.annotations[resize.order];
  sendAnnotationSpec(
    { edits: [{ id: annotation.id, rect }] },
    'resizing annotation...',
  );
});
// ---------------------------------------------------------------------- xfa

function renderXfa() {
  ui.xfa.replaceChildren();
  const xfa = state.xfa;
  if (!xfa || !xfa.kind) {
    ui.xfa.innerHTML = '<p class="muted">No XFA in this document.</p>';
    return;
  }
  const head = document.createElement('p');
  const pages = xfa.pageCount ? ' - ' + xfa.pageCount + ' logical page(s)' : '';
  head.textContent = xfa.kind + ' XFA' + pages;
  ui.xfa.append(head);
  for (const packet of xfa.packets) {
    const row = document.createElement('button');
    row.className = 'row';
    row.textContent = packet.name + ' (' + packet.bytes + ' bytes)';
    row.title = 'Packet XML is available through xfa_packet()';
    ui.xfa.append(row);
  }
  if (xfa.values.length) {
    const title = document.createElement('p');
    title.className = 'muted';
    title.textContent = 'Dataset values';
    ui.xfa.append(title);
    for (const value of xfa.values.slice(0, 40)) {
      const row = document.createElement('div');
      row.className = 'row static';
      row.textContent = value.path + ' = ' + value.value;
      ui.xfa.append(row);
    }
  }
}
window.__reader = {
  report: () => ({
    pages: state.pages,
    fields: state.fields.length,
    widgets: document.querySelectorAll('.form-layer input, .form-layer select').length,
    assignments: [...state.assignments.entries()],
    savedBytes: state.savedBytes,
    renderer: ui.renderer.textContent,
    signatures: state.signatures.length,
    signatureStatus: state.signatures.map((s) => s.status),
    annotations: state.annotations.length,
    xfaKind: state.xfa ? state.xfa.kind : null,
    xfaPackets: state.xfa ? state.xfa.packets.length : 0,
    xfaValues: state.xfa ? state.xfa.values.length : 0,
    annotationDetails: state.annotations.map((annotation) => ({
      id: annotation.id,
      subtype: annotation.subtype,
      contents: annotation.contents,
    })),
    smoke: window.__smoke || null,
    linkBoxes: document.querySelectorAll('.link-layer a.link').length,
    redactBoxes: [...state.redactBoxes.values()].reduce((sum, list) => sum + list.length, 0),
    metadataTitle: state.metadata?.title || null,
    xfdfBytes: (state.lastXfdf || '').length,
  }),
  save: saveForm,
  markup: applyMarkup,
  annotateSpec: (spec) => sendAnnotationSpec(spec, 'applying annotation edit...'),
  annotationList: () => state.annotations.map((annotation) => ({ ...annotation })),
  setAnnotationTool,
  openAnnotationEditor,
  debug: () => ({
    zoom: state.zoom,
    cachedPages: [...state.textItems.keys()],
    textBuilt: state.entries.map((entry) => entry.textBuilt),
    canvasSize: state.entries.map((entry) => [entry.canvas.clientWidth, entry.canvas.clientHeight]),
    textChildren: state.entries.map((entry) => entry.textLayer.childElementCount),
    annotMove: state.annotMove ? { moved: state.annotMove.moved } : null,
  }),
  redact: (rows) => sendEdit({ type: 'redact', regions: rows, fromAnnotations: false, incremental: false }, 'redact'),
  metadata: (edits) => sendEdit({ type: 'metadata-set', edits, syncXmp: true, incremental: true }, 'metadata'),
  addInk: (page, strokes) => sendAnnotate({ type: 'ink', page, strokes, color: [0.86, 0.15, 0.15], borderWidth: 2, incremental: true }),
  xfdfOut: requestXfdf,
  xfdfIn: importXfdf,
  xfdf: () => state.lastXfdf || '',
  bytes: () => {
    if (!state.lastBytes) return '';
    const bytes = new Uint8Array(state.lastBytes);
    let text = '';
    for (let index = 0; index < bytes.length; index += 0x8000) {
      text += String.fromCharCode.apply(null, bytes.subarray(index, index + 0x8000));
    }
    return btoa(text);
  },
  fill: (name, value) => state.assignments.set(name, value),
};