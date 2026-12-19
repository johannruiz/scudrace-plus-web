// Experimental Sony controller motion input through WebHID.
// WebHID omits the report ID from InputReportEvent.data.
const devices = new Map([
  [0x0ce6, { usb: { report: 1, length: 63, offset: 15 }, bluetooth: { report: 49, length: 77, offset: 17 } }],
  [0x0df2, { usb: { report: 1, length: 63, offset: 15 }, bluetooth: { report: 49, length: 77, offset: 17 } }],
  [0x05c4, { usb: { report: 1, length: 63, offset: 12 }, bluetooth: { report: 17, length: 77, offset: 14 } }],
  [0x09cc, { usb: { report: 1, length: 63, offset: 12 }, bluetooth: { report: 17, length: 77, offset: 14 } }],
]);
const DEBUG = true;
// Use console.info so diagnostics remain visible when DevTools hides Verbose messages.
const debug = (...args) => { if (DEBUG) console.info('[Controller Tilt]', ...args); };
debug('Module evaluated');
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const wrap = value => ((value + 540) % 360) - 180;

// DS4 Bluetooth Feature Report 0x05 calibration layout, documented by
// the Linux hid-sony driver. WebHID includes the report ID in feature data.
function readInt16LE(bytes, offset) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getInt16(offset, true);
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function parseDs4Calibration(data) {
  if (!data || ![37, 41].includes(data.byteLength)) {
    return { calibration: null, reason: 'unexpected-feature-report-length' };
  }
  const reportId = data.getUint8(0);
  if ((reportId === 0x05 && data.byteLength !== 41) ||
      (reportId === 0x02 && data.byteLength !== 37) ||
      ![0x02, 0x05].includes(reportId)) {
    return { calibration: null, reason: 'unexpected-feature-report-format' };
  }

  let actualCrc = null;
  let expectedCrc = null;
  if (reportId === 0x05) {
    const bytes = Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    expectedCrc = (bytes[37] | (bytes[38] << 8) | (bytes[39] << 16) | (bytes[40] << 24)) >>> 0;
    actualCrc = crc32([0xa3, ...bytes.slice(0, 37)]);
    if (actualCrc !== expectedCrc) {
      return { calibration: null, reason: 'feature-report-crc-mismatch', expectedCrc, actualCrc };
    }
  }

  const s16 = offset => readInt16LE(data, offset);
  const gyroSpeed2x = s16(19) + s16(21);
  const gyro = {
    bias: s16(5),
    // USB 0x02 interleaves each axis' positive/negative endpoints.
    // Bluetooth 0x05 groups all positive endpoints before negatives.
    plus: s16(reportId === 0x05 ? 11 : 15),
    minus: s16(17),
    speed2x: gyroSpeed2x,
  };
  const accelerometer = [0, 1, 2].map(axis => {
    const plus = s16(23 + axis * 4);
    const minus = s16(25 + axis * 4);
    return { bias: plus - (plus - minus) / 2, plus, minus, range: plus - minus };
  });

  if (!gyroSpeed2x || gyro.plus === gyro.minus ||
      accelerometer.some(axis => !Number.isFinite(axis.range) || Math.abs(axis.range) < 100)) {
    return { calibration: null, reason: 'invalid-calibration-values', expectedCrc, actualCrc };
  }
  return {
    calibration: {
      source: reportId === 0x05 ? 'DualShock 4 Bluetooth Feature Report 0x05' : 'DualShock 4 USB Feature Report 0x02',
      gyro, accelerometer, crc32: actualCrc,
    },
    reason: null,
    expectedCrc,
    actualCrc,
  };
}

