// Layout only: never attach gameplay handlers to the settings preview.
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

export function createTouchLayout(panel, live, storage) {
  let layout = {};
  try { layout = sanitizeLayout(JSON.parse(storage?.getItem(KEY))); } catch {}
  const section = document.createElement('section');
  section.className = 'touch-layout-editor';
  section.innerHTML = `<h3>Button layout</h3>
    <p>Drag the controls below or focus one and use the arrow keys. Changes are saved on this device.</p>
    <div class="touch-controls touch-layout-preview" aria-label="Touch layout preview"></div>
    <button class="input-reset" type="button">Reset positions</button>`;
  panel.append(section);
  const preview = section.querySelector('.touch-layout-preview');
  for (const selector of ['.steering-pad', '.touch-gears', '.touch-pedals']) {
    const clone = live.querySelector(selector).cloneNode(true);
    clone.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    preview.append(clone);
  }
  const targets = surface => Object.fromEntries(Object.entries(TARGETS)
    .map(([id, [selector]]) => [id, surface.querySelector(selector)]));
  const liveTargets = targets(live), previewTargets = targets(preview);
  const save = () => { try { storage?.setItem(KEY, JSON.stringify(layout)); } catch {} };
  let frame = null;

  function place(surface, nodes) {
    const bounds = surface.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    // Reset translations before measuring the original responsive CSS layout.
    for (const node of Object.values(nodes)) node.style.removeProperty('translate');
    const placements = Object.entries(layout).map(([id, point]) => {
      const node = nodes[id], box = node.getBoundingClientRect();
      // Pedal buttons inherit the CSS scale of their parent group.
      const scale = id === 'gas' || id === 'brake'
        ? node.parentElement.getBoundingClientRect().width / (node.parentElement.offsetWidth || 1) : 1;
      const x = fitCenter(point.x, bounds.width, box.width, 6);
      const y = fitCenter(point.y, bounds.height, box.height, 6);
      return [node, (bounds.left + x - box.left - box.width / 2) / (scale || 1),
        (bounds.top + y - box.top - box.height / 2) / (scale || 1)];
    });
    for (const [node, x, y] of placements) node.style.translate = `${x}px ${y}px`;
  }

  function refresh() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      place(preview, previewTargets);
      place(live, liveTargets);
    });
  }
  function sync() {
    for (const name of ['--touch-button-scale', '--touch-steering-width']) {
      preview.style.setProperty(name, live.style.getPropertyValue(name));
    }
    refresh();
  }
  function move(id, clientX, clientY) {
    const bounds = preview.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    layout[id] = { x: clamp((clientX - bounds.left) / bounds.width, 0, 1),
      y: clamp((clientY - bounds.top) / bounds.height, 0, 1) };
    refresh();
  }

  let drag = null;
  for (const [id, node] of Object.entries(previewTargets)) {
    node.tabIndex = 0;
    node.setAttribute('aria-label', TARGETS[id][1] + ' position. Use arrow keys to move.');
    node.querySelectorAll('button').forEach(button => { button.tabIndex = -1; });
    node.addEventListener('pointerdown', event => {
      if (drag || event.button !== 0) return;
      event.preventDefault();
      node.focus({ preventScroll: true });
      const box = node.getBoundingClientRect();
      node.setPointerCapture(event.pointerId);
      drag = { id, pointer: event.pointerId, x: box.left + box.width / 2 - event.clientX,
        y: box.top + box.height / 2 - event.clientY };
    });
    node.addEventListener('pointermove', event => {
      if (drag?.id === id && drag.pointer === event.pointerId) {
        move(id, event.clientX + drag.x, event.clientY + drag.y);
      }
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      node.addEventListener(type, event => {
        if (drag?.id !== id || drag.pointer !== event.pointerId) return;
        drag = null;
        save();
      });
    }
    node.addEventListener('keydown', event => {
      const delta = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
      if (!delta) return;
      event.preventDefault();
      const box = node.getBoundingClientRect(), step = event.shiftKey ? 16 : 4;
      move(id, box.left + box.width / 2 + step * delta[0], box.top + box.height / 2 + step * delta[1]);
      save();
    });
  }
  section.querySelector('.input-reset').addEventListener('click', () => {
    drag = null;
    layout = {};
    save();
    refresh();
  });
  const observer = new ResizeObserver(refresh);
  observer.observe(preview);
  observer.observe(live);
  sync();
  return { sync };
}
