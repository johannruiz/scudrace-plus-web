import { bindTouchActivation } from './touch-guard.js?v=53.8.59';

const KEY = 'scudplus-touch-layout-v1';
const TARGETS = {
  steering: ['[data-steering]', 'Steering pad'],
  brake: ['[data-action="brake"]', 'Brake'],
  gas: ['[data-action="gas"]', 'Accelerator'],
  gears: ['.touch-gears', 'Gear controls'],
  down: ['[data-action="down"]', 'Shift down'],
  up: ['[data-action="up"]', 'Shift up'],
};
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

const defaults = id => ({ size: 100, opacity: ['gas', 'brake', 'up', 'down'].includes(id) ? 58 : 100 });
const percent = (n, low, high, fallback) => Number.isFinite(n) ? Math.round(clamp(n, low, high)) : fallback;

export function sanitizeLayout(value) {
  const layout = {};
  for (const id of Object.keys(TARGETS)) {
    const point = value?.[id];
    if (!point || typeof point !== 'object') continue;
    const base = defaults(id);
    const entry = {};
    if (Number.isFinite(point.x) && Number.isFinite(point.y)) {
      entry.x = clamp(point.x, 0, 1);
      entry.y = clamp(point.y, 0, 1);
    }
    if (Number.isFinite(point.size)) entry.size = percent(point.size, 70, 160, base.size);
    if (Number.isFinite(point.opacity)) entry.opacity = percent(point.opacity, 20, 100, base.opacity);
    if (id === 'steering' && Number.isFinite(point.width)) entry.width = percent(point.width, 100, 165, 115);
    if (Object.keys(entry).length) layout[id] = entry;
  }
  return layout;
}

// Coordinates are fractions of the available surface, not device pixels.
export function fitCenter(fraction, size, controlSize, margin = 0) {
  const inset = Math.min(size / 2, controlSize / 2 + margin);
  return clamp(fraction * size, inset, size - inset);
}

// Score visible placements against actual hit boxes, not the control's center alone.
const overlap = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

export function bubblePlacement(area, target, bubble, obstacles = []) {
  const margin = 8, gap = 12;
  const { w, h } = bubble;
  const maxX = Math.max(margin, area.w - w - margin);
  const maxY = Math.max(margin, area.h - h - margin);
  const cx = target.x + target.w / 2, cy = target.y + target.h / 2;
  const candidates = [
    ['above', cx - w / 2, target.y - h - gap],
    ['below', cx - w / 2, target.y + target.h + gap],
    ['left', target.x - w - gap, cy - h / 2],
    ['right', target.x + target.w + gap, cy - h / 2],
  ].map(([side, idealX, idealY]) => {
    const x = clamp(idealX, margin, maxX), y = clamp(idealY, margin, maxY);
    const rect = { x, y, w, h };
    return { side, x, y, covered: overlap(rect, target) / Math.max(1, target.w * target.h),
      blocked: obstacles.reduce((sum, item) => sum + overlap(rect, item) / Math.max(1, item.w * item.h), 0),
      shift: Math.hypot(x - idealX, y - idealY) };
  });
  return candidates.sort((a, b) => a.covered - b.covered || a.blocked - b.blocked || a.shift - b.shift)[0];
}

