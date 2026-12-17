import { bindTouchActivation } from './touch-guard.js?v=53.8.59';

const KEY = 'scudplus-touch-layout-v1';
const TARGETS = {
  steering: ['[data-steering]', 'Steering pad'],
  brake: ['[data-action="brake"]', 'Brake'],
  gas: ['[data-action="gas"]', 'Accelerator'],
  gears: ['.touch-gears', 'Gear controls'],
};
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

export function sanitizeLayout(value) {
  const layout = {};
  for (const id of Object.keys(TARGETS)) {
    const point = value?.[id];
    if (Number.isFinite(point?.x) && Number.isFinite(point?.y)) {
      layout[id] = { x: clamp(point.x, 0, 1), y: clamp(point.y, 0, 1) };
    }
  }
  return layout;
}

// Coordinates are fractions of the available surface, not device pixels.
export function fitCenter(fraction, size, controlSize, margin = 0) {
  const inset = Math.min(size / 2, controlSize / 2 + margin);
  return clamp(fraction * size, inset, size - inset);
}

export function createTouchLayout(panel, live, storage, { enter, exit }) {
  let saved = {};
  try { saved = sanitizeLayout(JSON.parse(storage.getItem(KEY))); } catch {}
  let draft = null, drag = null, frame = null;
  const nodes = Object.fromEntries(Object.entries(TARGETS)
    .map(([id, [selector]]) => [id, live.querySelector(selector)]));
  const section = document.createElement('section');
  section.className = 'touch-layout-editor';
  section.innerHTML = `<h3>Button layout</h3>
    <p>Start Single Player to move the actual controls over the game.</p>
    <button class="input-reset" type="button">Edit on game screen</button>
    <p role="status"></p>`;
  panel.append(section);
  const launch = section.querySelector('button');
  const settingsStatus = section.querySelector('[role="status"]');
  const bar = document.createElement('div');
  bar.className = 'touch-layout-bar';
  bar.hidden = true;
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Edit touch layout');
  bar.innerHTML = `<button type="button" data-save>Save</button>
    <button type="button" data-cancel>Cancel</button>
    <button type="button" data-reset>Reset positions</button>
    <span role="status"></span>`;
  live.append(bar);
  const status = bar.querySelector('[role="status"]');
  const save = bar.querySelector('[data-save]');

  function place() {
    const bounds = live.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    // Measure the default positions before applying the saved or draft offsets.
    for (const node of Object.values(nodes)) node.style.removeProperty('translate');
    const placements = Object.entries(draft ?? saved).map(([id, point]) => {
      const node = nodes[id], box = node.getBoundingClientRect();
      const parent = node.parentElement;
      const scale = id === 'gas' || id === 'brake'
        ? parent.getBoundingClientRect().width / (parent.offsetWidth || 1) || 1 : 1;
      const x = fitCenter(point.x, bounds.width, box.width, 6);
      const y = fitCenter(point.y, bounds.height, box.height, 6);
      return [node, (bounds.left + x - box.left - box.width / 2) / scale,
        (bounds.top + y - box.top - box.height / 2) / scale];
    });
    for (const [node, x, y] of placements) node.style.translate = `${x}px ${y}px`;
  }
  function sync() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => { frame = null; place(); });
  }
  function move(id, x, y) {
    const bounds = live.getBoundingClientRect();
    if (!draft || !bounds.width || !bounds.height) return;
    draft[id] = { x: clamp((x - bounds.left) / bounds.width, 0, 1),
      y: clamp((y - bounds.top) / bounds.height, 0, 1) };
    sync();
  }
  function release() {
    if (!drag) return;
    const { node, pointer } = drag;
    drag = null;
    if (node.hasPointerCapture(pointer)) node.releasePointerCapture(pointer);
  }
  function finish(commit) {
    if (!draft) return;
    if (commit) {
      const value = JSON.stringify(draft);
      try {
        storage.setItem(KEY, value);
        if (storage.getItem(KEY) !== value) throw new Error('Storage unavailable');
      } catch {
        status.textContent = 'Could not save. Check browser storage or select Cancel.';
        return;
      }
      saved = draft;
    }
    release();
    draft = null;
    live.classList.remove('touch-layout-editing');
    bar.hidden = true;
    place();
    exit();
    settingsStatus.textContent = commit ? 'Layout saved.' : 'Layout changes discarded.';
    launch.focus({ preventScroll: true });
  }
  launch.addEventListener('click', () => {
    if (draft) return;
    if (!enter()) {
      settingsStatus.textContent = 'Enter the Single Player arcade first, then reopen Touch controls.';
      return;
    }
    draft = sanitizeLayout(saved);
    live.classList.add('touch-layout-editing');
    bar.hidden = false;
    status.textContent = 'Drag the controls, then select Save.';
    place();
    save.focus({ preventScroll: true });
  });
  bindTouchActivation(save, () => finish(true));
  bindTouchActivation(bar.querySelector('[data-cancel]'), () => finish(false));
  bindTouchActivation(bar.querySelector('[data-reset]'), () => {
    if (!draft) return;
    release();
    draft = {};
    sync();
    status.textContent = 'Default positions previewed. Select Save to keep them.';
  });

  // Intercept the real controls before their normal game handlers see the gesture.
  live.addEventListener('pointerdown', event => {
    if (!draft || bar.contains(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (drag || event.button !== 0) return;
    const target = Object.entries(nodes).find(([, node]) => node.contains(event.target));
    if (!target) return;
    const [id, node] = target, box = node.getBoundingClientRect();
    node.setPointerCapture(event.pointerId);
    drag = { id, node, pointer: event.pointerId,
      dx: box.left + box.width / 2 - event.clientX,
      dy: box.top + box.height / 2 - event.clientY };
  }, true);
  live.addEventListener('pointermove', event => {
    if (!draft || bar.contains(event.target)) return;
    event.stopImmediatePropagation();
    if (drag?.pointer === event.pointerId) move(drag.id, event.clientX + drag.dx, event.clientY + drag.dy);
  }, true);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    live.addEventListener(type, event => {
      if (!draft || bar.contains(event.target)) return;
      event.stopImmediatePropagation();
      if (drag?.pointer === event.pointerId) release();
    }, true);
  }
  live.addEventListener('click', event => {
    if (draft && !bar.contains(event.target)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  window.addEventListener('keydown', event => {
    if (!draft || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    finish(false);
  }, true);
  window.addEventListener('blur', release);
  window.addEventListener('resize', () => { release(); sync(); });
  new ResizeObserver(sync).observe(live);
  sync();
  return { sync, get editing() { return draft !== null; } };
}
