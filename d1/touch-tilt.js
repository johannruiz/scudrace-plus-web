// Relative orientation only: no compass or synthetic gamepad is needed.
const RAD = Math.PI / 180;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

export function screenRoll(beta, gamma, angle) {
  if (![beta, gamma, angle].every(Number.isFinite)) return null;
  // Project world-up onto the device plane, then rotate into screen coordinates.
  const x = -Math.cos(beta * RAD) * Math.sin(gamma * RAD);
  const y = Math.sin(beta * RAD);
  if (Math.hypot(x, y) < 0.25) return null; // Unstable when the phone is nearly flat.
  const c = Math.cos(angle * RAD), s = Math.sin(angle * RAD);
  return Math.atan2(y * s - x * c, x * s + y * c) / RAD;
}

export function tiltAxis(roll, center, deadzone, range, invert) {
  const delta = ((roll - center + 540) % 360) - 180;
  const magnitude = clamp((Math.abs(delta) - deadzone) / Math.max(1, range - deadzone), 0, 1);
  return Math.sign(delta) * magnitude * (invert ? -100 : 100) || 0;
}

export function createTouchTilt(panel) {
  const ui = document.createElement('section');
  ui.className = 'input-preview-card';
  ui.innerHTML = `<h3>Tilt steering</h3>
    <p>Hold your phone at a comfortable driving angle, then calibrate. Touch steering stays available.</p>
    <button class="input-reset" type="button" data-enable>Enable tilt steering</button>
    <button class="input-reset" type="button" data-center disabled>Calibrate center</button>
    <p><label>Full steering angle <input data-range type="range" min="15" max="60" value="35"> <output data-range-value>35°</output></label></p>
    <p><label>Dead zone <input data-deadzone type="range" min="0" max="10" value="3"> <output data-deadzone-value>3°</output></label></p>
    <p><label><input data-invert type="checkbox"> Invert steering</label></p>
    <p role="status" data-status>Tilt steering is off.</p>`;
  panel.append(ui);
  const get = name => ui.querySelector(`[data-${name}]`);
  const enable = get('enable'), calibrate = get('center'), status = get('status');
  const range = get('range'), deadzone = get('deadzone'), invert = get('invert');
  const orientation = window.screen.orientation;
  const screenAngle = () => orientation?.angle ?? window.orientation ?? 0;
  let enabled = false, sample = null, center = null, angle = screenAngle();
  let timer = null, filtered = 0, lastRead = null, needsRecalibration = false;
  const report = text => { if (status.textContent !== text) status.textContent = text; };
  function clearSample() {
    sample = null; filtered = 0; lastRead = null; calibrate.disabled = true;
  }
  function rotate() {
    const next = screenAngle();
    if (angle === next) return;
    angle = next; center = null; clearSample();
    needsRecalibration = true;
    if (enabled) report('Screen rotated. Hold the phone steady and select Calibrate center.');
  }
  function receive(event) {
    if (document.hidden) return;
    rotate();
    sample = screenRoll(event.beta, event.gamma, angle);
    if (sample === null) {
      clearSample();
      report('No usable tilt reading. Hold the phone more upright or use touch steering.');
      return;
    }
    clearTimeout(timer);
    calibrate.disabled = false;
    report(needsRecalibration ? 'Screen rotated. Hold the phone steady and select Calibrate center.' :
      center === null ? 'Hold the phone steady and select Calibrate center.' : 'Tilt steering is active.');
  }
  function suspend() {
    clearSample();
    if (enabled) report('Waiting for a fresh motion reading.');
  }
  function visibility() { if (document.hidden) suspend(); }
  function stop() {
    enabled = false;
    window.removeEventListener('deviceorientation', receive);
    window.removeEventListener('blur', suspend);
    window.removeEventListener('orientationchange', rotate);
    orientation?.removeEventListener('change', rotate);
    document.removeEventListener('visibilitychange', visibility);
    clearTimeout(timer); clearSample(); center = null; needsRecalibration = false;
    enable.textContent = 'Enable tilt steering';
    report('Tilt steering is off.');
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
      // Permission, when required, must be requested from the button gesture.
      if (typeof sensor.requestPermission === 'function' && await sensor.requestPermission() !== 'granted') {
        report('Motion access was denied. Touch steering is still available.');
        return;
      }
      enabled = true; angle = screenAngle();
      enable.textContent = 'Disable tilt steering';
      report('Waiting for motion data. Hold the phone upright and tilt it slightly.');
      window.addEventListener('deviceorientation', receive);
      window.addEventListener('blur', suspend);
      window.addEventListener('orientationchange', rotate);
      orientation?.addEventListener('change', rotate);
      document.addEventListener('visibilitychange', visibility);
      timer = setTimeout(() => report('No usable motion data yet. Check browser sensor settings or use touch steering.'), 2500);
    } catch {
      stop(); report('Could not access motion data. Touch steering is still available.');
    } finally { enable.disabled = false; }
  });
  calibrate.addEventListener('click', () => {
    rotate(); // Reject a sample from the previous screen orientation.
    if (!enabled || sample === null) return;
    center = sample; filtered = 0; lastRead = null; needsRecalibration = false;
    report('Center calibrated. Tilt steering is active.');
  });
  for (const [name, slider] of [['range', range], ['deadzone', deadzone]]) {
    slider.addEventListener('input', () => { get(`${name}-value`).textContent = `${slider.value}°`; });
  }
  return { read() {
    if (!enabled || document.hidden) return 0;
    rotate();
    if (sample === null || center === null) return 0;
    const now = performance.now();
    const dt = lastRead === null ? 16 : clamp(now - lastRead, 0, 50);
    lastRead = now;
    const target = tiltAxis(sample, center, Number(deadzone.value), Number(range.value), invert.checked);
    // Smooth by elapsed time, not by the browser's sensor event frequency.
    filtered += (target - filtered) * (1 - Math.exp(-dt / 45));
    return Math.round(filtered) || 0;
  } };
}