export function createTouchLayout(panel, live, storage, { enter, exit }) {
  let saved = {};
  try { saved = sanitizeLayout(JSON.parse(storage.getItem(KEY))); } catch {}
  let draft = null, gesture = null, frame = null, selected = null;
  const fingers = new Map();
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
    <button type="button" data-toggle-options hidden aria-expanded="false">Control options</button>
    <span role="status"></span>`;
  live.append(bar);
  const status = bar.querySelector('[role="status"]');
  const save = bar.querySelector('[data-save]');
  const toggle = bar.querySelector('[data-toggle-options]');
  let overlapMode = false, forceOptions = false;

  const options = document.createElement('div');
  options.className = 'touch-layout-options';
  options.hidden = true;
  options.setAttribute('role', 'group');
  options.setAttribute('aria-label', 'Selected control settings');
  options.innerHTML = `<strong data-selected></strong>
    <div data-options></div>
    <button type="button" data-reset-one>Reset control</button>`;
  live.append(options);
  const label = options.querySelector('[data-selected]');
  const fields = options.querySelector('[data-options]');
  const editorUI = target => bar.contains(target) || options.contains(target);
  const rows = new Map();
  const entry = id => (draft[id] ??= {});
  const defaultWidth = () => Math.round((Number(live.style.getPropertyValue('--touch-steering-width')) || 1.15) * 100);
  const limits = { size: [70, 160], opacity: [20, 100], width: [100, 165] };
  const value = (id, key) => draft?.[id]?.[key] ?? (key === 'width' ? defaultWidth() : defaults(id)[key]);
  for (const [key, title] of [['size', 'Size'], ['opacity', 'Opacity'], ['width', 'Steering pad width']]) {
    const row = document.createElement('div');
    row.className = 'touch-layout-option';
    row.innerHTML = `<span>${title} <output></output></span><button type="button" aria-label="Decrease ${title}">−</button><button type="button" aria-label="Increase ${title}">+</button>`;
    const output = row.querySelector('output');
    row.querySelectorAll('button').forEach((button, index) => bindTouchActivation(button, () => {
      if (!draft || !selected || fingers.size) return;
      entry(selected)[key] = percent(value(selected, key) + (index ? 5 : -5), ...limits[key], value(selected, key));
      renderOptions(); sync();
    }));
    rows.set(key, { row, output }); fields.append(row);
  }
  function renderOptions() {
    options.hidden = !selected;
    if (!selected) { toggle.hidden = true; return; }
    label.textContent = TARGETS[selected][1];
    for (const [key, { row, output }] of rows) {
      row.hidden = key === 'width' && selected !== 'steering';
      if (!row.hidden) output.textContent = `${value(selected, key)}%`;
    }
  }
  function fade(hide) {
    options.classList.toggle('is-moving', hide);
    options.inert = hide || options.classList.contains('is-collapsed');
  }
  function select(id) {
    if (selected) nodes[selected].classList.remove('touch-layout-selected');
    if (selected !== id) { overlapMode = false; forceOptions = false; }
    selected = id;
    if (id) nodes[id].classList.add('touch-layout-selected');
    renderOptions();
    positionOptions();
  }
  bindTouchActivation(options.querySelector('[data-reset-one]'), () => {
    if (!draft || !selected || fingers.size) return;
    delete draft[selected]; renderOptions(); sync();
  });

  bindTouchActivation(toggle, () => {
    if (!draft || !selected || fingers.size) return;
    forceOptions = !forceOptions;
    positionOptions();
  });

  function positionOptions() {
    if (!selected || options.hidden) return;
    const area = live.getBoundingClientRect();
    if (!area.width || !area.height) return;
    const local = node => {
      const box = node.getBoundingClientRect();
      return { x: box.left - area.left, y: box.top - area.top, w: box.width, h: box.height };
    };
    const target = local(nodes[selected]);
    // Keep the gear group out of the obstacle list: its individual buttons count.
    const obstacles = [local(bar), ...Object.entries(nodes)
      .filter(([id]) => id !== selected && id !== 'gears' && !(selected === 'gears' && ['up', 'down'].includes(id)))
      .map(([, node]) => local(node))];
    const w = options.offsetWidth, h = options.offsetHeight;
    const { x, y, side, covered } = bubblePlacement({ w: area.width, h: area.height }, target, { w, h }, obstacles);
    if (covered < 0.5) forceOptions = false;
    overlapMode = covered >= 0.5;
    toggle.hidden = !overlapMode;
    toggle.setAttribute('aria-expanded', String(overlapMode && forceOptions));
    toggle.textContent = forceOptions ? 'Hide control options' : 'Control options';
    // Keep it measurable while collapsed, but do not intercept taps or focus.
    options.classList.toggle('is-collapsed', overlapMode && !forceOptions);
    options.inert = (overlapMode && !forceOptions) || options.classList.contains('is-moving');
    options.style.left = `${x}px`;
    options.style.top = `${y}px`;
    const vertical = side === 'above' || side === 'below';
    const tail = vertical ? target.x + target.w / 2 - x : target.y + target.h / 2 - y;
    options.style.setProperty('--bubble-tail', `${clamp(tail, 12, Math.max(12, (vertical ? w : h) - 12))}px`);
    options.dataset.side = side;
  }

  function place() {
    const bounds = live.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const layout = draft ?? saved;
    for (const [id, node] of Object.entries(nodes)) {
      const point = layout[id];
      node.style.removeProperty('translate');
      node.style.scale = point?.size == null ? '' : String(point.size / 100);
      node.style.opacity = point?.opacity == null ? '' : String(point.opacity / 100);
      if (id === 'steering') {
        if (point?.width == null) node.style.removeProperty('--touch-steering-width');
        else node.style.setProperty('--touch-steering-width', String(point.width / 100));
      }
    }
    // Position the gear group before its children, preserving older saved layouts.
    for (const id of ['steering', 'gas', 'brake', 'gears', 'down', 'up']) {
      const point = layout[id];
      if (!Number.isFinite(point?.x) || !Number.isFinite(point?.y)) continue;
      const node = nodes[id], box = node.getBoundingClientRect(), parent = node.parentElement;
      const parentScale = ['gas', 'brake', 'up', 'down'].includes(id)
        ? parent.getBoundingClientRect().width / (parent.offsetWidth || 1) || 1 : 1;
      const x = fitCenter(point.x, bounds.width, box.width, 6);
      const y = fitCenter(point.y, bounds.height, box.height, 6);
      node.style.translate = `${(bounds.left + x - box.left - box.width / 2) / parentScale}px ${(bounds.top + y - box.top - box.height / 2) / parentScale}px`;
    }
    positionOptions();
  }
  function sync() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => { frame = null; place(); });
  }
  function move(id, x, y) {
    const bounds = live.getBoundingClientRect();
    if (!draft || !bounds.width || !bounds.height) return;
    Object.assign(entry(id), { x: clamp((x - bounds.left) / bounds.width, 0, 1),
      y: clamp((y - bounds.top) / bounds.height, 0, 1) });
    sync();
  }
  function release() {
    const pointers = [...fingers.keys()];
    fingers.clear(); gesture = null; fade(false);
    for (const pointer of pointers) {
      if (live.hasPointerCapture(pointer)) live.releasePointerCapture(pointer);
    }
  }
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  function rebase() {
    const [first, second] = fingers.values();
    if (!first) { gesture = null; fade(false); return; }
    const box = nodes[selected].getBoundingClientRect();
    const x = box.left + box.width / 2, y = box.top + box.height / 2;
    gesture = second ? { span: Math.max(12, distance(first, second)), size: value(selected, 'size'), x, y }
      : { start: first, dx: x - first.x, dy: y - first.y, moving: false };
    if (second) { forceOptions = false; fade(true); }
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
    select(null);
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
    status.textContent = 'Tap to select, drag to move, or pinch to resize.';
    place();
    save.focus({ preventScroll: true });
  });
  bindTouchActivation(save, () => finish(true));
  bindTouchActivation(bar.querySelector('[data-cancel]'), () => finish(false));
  bindTouchActivation(bar.querySelector('[data-reset]'), () => {
    if (!draft) return;
    release();
    draft = {};
    select(null);
    sync();
    status.textContent = 'Default positions previewed. Select Save to keep them.';
  });

  // Intercept the real controls before their normal game handlers see the gesture.
  live.addEventListener('pointerdown', event => {
    if (!draft || editorUI(event.target)) return;
    event.preventDefault(); event.stopImmediatePropagation();
    if (event.button !== 0 || fingers.size >= 2) return;
    if (!fingers.size) {
      const id = ['steering', 'gas', 'brake', 'down', 'up', 'gears']
        .find(key => nodes[key].contains(event.target));
      if (!id) { select(null); return; }
      select(id);
    }
    live.setPointerCapture(event.pointerId);
    fingers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    place(); rebase();
  }, true);
  live.addEventListener('pointermove', event => {
    if (!draft || editorUI(event.target)) return;
    event.stopImmediatePropagation();
    if (!gesture || !fingers.has(event.pointerId)) return;
    const point = { x: event.clientX, y: event.clientY };
    fingers.set(event.pointerId, point);
    if (fingers.size === 2) {
      const [a, b] = fingers.values();
      entry(selected).size = percent(gesture.size * distance(a, b) / gesture.span, 70, 160, 100);
      move(selected, gesture.x, gesture.y);
      renderOptions();
    } else if (gesture.moving || distance(point, gesture.start) >= 6) {
      gesture.moving = true;
      forceOptions = false;
      fade(true);
      move(selected, point.x + gesture.dx, point.y + gesture.dy);
    }
  }, true);
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    live.addEventListener(type, event => {
      if (!draft || editorUI(event.target)) return;
      event.stopImmediatePropagation();
      if (!fingers.delete(event.pointerId)) return;
      if (live.hasPointerCapture(event.pointerId)) live.releasePointerCapture(event.pointerId);
      place(); rebase();
    }, true);
  }
  live.addEventListener('click', event => {
    if (draft && !editorUI(event.target)) {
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
  function refreshViewport() {
    // End the current drag/pinch, not the editing session or its unsaved draft.
    release();
    sync();
  }
  window.addEventListener('blur', release);
  window.addEventListener('resize', refreshViewport);
  new ResizeObserver(sync).observe(live);
  sync();
  return { sync, refreshViewport, get editing() { return draft !== null; } };
}