// Decode the motion fields shared by USB and Bluetooth input reports.
// Bluetooth adds transport headers before the common sensor fields.
function inspectReport(productId, reportId, data, calibration = null) {
  const formats = devices.get(productId);
  if (!formats) return { motion: null, reason: 'unsupported-product', format: null };
  // Some DS4-compatible Bluetooth controllers expose a 546-byte WebHID buffer,
  // even though the standard 0x11 report occupies only 77 bytes without its ID.
  // Accept that padded form only when every byte after the standard report is zero.
  const format = Object.values(formats).find(item => {
    if (item.report !== reportId) return false;
    if (item.length === data.byteLength) return true;
    if (item.report !== 17 || data.byteLength !== 546) return false;
    for (let i = item.length; i < data.byteLength; i++) {
      if (data.getUint8(i) !== 0) return false;
    }
    return true;
  });
  if (!format) return { motion: null, reason: 'report-format-or-length-mismatch', format: null };

  const offset = format.offset;
  const rawGyro = data.getInt16(offset + 4, true);
  const rawAccel = [
    data.getInt16(offset + 6, true),
    data.getInt16(offset + 8, true),
    data.getInt16(offset + 10, true),
  ];
  const accel = rawAccel.map((raw, axis) => {
    const axisCalibration = calibration?.accelerometer?.[axis];
    if (!axisCalibration || !axisCalibration.range) return raw / 8192;
    // Match the kernel's DS4 normalization: +/-2G calibration span maps to 4G.
    return (raw - axisCalibration.bias) * (2 / axisCalibration.range);
  });
  const [accelX, accelY, accelZ] = accel;
  const gravity = Math.hypot(accelX, accelY, accelZ);
  const horizontalGravity = Math.hypot(accelX, accelY);
  const gyroRate = calibration?.gyro
    ? -((rawGyro - calibration.gyro.bias) * calibration.gyro.speed2x /
        (calibration.gyro.plus - calibration.gyro.minus))
    : -rawGyro / 16;

  // Real movement can temporarily push the acceleration magnitude above 1G.
  // Reject only impossible/degenerate samples; the complementary filter below
  // combines the accelerometer angle with the calibrated gyro rate.
  const motion = horizontalGravity < 0.25 || gravity < 0.25 || gravity > 3.6
    ? null
    : {
        angle: Math.atan2(accelX, accelY) * 180 / Math.PI,
        rate: gyroRate,
      };
  return {
    motion,
    reason: motion ? null : 'acceleration-out-of-range',
    format: { ...format },
    calibrationApplied: !!calibration,
    sensor: {
      rawGyro,
      rawAccel,
      accelX, accelY, accelZ, horizontalGravity, gravity,
      gyroRate,
    },
  };
}

export function decode(productId, reportId, data, calibration = null) {
  return inspectReport(productId, reportId, data, calibration).motion;
}

