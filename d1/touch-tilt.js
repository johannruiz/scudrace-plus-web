// Map relative device orientation to the game's existing -100..100 steering axis.
const RAD = Math.PI / 180;
const FRESH_MS = 500;
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

export function screenRoll(beta, gamma, angle) {
  if (![beta, gamma, angle].every(Number.isFinite)) return null;
  // Project world-up onto the phone plane, then rotate into screen coordinates.
  const x = -Math.cos(beta * RAD) * Math.sin(gamma * RAD);
  const y = Math.sin(beta * RAD);
  if (Math.hypot(x, y) < 0.25) return null;
  const c = Math.cos(angle * RAD), s = Math.sin(angle * RAD);
  return Math.atan2(y * s - x * c, x * s + y * c) / RAD;
}

export function tiltAxis(roll, center, deadZone, range, invert) {
  const delta = ((roll - center + 540) % 360) - 180;
  return Math.sign(delta) * clamp((Math.abs(delta) - deadZone) / Math.max(1, range - deadZone), 0, 1) * (invert ? -100 : 100) || 0;
}

export function createTouchTilt(panel) {
  const card = document.createElement('details');
  card.className = 'input-preview-card touch-layout-editor';
  card.innerHTML = `<summary>Tilt steering</summary>
    <p>Hold your phone at a comfortable driving angle, then calibrate. Touch steering stays available.</p>
    <details>
      <summary>Motion sensor permission</summary>
      <p>If access is blocked in Brave on Android, open <strong>Settings &gt; Site settings &gt; All sites</strong>,
        select this site, and allow <strong>Motion sensors</strong> (or <strong>Motion and light sensors</strong>,
        depending on your browser language and version). Reload and select Enable tilt steering again.</p>
    </details>
    <button class="input-reset" type="button" data-enable>Enable tilt steering</button>
    <button class="input-reset" type="button" data-center disabled>Calibrate center</button>
    <p><label>Full steering angle <input data-range type="range" min="15" max="80" value="35"> <output data-range-value>35&deg;</output></label></p>
    <p><label>Dead zone <input data-deadzone type="range" min="0" max="10" value="3"> <output data-deadzone-value>3&deg;</output></label></p>
    <p><label><input data-invert type="checkbox"> Invert steering</label></p>
    <p role="status" data-status>Tilt steering is off.</p>`;
  const uiPermissionHelp = card.querySelector('details');
  panel.append(card);
  const get = name => card.querySelector(`[data-${name}]`);
  const enable = get('enable'), calibrate = get('center'), status = get('status');
  const range = get('range'), deadZone = get('deadzone'), invert = get('invert');
  const orientation = window.screen.orientation;
  const screenAngle = () => ((Number(orientation?.angle ?? window.orientation ?? 0) % 360) + 360) % 360;
  let enabled = false, sample = null, center = null, angle = screenAngle(), rotated = false;
  let sampleAt = -Infinity, filtered = 0, lastRead = null, timer = null;
  const report = text => { if (status.textContent !== text) status.textContent = text; };
  function clearSample() {
    sample = null; sampleAt = -Infinity; filtered = 0; lastRead = null;
    calibrate.disabled = true;
  }
  function rotate() {
    const next = screenAngle();
    if (next === angle) return;
    angle = next; center = null; rotated = true; clearSample();
    report('Screen rotated. Hold the phone steady and recalibrate.');
  }
  function receive(event) {
    if (document.hidden) return;
    rotate();
    const roll = screenRoll(event.beta, event.gamma, angle);
    if (roll === null) {
      clearSample();
      report('No usable tilt reading. Hold the phone more upright or use touch steering.');
      return;
    }
    clearTimeout(timer);
    sample = roll; sampleAt = performance.now(); calibrate.disabled = false;
    report(center !== null ? 'Tilt steering is active.' : rotated
      ? 'Screen rotated. Hold the phone steady and select Calibrate center.'
      : 'Hold the phone steady and select Calibrate center.');
  }
  function suspend() { clearSample(); report('Waiting for a fresh motion reading.'); }
  function visibility() { if (document.hidden) suspend(); }
  const listeners = [
    [window, 'deviceorientation', receive], [window, 'blur', suspend],
    [window, 'orientationchange', rotate], [orientation, 'change', rotate],
    [document, 'visibilitychange', visibility],
  ];
  function stop() {
    enabled = false;
    for (const [target, event, handler] of listeners) target?.removeEventListener(event, handler);
    clearTimeout(timer); clearSample(); center = null; rotated = false;
    enable.textContent = 'Enable tilt steering'; report('Tilt steering is off.');
  }
  enable.addEventListener('click', async () => {
    if (enabled) { stop(); return; }
    const sensor = window.DeviceOrientationEvent;
    if (!window.isSecureContext || !sensor) {
      report('Tilt steering needs HTTPS and a supported device. Touch steering is still available.');
      return;
    }
    enable.disabled = true;
    try {
      // On browsers that require permission, request it from the button gesture.
      if (typeof sensor.requestPermission === 'function' && await sensor.requestPermission() !== 'granted') {
        report('Motion access was denied. See Motion sensor permission above, or use touch steering.');
        uiPermissionHelp.open = true;
        return;
      }
      enabled = true; angle = screenAngle();
      enable.textContent = 'Disable tilt steering';
      report('Waiting for motion data. Hold the phone upright and tilt it slightly.');
      for (const [target, event, handler] of listeners) target?.addEventListener(event, handler);
      timer = setTimeout(() => report('No usable motion data. Check browser sensor settings or use touch steering.'), 2500);
    } catch {
      stop(); report('Could not access motion data. Touch steering is still available.');
    } finally { enable.disabled = false; }
  });
  calibrate.addEventListener('click', () => {
    if (!enabled) return;
    rotate(); // Reject a sample from the previous screen orientation.
    if (sample === null || performance.now() - sampleAt > FRESH_MS) return;
    center = sample; filtered = 0; lastRead = null; rotated = false;
    report('Center calibrated. Tilt steering is active.');
  });
  for (const [name, slider] of [['range', range], ['deadzone', deadZone]]) {
    slider.addEventListener('input', () => { get(`${name}-value`).textContent = `${slider.value}\u00b0`; });
  }
  return { read() {
    if (!enabled || document.hidden) return 0;
    rotate();
    const now = performance.now();
    if (sample === null || center === null || now - sampleAt > FRESH_MS) {
      filtered = 0; lastRead = null;
      return 0;
    }
    const dt = lastRead === null ? 16 : clamp(now - lastRead, 0, 50);
    lastRead = now;
    const target = tiltAxis(sample, center, Number(deadZone.value), Number(range.value), invert.checked);
    filtered += (target - filtered) * (1 - Math.exp(-dt / 45));
    return Math.round(filtered) || 0;
  } };
}
