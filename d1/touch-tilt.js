// Map relative device orientation to the game's existing -100..100 steering axis.
const RAD = Math.PI / 180;
const FRESH_MS = 500;
const CALIBRATION_MS = 3000;
const MAX_RANGE = 80;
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
  card.innerHTML = `<summary>Mobile Tilt Steering</summary>
    <p>Hold your phone at a comfortable driving angle, then calibrate. Touch steering stays available.</p>
    <details>
      <summary>Motion sensor permission</summary>
      <p>If access is blocked in Brave on Android, open <strong>Settings &gt; Site settings &gt; All sites</strong>,
        select this site, and allow <strong>Motion sensors</strong> (or <strong>Motion and light sensors</strong>,
        depending on your browser language and version). Reload and select Enable tilt steering again.</p>
    </details>
    <button class="input-reset" type="button" data-enable>Enable tilt steering</button>
    <button class="input-reset" type="button" data-center disabled>Calibrate center</button>
    <div class="tilt-calibration" data-calibration hidden>
      <p data-instructions>Hold your phone in landscape like a steering wheel, with the screen facing you and both ends level. Do not lay it flat. Tap <strong>I'm ready</strong> and hold still for three seconds.</p>
      <button class="input-reset tilt-ready" type="button" data-ready>I'm ready</button>
      <button class="input-reset" type="button" data-cancel>Cancel</button>
      <p role="status" data-countdown></p>
      <div data-preview hidden>
        <p>Center set. Tilt left and right to check the steering response. Adjust the full steering angle below.</p>
        <div class="tilt-meter" data-meter role="meter" aria-label="Tilt steering input" aria-valuemin="-100" aria-valuemax="100" aria-valuenow="0">
          <span class="tilt-meter-marker" data-marker></span>
        </div>
      </div>
    </div>
    <p><label>Full steering angle <input data-range type="range" min="15" max="80" value="35"> <output data-range-value>35&deg;</output></label></p>
    <p><label>Dead zone <input data-deadzone type="range" min="0" max="10" value="3"> <output data-deadzone-value>3&deg;</output></label></p>
    <p><label><input data-invert type="checkbox"> Invert steering</label></p>
    <p role="status" data-status>Tilt steering is off.</p>`;
  const uiPermissionHelp = card.querySelector('details');
  card.insertAdjacentHTML('beforeend', `<fieldset><legend>Dynamic HUD rotation (experimental)</legend>
    <label><input type="checkbox" data-hud> Dynamic HUD rotation</label>
    <p><label>Rotation intensity <input type="range" data-hud-int min="0" max="100" value="100"> <output data-hud-int-out>100%</output></label></p>
    <p><label>Maximum HUD rotation <input type="range" data-hud-max min="5" max="80" value="35"> <output data-hud-max-out>35&deg;</output></label></p>
    <label><input type="checkbox" data-hud-scene> Rotate 3D scene</label>
  </fieldset>`);
  panel.append(card);
  const get = name => card.querySelector(`[data-${name}]`);
  const enable = get('enable'), calibrate = get('center'), status = get('status');
  const range = get('range'), deadZone = get('deadzone'), invert = get('invert');
  const calibration = get('calibration'), ready = get('ready'), cancel = get('cancel');
  const instructions = get('instructions'), countdown = get('countdown'), preview = get('preview');
  const meter = get('meter'), marker = get('marker');
  let capture = null, previewFrame = null;
  const orientation = window.screen.orientation;
  const screenAngle = () => ((Number(orientation?.angle ?? window.orientation ?? 0) % 360) + 360) % 360;
  let enabled = false, sample = null, center = null, angle = screenAngle(), rotated = false;
  let sampleAt = -Infinity, filtered = 0, lastRead = null, timer = null;
  const report = text => { if (status.textContent !== text) status.textContent = text; };
  function previewSteering() {
    if (preview.hidden || previewFrame !== null) return;
    previewFrame = requestAnimationFrame(() => {
      previewFrame = null;
      if (preview.hidden) return;
      const limit = Number(range.value);
      const value = sample !== null && center !== null && performance.now() - sampleAt <= FRESH_MS
        ? Math.round(tiltAxis(sample, center, Number(deadZone.value), limit, invert.checked)) : 0;
      meter.style.width = `${100 * limit / MAX_RANGE}%`;
      marker.style.left = `${50 + value / 2}%`;
      meter.setAttribute('aria-valuenow', String(value));
    });
  }
  function stopCapture() {
    if (capture) clearInterval(capture.timer);
    capture = null;
    ready.disabled = false;
  }
  function resetCalibrationUI() {
    stopCapture();
    calibration.hidden = true;
    preview.hidden = true;
    if (previewFrame !== null) cancelAnimationFrame(previewFrame);
    previewFrame = null;
    countdown.textContent = '';
  }
  function finishCapture() {
    const now = performance.now();
    const recent = capture.samples.filter(item => now - item.at <= FRESH_MS);
    stopCapture();
    if (sample === null || !recent.length) {
      countdown.textContent = 'No recent reading. Hold the phone facing you and try again.';
      return;
    }
    // Circular mean avoids an incorrect center if samples straddle +/-180 degrees.
    const x = recent.reduce((sum, item) => sum + Math.cos(item.roll * RAD), 0);
    const y = recent.reduce((sum, item) => sum + Math.sin(item.roll * RAD), 0);
    center = Math.atan2(y, x) / RAD;
    filtered = 0; lastRead = null; rotated = false;
    instructions.hidden = ready.hidden = cancel.hidden = true;
    countdown.textContent = 'Calibration complete.';
    preview.hidden = false;
    report('Center calibrated. Tilt steering is active.');
    previewSteering();
  }
  function tickCapture() {
    rotate();
    if (!capture) return;
    const remaining = capture.until - performance.now();
    if (remaining <= 0) { finishCapture(); return; }
    const text = `Hold still: ${Math.ceil(remaining / 1000)}`;
    if (countdown.textContent !== text) countdown.textContent = text;
  }
  function clearSample() {
    sample = null; sampleAt = -Infinity; filtered = 0; lastRead = null;
    previewSteering();
  }
  function rotate() {
    const next = screenAngle();
    if (next === angle) return;
    angle = next; center = null; rotated = true; resetCalibrationUI(); clearSample();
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
    sample = roll; sampleAt = performance.now();
    if (capture) {
      // Keep only the final half-second, and bound storage even on fast sensors.
      capture.samples.push({ roll, at: sampleAt });
      while (capture.samples.length > 120 || sampleAt - capture.samples[0].at > FRESH_MS) capture.samples.shift();
    }
    previewSteering();
    report(center !== null ? 'Tilt steering is active.' : rotated
      ? 'Screen rotated. Hold the phone steady and select Calibrate center.'
      : 'Hold the phone steady and select Calibrate center.');
  }
  function suspend() {
    if (capture) {
      stopCapture();
      countdown.textContent = 'Calibration paused. Select the ready button to try again.';
    }
    clearSample(); report('Waiting for a fresh motion reading.');
  }
  function visibility() { if (document.hidden) suspend(); }
  const listeners = [
    [window, 'deviceorientation', receive], [window, 'blur', suspend],
    [window, 'orientationchange', rotate], [orientation, 'change', rotate],
    [document, 'visibilitychange', visibility],
  ];
  function stop() {
    enabled = false;
    for (const [target, event, handler] of listeners) target?.removeEventListener(event, handler);
    clearTimeout(timer); resetCalibrationUI(); clearSample(); center = null; rotated = false;
    calibrate.disabled = true;
    enable.textContent = 'Enable tilt steering'; report('Tilt steering is off.');
  }
  enable.addEventListener('click', async () => {
    if (enabled) { stop(); saveTiltPreferences(false); return; }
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
      enabled = true; angle = screenAngle(); calibrate.disabled = false;
      saveTiltPreferences(true);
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
    rotate();
    resetCalibrationUI();
    calibration.hidden = false;
    instructions.hidden = ready.hidden = cancel.hidden = false;
    ready.focus({ preventScroll: true });
  });
  cancel.addEventListener('click', resetCalibrationUI);
  ready.addEventListener('click', () => {
    if (!enabled || capture || document.hidden) return;
    rotate();
    if (calibration.hidden) return;
    ready.disabled = true;
    capture = { until: performance.now() + CALIBRATION_MS, samples: [], timer: setInterval(tickCapture, 100) };
    tickCapture();
  });
  invert.addEventListener('change', previewSteering);
  for (const [name, slider] of [['range', range], ['deadzone', deadZone]]) {
    slider.addEventListener('input', () => { get(`${name}-value`).textContent = `${slider.value}\u00b0`; previewSteering(); });
  }
  const hud = get('hud'), hudInt = get('hud-int'), hudMax = get('hud-max');
  for (const [input, output, suffix] of [[hudInt, get('hud-int-out'), '%'], [hudMax, get('hud-max-out'), String.fromCharCode(176)]]) {
    input.addEventListener('input', () => { output.textContent = input.value + suffix; });
  }
  // Retain preferences across reloads, but never reuse a physical calibration.
  const tiltKey = 'scudplus-tilt-preferences-v1';
  const scene = get('hud-scene');
  let wantsMotion = false;
  const sliders = [[range, 'range', 15, 80], [deadZone, 'deadzone', 0, 10],
    [hudInt, 'intensity', 0, 100], [hudMax, 'limit', 5, 80]];
  function saveTiltPreferences(motion = wantsMotion) {
    wantsMotion = motion;
    try { localStorage.setItem(tiltKey, JSON.stringify({motion,
      range: Number(range.value), deadzone: Number(deadZone.value), invert: invert.checked,
      hud: hud.checked, intensity: Number(hudInt.value), limit: Number(hudMax.value), scene: scene.checked})); } catch {}
  }
  try {
    const saved = JSON.parse(localStorage.getItem(tiltKey) || '{}') || {};
    wantsMotion = saved.motion === true;
    for (const [input, key, min, max] of sliders) {
      if (typeof saved[key] === 'number' && Number.isFinite(saved[key])) input.value = String(clamp(saved[key], min, max));
      input.dispatchEvent(new Event('input'));
    }
    invert.checked = saved.invert === true;
    hud.checked = saved.hud === true;
    scene.checked = saved.scene === true;
  } catch { /* Keep defaults when storage is unavailable. */ }
  for (const [input] of sliders) input.addEventListener('change', () => saveTiltPreferences());
  for (const input of [invert, hud, scene]) input.addEventListener('change', () => saveTiltPreferences());
  if (wantsMotion) {
    // Permission-gated browsers require a real user gesture. Never fake permission.
    if (window.isSecureContext && window.DeviceOrientationEvent && typeof window.DeviceOrientationEvent.requestPermission !== 'function') {
      enable.click();
      report('Motion preference restored. Calibrate center before driving.');
    } else {
      report('Motion preference saved. Select Enable tilt steering to resume, then calibrate center.');
    }
  }
  return { hudRotation() {
    if (!hud.checked || !enabled || capture || document.hidden || center === null || sample === null || performance.now() - sampleAt > FRESH_MS) return null;
    const delta = ((sample - center + 540) % 360) - 180;
    const limit = Number(hudMax.value);
    return { angle: clamp(delta * Number(hudInt.value) / 100, -limit, limit), limit, scene: get('hud-scene').checked };
  }, read() {
    if (!enabled || document.hidden || capture) return 0;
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