export function createControllerTilt(panel, { getPad, canDrive }) {
  debug('Creating controller tilt controls', { panelFound: !!panel });
  const card = document.createElement('details');
  card.style.gridColumn = '1/-1';
  card.style.order = '5';
  card.className = 'input-preview-card';
  card.innerHTML = `<summary>Controller Tilt Steering (Experimental)</summary>
    <p>DualSense and DualShock 4 over USB or Bluetooth. Select your active controller first. Disconnect other Sony controllers during testing. Settings are saved automatically; reconnect and recalibrate each session.</p>
    <button type="button" data-connect>Connect controller</button>
    <button type="button" data-export>Export debug log (.json)</button>
    <label><input type="checkbox" data-on> Enable controller tilt steering</label>
    <p data-status role="status">Disconnected</p>
    <button type="button" data-cal>Calibrate center</button>
    <p data-guide hidden>Hold the controller upright like a wheel, level and still.</p>
    <button type="button" data-ready hidden style="background:green;color:white">I'm ready</button>
    <meter data-meter min="-100" max="100" value="0" style="width:100%"></meter>
    <output data-value>0%</output>
    <p><label>Full steering angle <input data-range type="range" min="15" max="80" value="35"><output data-rangeout></output></label></p>
    <p><label>Dead zone <input data-dead type="range" min="0" max="10" value="3"><output data-deadout></output></label></p>
    <label><input data-invert type="checkbox"> Invert steering</label>
    <p><label><input data-hud type="checkbox"> Dynamic HUD rotation (controller override)</label>
    <small>When off, enabled Mobile Tilt Steering HUD preferences are inherited, including intensity, rotation limit and 3D scene rotation.</small></p>
    <p><label>Intensity <input data-int type="range" min="0" max="100" value="100"><output data-intout></output></label></p>
    <p><label>Maximum rotation <input data-limit type="range" min="5" max="80" value="35"><output data-limitout></output></label></p>
    <label><input data-scene type="checkbox"> Rotate 3D scene</label>`;
  panel.append(card);

  const query = key => card.querySelector(`[data-${key}]`);
  const status = message => { query('status').textContent = message; };
  const keys = ['on', 'range', 'dead', 'invert', 'hud', 'int', 'limit', 'scene'];
  const config = {};
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem('scud-controller-tilt-v1')) || {}; } catch {}

  function persist() {
    saved = { ...config };
    try { localStorage.setItem('scud-controller-tilt-v1', JSON.stringify(config)); } catch {}
  }
  function sync() {
    for (const key of keys) {
      const element = query(key);
      config[key] = element.type === 'checkbox' ? element.checked : +element.value;
      if (query(key + 'out')) query(key + 'out').textContent = element.value;
    }
  }
  for (const key of keys) {
    const element = query(key);
    if (element.type === 'checkbox') element.checked = saved[key] === true;
    else if (Number.isFinite(saved[key])) element.value = String(clamp(saved[key], +element.min, +element.max));
    element.oninput = sync;
    element.onchange = () => { sync(); persist(); };
  }
  sync();

  let device = null, identity = '', roll = null, center = null;
  let last = -Infinity, timer = null, busy = false, paint = 0, filtered = 0;
  const padKey = pad => pad ? `${pad.index}:${pad.id}` : '';
  const fresh = () => !!device?.opened && !document.hidden && padKey(getPad()) === identity &&
    roll !== null && performance.now() - last < 250;
  const value = () => config.on && fresh() && center !== null && !timer
    ? Math.round(Math.sign(wrap(roll - center)) *
      clamp((Math.abs(wrap(roll - center)) - config.dead) / Math.max(1, config.range - config.dead), 0, 1) *
      (config.invert ? -100 : 100))
    : null;

  let sumX = 0, sumY = 0, samples = 0;
  let reportCount = 0, lastReportDebug = 0, decodeMisses = 0;
  const debugReports = [];
  const MAX_DEBUG_REPORTS = 300;
  let featureReportLog = null;
  let sensorCalibration = null;
  let calibrationDiagnostics = null;
  let lastDecodeDetails = null;

  const bytesToArray = data => Array.from(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  const getGamepadSnapshot = () => {
    const pad = getPad();
    return pad ? {
      id: pad.id,
      index: pad.index,
      mapping: pad.mapping,
      connected: pad.connected,
      axes: Array.from(pad.axes || []),
      buttons: Array.from(pad.buttons || [], button => ({
        value: button.value,
        pressed: button.pressed,
        touched: button.touched,
      })),
    } : null;
  };

  query('export').onclick = () => {
    const payload = {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      userAgent: navigator.userAgent,
      page: location.href,
      visibilityState: document.visibilityState,
      controller: device ? {
        productName: device.productName,
        vendorId: '0x' + device.vendorId.toString(16).padStart(4, '0'),
        productId: '0x' + device.productId.toString(16).padStart(4, '0'),
        opened: device.opened,
        collections: device.collections?.map(collection => ({
          usagePage: collection.usagePage,
          usage: collection.usage,
          inputReports: collection.inputReports?.map(report => ({
            reportId: report.reportId,
            items: report.items?.map(item => ({
              reportSize: item.reportSize,
              reportCount: item.reportCount,
              usage: item.usages,
              logicalMinimum: item.logicalMinimum,
              logicalMaximum: item.logicalMaximum,
            })),
          })),
          featureReports: collection.featureReports?.map(report => report.reportId),
        })),
      } : null,
      gamepad: getGamepadSnapshot(),
      counters: { received: reportCount, decodeMisses, captured: debugReports.length, captureLimit: MAX_DEBUG_REPORTS },
      state: { identity, roll, center, lastReportAgeMs: Number.isFinite(last) ? performance.now() - last : null, calibrationSamples: samples, settings: { ...config } },
      featureReport: featureReportLog,
      calibration: sensorCalibration,
      calibrationDiagnostics,
      lastDecodeDetails,
      reports: debugReports,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'controller-tilt-debug-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    status('Debug log exported: ' + debugReports.length + ' reports.');
    debug('Debug log exported', { reports: debugReports.length, decodeMisses });
  };

  function receive(event) {
    if (event.device !== device || document.hidden) return;
    reportCount++;
    const debugNow = performance.now();
    const shouldLog = DEBUG && (debugNow - lastReportDebug >= 1000 || reportCount === 1);
    const details = inspectReport(device.productId, event.reportId, event.data, sensorCalibration);
    const motion = details.motion;
    lastDecodeDetails = details;
    debugReports.push({
      sequence: reportCount,
      elapsedMs: Math.round(performance.now()),
      reportId: event.reportId,
      byteLength: event.data.byteLength,
      bytes: bytesToArray(event.data),
      decode: details,
      gamepad: getGamepadSnapshot(),
    });
    if (debugReports.length > MAX_DEBUG_REPORTS) debugReports.shift();
    if (shouldLog) {
      lastReportDebug = debugNow;
      const bytes = event.data;
      debug('Input report', {
        count: reportCount,
        reportId: event.reportId,
        byteLength: bytes.byteLength,
        productId: '0x' + device.productId.toString(16).padStart(4, '0'),
        prefix: Array.from(new Uint8Array(bytes.buffer, bytes.byteOffset, Math.min(26, bytes.byteLength))),
        tail: bytes.byteLength >= 4 ? Array.from(new Uint8Array(bytes.buffer, bytes.byteOffset + bytes.byteLength - 4, 4)) : [],
        decoded: motion,
        decodeReason: details.reason,
        sensor: details.sensor,
        format: details.format,
      });
    }
    if (!motion) {
      decodeMisses++;
      if (shouldLog) debug('Report received but decode() returned null', { decodeMisses });
      return;
    }
    if (shouldLog) debug('Motion decoded', motion);

    const now = performance.now();
    const delta = (now - last) / 1000;
    roll = roll === null || delta > 0.25
      ? motion.angle
      : wrap(roll + motion.rate * delta + wrap(motion.angle - roll - motion.rate * delta) * (1 - Math.exp(-delta / 0.08)));
    last = now;

    if (timer) {
      sumX += Math.cos(roll * Math.PI / 180);
      sumY += Math.sin(roll * Math.PI / 180);
      samples++;
    }
  }

  function cancelCalibration() {
    clearInterval(timer);
    timer = null;
    query('ready').disabled = false;
  }

  async function disconnect() {
    cancelCalibration();
    const current = device;
    device = null;
    roll = center = null;
    filtered = 0;
    if (current) {
      current.removeEventListener('inputreport', receive);
      try { await current.close(); } catch {}
    }
    query('connect').textContent = 'Connect controller';
    status('Disconnected; analog controls remain available.');
  }

  query('connect').onclick = async () => {
    debug('Connect button clicked', { busy, hidAvailable: !!navigator.hid, currentDeviceConnected: !!device });
    if (busy) return;
    busy = true;
    try {
      if (device) {
        await disconnect();
        return;
      }
      if (!navigator.hid) {
        status('WebHID unavailable. Use a supported desktop browser over HTTPS or localhost.');
        return;
      }

      debug('Opening WebHID device picker');
      const [selected] = await navigator.hid.requestDevice({
        filters: [...devices.keys()].map(productId => ({ vendorId: 0x054c, productId })),
      });
      if (!selected) {
        debug('WebHID device picker closed without a selection');
        return;
      }

      const pad = getPad();
      debug('HID device selected', {
        productName: selected.productName,
        vendorId: '0x' + selected.vendorId.toString(16).padStart(4, '0'),
        productId: '0x' + selected.productId.toString(16).padStart(4, '0'),
        opened: selected.opened,
        collections: selected.collections?.map(collection => ({
          usagePage: collection.usagePage,
          usage: collection.usage,
          inputReports: collection.inputReports?.map(report => ({ reportId: report.reportId, items: report.items?.length })),
          featureReports: collection.featureReports?.map(report => report.reportId),
        })),
      });
      debug('Selected Gamepad API device', pad ? { id: pad.id, index: pad.index, mapping: pad.mapping, axes: Array.from(pad.axes || []), buttons: pad.buttons?.length } : null);
      const padName = pad?.id.toLowerCase() || '';
      if (!pad || !/(054c|sony|dualshock|dualsense|playstation)/i.test(padName)) {
        status('Select the Sony gamepad in Active controller first.');
        return;
      }

      if (!selected.opened) await selected.open();
      device = selected;
      identity = padKey(pad);

      // Sony controllers can send reduced Bluetooth input reports until the
      // calibration feature report is requested. The same report ID is used
      // by DualSense and DualShock 4 Bluetooth connections.
      selected.addEventListener('inputreport', receive);
      let calibrationWarning = '';
      if (typeof selected.receiveFeatureReport === 'function') {
        const attempts = [];
        for (const reportId of [0x05, 0x02]) {
          try {
            const feature = await selected.receiveFeatureReport(reportId);
            if (!feature) {
              attempts.push({ reportId, reason: 'empty-feature-report' });
              continue;
            }
            const parsed = parseDs4Calibration(feature);
            attempts.push({
              reportId,
              byteLength: feature.byteLength,
              bytes: bytesToArray(feature),
              reason: parsed.reason,
              applied: !!parsed.calibration,
              expectedCrc: parsed.expectedCrc,
              actualCrc: parsed.actualCrc,
            });
            if (parsed.calibration) {
              sensorCalibration = parsed.calibration;
              break;
            }
          } catch (error) {
            attempts.push({ reportId, error: error.message });
          }
        }
        featureReportLog = attempts;
        calibrationDiagnostics = {
          applied: !!sensorCalibration,
          source: sensorCalibration?.source || null,
          reason: sensorCalibration ? null : attempts.map(item => item.reason || item.error).filter(Boolean).join('; ') || 'calibration-unavailable',
        };
        debug('Controller sensor calibration', {
          ...calibrationDiagnostics,
          calibration: sensorCalibration,
          attempts: attempts.map(({ bytes, ...item }) => item),
        });
        if (!sensorCalibration) {
          calibrationWarning = ' Sensor calibration unavailable; using default DS4 scaling.';
        }
      }

      if (typeof saved.invert !== 'boolean') {
        query('invert').checked = ![0x0ce6, 0x0df2].includes(selected.productId);
        sync();
      }
      persist();
      query('connect').textContent = 'Disconnect controller';
      debug('Controller connected; listening for inputreport events', { identity, reportCount, calibrationWarning });
      status('Connected. Waiting for USB or Bluetooth motion reports; calibrate when the meter responds.' + calibrationWarning);
    } catch (error) {
      status('Connection failed: ' + error.message);
    } finally {
      busy = false;
    }
  };

  navigator.hid?.addEventListener('disconnect', event => {
    if (event.device === device) void disconnect();
  });

  query('cal').onclick = () => {
    if (!fresh()) {
      status('No recent motion data. Check the controller connection and try again.');
      return;
    }
    debug('Calibration requested', { fresh: fresh(), roll, lastReportAgeMs: performance.now() - last });
    query('guide').hidden = query('ready').hidden = false;
  };

  query('ready').onclick = () => {
    if (!fresh() || timer) return;
    center = null;
    sumX = sumY = samples = 0;
    query('ready').disabled = true;
    const end = performance.now() + 3000;
    timer = setInterval(() => {
      if (!fresh()) {
        cancelCalibration();
        status('Motion data lost. Retry calibration.');
        return;
      }
      const remaining = end - performance.now();
      if (remaining > 0) {
        status('Hold still: ' + Math.ceil(remaining / 1000));
        return;
      }
      cancelCalibration();
      if (samples < 10 || Math.hypot(sumX, sumY) / samples < 0.99) {
        status('Keep the controller still and retry.');
        return;
      }
      center = Math.atan2(sumY, sumX) * 180 / Math.PI;
      debug('Calibration completed', { samples, center, averageVectorStrength: Math.hypot(sumX, sumY) / samples });
      filtered = 0;
      query('guide').hidden = query('ready').hidden = true;
      persist();
      status('Calibrated. Enable steering.');
    }, 100);
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelCalibration();
      roll = null;
    }
  });

  return {
    update(now) {
      if (!card.open || card.closest('[hidden]') || now - paint < 100) return;
      paint = now;
      const current = value() ?? 0;
      query('meter').value = current;
      query('value').textContent = current + '%';
    },
    get active() { return config.on && canDrive() && value() !== null; },
    read(analog) {
      if (!this.active || Math.abs(analog) > 8) {
        filtered = analog;
        return analog;
      }
      filtered += (value() - filtered) * 0.32;
      return Math.round(filtered);
    },
    hudRotation(shared) {
      if (!this.active) return null;
      const hud = config.hud ? { intensity: config.int, limit: config.limit, scene: config.scene } : shared;
      if (!hud) return null;
      const limit = clamp(Number(hud.limit) || 35, 5, 80);
      const intensity = clamp(Number(hud.intensity) || 0, 0, 100);
      return {
        angle: clamp(wrap(roll - center) * intensity / 100, -limit, limit),
        limit,
        scene: !!hud.scene,
      };
    },
  };
}
