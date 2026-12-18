// Daytona USA 2 WebGPU renderer (Claude 2026-11-11).
// JS half of the render port: consumes the per-field frame packet prepared in
// WASM by web/native/web_bridge.cpp (scene vertices, viewports with their
// draw decisions, dirty texture rows, 2D layers) and draws it the way
// LostWorldNative r3d_renderer.cpp record_world + compose do for Daytona 2.
// Optimizations kept from native: vertex upload only for new scenes, texture
// RAM upload by changed row runs, 2D layers only when recomposed, one uniform
// upload per frame (dynamic offsets), render targets sized to the window.

const SCREEN_W = 496, SCREEN_H = 384, BACK_W = 896;
const TILEGEN_SIZE = 0x190000, TILE_CHUNK = 4096, TILE_CHUNKS = TILEGEN_SIZE / TILE_CHUNK;
const VERTEX_BYTES = 80, VIEWPORT_FLOATS = 56, DRAW_STRIDE = 256;
// GPU vertex transform (web_bridge.cpp WebFrame 29..38, r3d_scene.h): refs,
// model-space vertices kept across frames, instances, colour-table entries.
const STATIC_BLOCK = 65536;   // r3d_scene.h R3D_STATIC_BLOCK
const PACKET_WORDS = 44, REF_BYTES = 8, STATIC_BYTES = 96, INSTANCE_BYTES = 80;

export function computeLayout(winW, winH, maxAspect) {   // r3d_renderer.cpp compute_layout
  const aspect = winH > 0 ? winW / winH : 4 / 3;
  const maxW = SCREEN_H * Math.max(maxAspect, SCREEN_W / SCREEN_H);
  const viewW = Math.min(Math.max(SCREEN_H * aspect, SCREEN_W), maxW);
  const scale = Math.min(winW / viewW, winH / SCREEN_H);
  return { viewW, scale, ox: (winW - viewW * scale) / 2, oy: (winH - SCREEN_H * scale) / 2, gameX0: (viewW - SCREEN_W) / 2 };
}

export class Daytona2Renderer {
  static async create(canvas, shaderBase = './shaders/', { gpuTilegen = true } = {}) {
    // step: where creation got to, for the error card (main.js errorContext, 2026-11-19).
    Daytona2Renderer.step = 'adapter';
    if (!navigator.gpu) throw new Error('WebGPU is not available in this browser');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('No WebGPU adapter');
    // Model-space vertices of the GPU transform stay resident (up to ~96 MB).
    const want = 256 << 20, limits = adapter.limits;
    Daytona2Renderer.step = 'device';
    const device = await adapter.requestDevice({ requiredLimits: {
      maxStorageBufferBindingSize: Math.min(limits.maxStorageBufferBindingSize, want),
      maxBufferSize: Math.min(limits.maxBufferSize, want) } });
    Daytona2Renderer.step = 'shader files';
    const [r3d, compose, tilegen] = await Promise.all(['r3d.wgsl', 'compose.wgsl', 'tilegen.wgsl'].map(n => fetch(shaderBase + n).then(r => r.text())));
    // The whole renderer is checked here, before the player can choose a mode
    // (2026-11-19): shaders, pipelines and targets that this browser's WebGPU
    // refuses throw now instead of leaving a black picture in a race or a room.
    for (const scope of ['validation', 'out-of-memory', 'internal']) device.pushErrorScope(scope);
    let renderer, thrown = null; Daytona2Renderer.step = 'pipelines and targets';
    try { renderer = new Daytona2Renderer(canvas, device, r3d, compose, gpuTilegen ? tilegen : null); renderer.ensureTargets(SCREEN_W, SCREEN_H); } catch (e) { thrown = e; }
    const errors = []; for (let i = 0; i < 3; i++) { const e = await device.popErrorScope(); if (e) errors.push(e.message); }
    Daytona2Renderer.step = 'checked';
    // thrown may carry no message (or be no Error at all): its type and stack go in too
    if (thrown !== null || errors.length) { device.destroy(); throw new Error('WebGPU refused the renderer: ' + (thrown !== null ? `${thrown?.name || typeof thrown}: ${thrown?.message || '(no message)'} ${String(thrown?.stack || '').split(String.fromCharCode(10))[0]}` : errors.join(' | '))); }
    return renderer;
  }
  constructor(canvas, device, r3dCode, composeCode, tilegenCode = null) {
    this.canvas = canvas; this.device = device;
    this.widescreen = true; this.renderScale = 1; this.classic = false;   // classic: original 496x384 4:3 target
    this.context = canvas.getContext('webgpu');
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device, format: this.format, alphaMode: 'opaque' });
    device.lost.then(info => console.error('[webgpu] device lost', info.message));
    this.textureRam = device.createTexture({ size: [2048, 2048], format: 'r16uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    // 2D layers: composed on the GPU by tilegen.wgsl (rgba8unorm storage
    // textures), or uploaded as BGRA images composed in WASM (CPU fallback).
    this.gpuTilegen = !!tilegenCode;
    const layerFormat = this.gpuTilegen ? 'rgba8unorm' : 'bgra8unorm';
    const layerUsage = GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | (this.gpuTilegen ? GPUTextureUsage.STORAGE_BINDING : 0);
    this.back = device.createTexture({ size: [BACK_W, SCREEN_H], format: layerFormat, usage: layerUsage });
    this.front = device.createTexture({ size: [SCREEN_W, SCREEN_H], format: layerFormat, usage: layerUsage });
    if (this.gpuTilegen) {
      const tile = device.createShaderModule({ code: tilegenCode });
      const C = GPUShaderStage.COMPUTE;
      const tileLayout = device.createBindGroupLayout({ entries: [
        { binding: 0, visibility: C, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: C, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
        { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba8unorm' } },
        { binding: 3, visibility: C, buffer: { type: 'storage' } }] });
      const pl = device.createPipelineLayout({ bindGroupLayouts: [tileLayout] });
      this.tileExtend = device.createComputePipeline({ layout: pl, compute: { module: tile, entryPoint: 'extend_pass' } });
      this.tileCompose = device.createComputePipeline({ layout: pl, compute: { module: tile, entryPoint: 'compose_pass' } });
      this.tileMemory = device.createBuffer({ size: TILEGEN_SIZE, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.tileExtension = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE });
      this.tileGroup = device.createBindGroup({ layout: tileLayout, entries: [
        { binding: 0, resource: { buffer: this.tileMemory } }, { binding: 1, resource: this.back.createView() },
        { binding: 2, resource: this.front.createView() }, { binding: 3, resource: { buffer: this.tileExtension } }] });
      this.tilePending = false;
    }
    this.vertexBuffer = null; this.vertexCapacity = 0; this.vertexCount = 0;
    this.drawBuffer = null; this.drawCapacity = 0;
    this.targetW = 0; this.targetH = 0;
    const r3d = device.createShaderModule({ code: r3dCode });
    const comp = device.createShaderModule({ code: composeCode });
    this.r3dLayout0 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } }] });
    this.r3dLayout1 = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 192 } }] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.r3dLayout0, this.r3dLayout1] });
    const storage = { type: 'read-only-storage' };
    this.r3dLayout2 = device.createBindGroupLayout({ entries: [0, 1, 2, 3, 4, 5].map(binding => ({ binding, visibility: GPUShaderStage.VERTEX, buffer: storage })) });
    const pullLayout = device.createPipelineLayout({ bindGroupLayouts: [this.r3dLayout0, this.r3dLayout1, this.r3dLayout2] });
    this.pull = { refs: null, statics: null, instances: null, cpu: null, colours: null, group: null, generation: -1, uploaded: 0 };
    this.gpuMode = false;
    const attributes = [
      { shaderLocation: 0, offset: 0, format: 'float32x3' }, { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' }, { shaderLocation: 3, offset: 32, format: 'unorm8x4' },
      { shaderLocation: 4, offset: 36, format: 'uint32' }, { shaderLocation: 5, offset: 40, format: 'uint32' },
      { shaderLocation: 6, offset: 44, format: 'float32x3' }, { shaderLocation: 7, offset: 72, format: 'float32' },
      { shaderLocation: 8, offset: 76, format: 'uint32' }];
    const pipeline = (blend, depthWrite, colorWrite, pull = false) => device.createRenderPipeline({
      layout: pull ? pullLayout : layout,
      vertex: pull ? { module: r3d, entryPoint: 'vs_gpu', buffers: [] } : { module: r3d, entryPoint: 'vs', buffers: [{ arrayStride: VERTEX_BYTES, attributes }] },
      fragment: { module: r3d, entryPoint: 'fs', targets: [{ format: 'rgba16float', writeMask: colorWrite ? GPUColorWrite.ALL : 0,
        blend: blend ? { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' } } : undefined }] },
      primitive: { topology: 'triangle-list', cullMode: 'none' },   // facing is decided on the CPU
      depthStencil: { format: 'depth32float', depthWriteEnabled: depthWrite, depthCompare: 'greater-equal' },   // reverse Z
    });
    this.opaque = pipeline(false, true, true);
    this.transDepth = pipeline(false, true, false);
    this.translucent = pipeline(true, false, true);
    this.pullPipelines = { opaque: pipeline(false, true, true, true), depth: pipeline(false, true, false, true), trans: pipeline(true, false, true, true) };
    this.composePipeline = device.createRenderPipeline({ layout: 'auto', vertex: { module: comp, entryPoint: 'vs' },
      fragment: { module: comp, entryPoint: 'fs', targets: [{ format: this.format }] }, primitive: { topology: 'triangle-list' } });
    this.nearest = device.createSampler({ magFilter: 'nearest', minFilter: 'nearest', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });
    this.linear = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
    this.composeUniform = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.textureGroup = device.createBindGroup({ layout: this.r3dLayout0, entries: [{ binding: 0, resource: this.textureRam.createView() }] });
    this.secretSheet = false; this.fullTexture = false;
    this.drawData = new Float32Array(0);
    this.stats = { draws: 0, vertexUploads: 0, textureRows: 0, layerUploads: 0 };
    this.refusals = { count: 0, at: -1e9, last: '', recent: [] }; this.broken = new Set(); this.tight = false; this.staticReset = 0; this.made = {};
  }
  // Graphics memory the browser refuses while the game runs (Claude 2026-11-20).
  // An AMD card in a launcher on a 4 GB PC refused one buffer ("Out of graphics
  // memory", CreateBuffer) at field 2235: the device was not lost and the game
  // ran on, but the page called it fatal, and the refused buffer stayed
  // invalid (no 3D until the next course). Each buffer made during play goes
  // through an out-of-memory error scope; a refused one is made again at the
  // next field (repair) with less spare room, and when it held the model
  // vertices the engine is asked for all of them again (ctl 29, r3d_scene.h
  // request_static_reset). Only refusals that keep coming reach the player
  // (onRefused). Test: ?gpurefuse=LABEL:N (main.js) refuses the Nth buffer of
  // that label in play, by destroying it (the same errors as an invalid one).
  makeBuffer(label, size, usage) {
    const device = this.device, n = this.made[label] = (this.made[label] || 0) + 1;
    device.pushErrorScope('out-of-memory');
    const buffer = device.createBuffer({ label, size, usage });
    device.popErrorScope().then(e => { if (e) this.refused(label, buffer, size, e.message); }, () => {});
    const t = Daytona2Renderer.testRefuse;
    if (t && t.label === label && t.n === n) { buffer.destroy(); setTimeout(() => this.refused(label, buffer, size, '(test: ?gpurefuse)'), 20); }
    return buffer;
  }
  refused(label, buffer, size, message) {
    const R = this.refusals, now = performance.now();
    R.count++; R.at = now; R.last = `${label}, ${(size / 1048576).toFixed(1)} MB: ${String(message).split(String.fromCharCode(10))[0]}`;
    R.recent = R.recent.filter(t => now - t < 60000); R.recent.push(now);
    this.tight = true;
    if (buffer) this.broken.add(buffer);
    console.warn(`[webgpu] graphics memory refused (${R.last}); made again at the next field, ${R.count} so far`);
    if (R.recent.length >= 4) this.onRefused?.(`${R.recent.length} refusals in a minute; last ${R.last}`);
  }
  repair() {
    if (!this.broken.size) return;
    const P = this.pull, labels = new Set([...this.broken].map(b => b.label));
    for (const name of ['refs', 'instances', 'cpu', 'colours', 'prevm']) if (this.broken.has(P[name])) { P[name] = null; P.group = null; }
    // The model vertices are uploaded once: any of this set's copies refused (a
    // larger one copies the last) means the engine must send them all again.
    if (labels.has('statics') && P.generation >= 0) {
      P.statics?.destroy(); P.statics = null; P.group = null;
      P.resetFrom = P.generation; P.generation = -1; P.uploaded = 0; this.staticReset++;
    }
    if (this.broken.has(this.vertexBuffer)) { this.vertexBuffer = null; this.vertexCapacity = 0; }
    if (this.broken.has(this.drawBuffer)) { this.drawBuffer = null; this.drawCapacity = 0; }
    for (const b of this.broken) b.destroy();
    this.broken.clear();
  }
  ensureTargets(w, h) {
    if (w === this.targetW && h === this.targetH) return;
    this.targetW = w; this.targetH = h;
    this.color?.destroy(); this.depth?.destroy();
    this.device.pushErrorScope('out-of-memory');
    this.color = this.device.createTexture({ size: [w, h], format: 'rgba16float', usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING });
    this.depth = this.device.createTexture({ size: [w, h], format: 'depth32float', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    // Reuse attachment views until their underlying textures are replaced.
    this.colorView = this.color.createView();
    this.depthView = this.depth.createView();
    this.frontView ??= this.front.createView();
    this.backView ??= this.back.createView();
    this.composeGroup = this.device.createBindGroup({ layout: this.composePipeline.getBindGroupLayout(0), entries: [
      { binding: 0, resource: this.colorView }, { binding: 1, resource: this.frontView },
      { binding: 2, resource: this.backView }, { binding: 3, resource: this.nearest },
      { binding: 4, resource: this.linear }, { binding: 5, resource: { buffer: this.composeUniform } }] });
    // Refused targets (refused above): made again at the next render.
    this.device.popErrorScope().then(e => { if (e && this.targetW === w && this.targetH === h) { this.targetW = 0; this.refused(`targets ${w}x${h}`, null, w * h * 12, e.message); } }, () => {});
  }
  // The model vertex buffer with room for `bytes`, keeping what it holds: the
  // engine no longer has those vertices (uploadPull). Scud preloads ~1 M (~97 MB)
  // in its first seconds, where Daytona USA 2 adds ~11 MB: over 48 MB, room for
  // 25% more (was 100%: a 162 MB buffer).
  growStatics(bytes) {
    const P = this.pull, old = P.statics, need = Math.max(256, bytes);
    if (old && old.size >= need) return;
    const spare = this.tight ? 1.1 : need > 48 << 20 ? 1.25 : 2;   // tight: after a refusal (makeBuffer)
    const size = Math.min(this.device.limits.maxStorageBufferBindingSize, Math.max(need * spare, 1 << 16)) + 3 & ~3;
    if (size < need) throw new Error(`[webgpu] statics: ${need} bytes over the device limit`);
    const buffer = this.makeBuffer('statics', size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC);
    if (old && P.uploaded) {   // queued after the writes that filled the old one
      const encoder = this.device.createCommandEncoder();
      encoder.copyBufferToBuffer(old, 0, buffer, 0, P.uploaded * STATIC_BYTES);
      this.device.queue.submit([encoder.finish()]);
    }
    old?.destroy(); P.statics = buffer; P.group = null;
  }
  // A storage buffer of the pull set with room for `bytes`; false if unchanged.
  ensurePull(name, bytes, spare = 1.5) {
    const b = this.pull[name], need = Math.max(256, bytes);
    if (b && b.size >= need) return false;
    b?.destroy();
    const size = Math.min(this.device.limits.maxStorageBufferBindingSize, Math.max(need * (this.tight ? 1.1 : spare), 1 << 16)) + 3 & ~3;
    if (size < need) throw new Error(`[webgpu] ${name}: ${need} bytes over the device limit`);
    this.pull[name] = this.makeBuffer(name, size, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    this.pull.group = null;
    return true;
  }
  // GPU transform: refs, instances, colours and CPU-path vertices every new
  // scene; model-space vertices only from where the GPU copy ends.
  // Scud's secret vehicles on every course (2026-11-25): Super Beginner's
  // texture RAM (2048x2048 16-bit texels, made by the engine from the ROM:
  // web_bridge.cpp build_secret_sheet, frame word 43) becomes rows 2048..4095
  // of the sheet, which r3d.wgsl samples for the polygons of those models. The
  // sheet is made again twice as tall; its first half is then sent whole.
  setSecretSheet(buffer, offset) {
    if (!this.secretSheet) {
      const old = this.textureRam;
      this.textureRam = this.device.createTexture({ size: [2048, 4096], format: 'r16uint', usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
      this.textureGroup = this.device.createBindGroup({ layout: this.r3dLayout0, entries: [{ binding: 0, resource: this.textureRam.createView() }] });
      old.destroy(); this.fullTexture = true;
    }
    this.device.queue.writeTexture({ texture: this.textureRam, origin: [0, 2048] }, buffer, { offset, bytesPerRow: 4096 }, [2048, 2048]);
    this.secretSheet = true;
    return true;
  }
  uploadPull(heap, u32) {
    const queue = this.device.queue, P = this.pull;
    // Waiting for the resend (repair): scenes of the lost set draw no 3D.
    if (P.resetFrom !== undefined) {
      if (u32[38] === P.resetFrom) { P.serial = u32[39]; this.interpOK = false; P.group = null; return; }
      P.resetFrom = undefined;
    }
    const put = (name, ptr, bytes) => { this.ensurePull(name, bytes); if (bytes) queue.writeBuffer(P[name], 0, heap.buffer, ptr, bytes); };
    put('refs', u32[31], u32[30] * REF_BYTES);
    // Display interpolation: each instance's matrix in the previous scene (packet
    // word 41) when the scene continues the one drawn before (word 40, word 39
    // is its own number): never from another one (a build the display never
    // got: models flickered and the road cracked, 2026-11-18).
    const prevSerial = P.serial; P.serial = u32[39];
    this.interpOK = this.interp && u32[40] !== 0 && u32[40] === prevSerial;
    if (this.interpOK) put('prevm', u32[41], u32[32] * 48);
    put('instances', u32[33], u32[32] * INSTANCE_BYTES);
    put('colours', u32[35], u32[34] * 4);
    put('cpu', u32[2], u32[1] * VERTEX_BYTES);
    // Model vertices: the engine keeps only those the GPU does not have yet
    // (2026-11-19, r3d_scene.h static_blocks_), in blocks from vertex `base`
    // (word 42), and the page tells the engine how far it got (ctl 27/28,
    // engine-host.js present), so the GPU buffer is the only full copy.
    const count = u32[36], generation = u32[38], base = u32[42];
    if (generation !== P.generation) {   // a new set from vertex 0: a buffer sized for it
      P.generation = generation; P.uploaded = 0; P.statics?.destroy(); P.statics = null; P.group = null;
    }
    this.growStatics(count * STATIC_BYTES);
    if (P.uploaded < base) {   // never expected: the engine drops only what the page reported
      if (!this.staticGap) { this.staticGap = true; console.error(`[webgpu] model vertices ${P.uploaded}..${base} were dropped before upload`); }
      P.uploaded = base;
    }
    if (count > P.uploaded) {
      // Word 37 lists the engine's blocks of STATIC_BLOCK vertices from `base` on
      // (r3d_scene.h R3D_STATIC_BLOCK): one write each, at most 6 MB, not one of
      // ~85 MB (2026-11-19: an iPhone stopped on the boot screen; Safari has less
      // graphics memory and copies each write to its GPU process).
      const blocks = new Uint32Array(heap.buffer, u32[37], Math.ceil((count - base) / STATIC_BLOCK));
      for (let i = P.uploaded; i < count;) {
        const end = Math.min(count, (Math.floor(i / STATIC_BLOCK) + 1) * STATIC_BLOCK);
        queue.writeBuffer(P.statics, i * STATIC_BYTES, heap.buffer, blocks[Math.floor((i - base) / STATIC_BLOCK)] + (i % STATIC_BLOCK) * STATIC_BYTES, (end - i) * STATIC_BYTES);
        i = end;
      }
      P.uploaded = count;
    }
    this.stats.staticVertices = count;
    if (!P.group) P.group = this.device.createBindGroup({ layout: this.r3dLayout2, entries:
      ['refs', 'statics', 'instances', 'cpu', 'colours', 'prevm'].map((name, binding) => ({ binding, resource: { buffer: P[name] || P.instances } })) });
    this.vertexCount = u32[30];
  }
  // Upload what changed in the packet (scene, texture rows, 2D layers).
  upload(heap, packet) {
    this.repair();
    const u32 = new Uint32Array(heap.buffer, packet, PACKET_WORDS);
    const device = this.device, queue = device.queue;
    if (u32[24] && u32[29]) {   // scene_changed, GPU transform
      this.gpuMode = true; this.uploadPull(heap, u32); this.stats.vertexUploads++;
    } else if (!u32[24]) {   // the game shows the same image again: nothing to interpolate
      this.interpOK = false;
    } else {   // scene_changed, CPU transform
      this.gpuMode = false; this.interpOK = false;
      const count = u32[1], bytes = count * VERTEX_BYTES;
      if (bytes > this.vertexCapacity) {
        this.vertexBuffer?.destroy();
        this.vertexCapacity = Math.max(bytes * 1.5 | 0, 1 << 20);
        this.vertexBuffer = this.makeBuffer('vertices', this.vertexCapacity, GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST);
      }
      if (bytes) queue.writeBuffer(this.vertexBuffer, 0, heap.buffer, u32[2], bytes);
      this.vertexCount = count; this.stats.vertexUploads++;
    }
    if (u32[43] && !this.secretSheet) this.setSecretSheet(heap.buffer, u32[43]);   // once, when the engine made it
    if (this.fullTexture && u32[5]) {   // the sheet was made again (setSecretSheet): all of it
      this.fullTexture = false;
      queue.writeTexture({ texture: this.textureRam, origin: [0, 0] }, heap.buffer, { offset: u32[5], bytesPerRow: 4096 }, [2048, 2048]);
    }
    if (u32[24]) {
      if (u32[6]) {   // dirty texture rows: upload runs of consecutive rows
        const bits = new Uint32Array(heap.buffer, u32[7], 64), sheet = u32[5];
        let y = 0;
        while (y < 2048) {
          if (!(bits[y >> 5] & (1 << (y & 31)))) { y++; continue; }
          let end = y + 1;
          while (end < 2048 && (bits[end >> 5] & (1 << (end & 31)))) end++;
          queue.writeTexture({ texture: this.textureRam, origin: [0, y] }, heap.buffer,
            { offset: sheet + y * 4096, bytesPerRow: 4096 }, [2048, end - y]);
          this.stats.textureRows += end - y; y = end;
        }
      }
    }
    if (this.gpuTilegen && u32[28]) {
      // GPU tilegen: upload runs of changed 4 KB chunks of tilegen memory, then
      // clear the bitmap; render() recomposes the layers with compute.
      const bits = new Uint32Array(heap.buffer, u32[27], (TILE_CHUNKS + 31) >> 5), base = u32[26];
      let c = 0;
      while (c < TILE_CHUNKS) {
        if (!(bits[c >> 5] & (1 << (c & 31)))) { c++; continue; }
        let end = c + 1;
        while (end < TILE_CHUNKS && (bits[end >> 5] & (1 << (end & 31)))) end++;
        queue.writeBuffer(this.tileMemory, c * TILE_CHUNK, heap.buffer, base + c * TILE_CHUNK, (end - c) * TILE_CHUNK);
        this.stats.tileChunks = (this.stats.tileChunks || 0) + end - c;
        this.tilePending = true; c = end;
      }
      bits.fill(0);
    } else if (u32[10]) {   // layers_dirty
      queue.writeTexture({ texture: this.back }, heap.buffer, { offset: u32[8], bytesPerRow: BACK_W * 4 }, [BACK_W, SCREEN_H]);
      queue.writeTexture({ texture: this.front }, heap.buffer, { offset: u32[9], bytesPerRow: SCREEN_W * 4 }, [SCREEN_W, SCREEN_H]);
      this.stats.layerUploads++;
    }
    // Viewports are re-read every frame (they are small and the window may change).
    this.viewports = new Float32Array(heap.buffer, u32[4], u32[3] * VIEWPORT_FLOATS).slice();
    this.flags = { clipHud: u32[11], menuFill: u32[12], pictureFill: u32[13], backExtended: u32[14], scrollFull: u32[23] };
    const f32 = new Float32Array(heap.buffer, packet, 28);
    this.scrollFog = [f32[15], f32[16], f32[17], f32[18]]; this.scrollVp = [f32[19], f32[20], f32[21], f32[22]];
  }
  // interpT (display interpolation, engine-host.js): where between the last two scenes to draw.
  render(interpT = 1) {
    this.repair();
    const device = this.device, rt0 = performance.now();
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.max(1, Math.round(this.canvas.clientWidth * dpr)), ch = Math.max(1, Math.round(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== cw || this.canvas.height !== ch) { this.canvas.width = cw; this.canvas.height = ch; }
    const lay = computeLayout(cw, ch, this.widescreen && !this.classic ? Math.max(4 / 3, cw / ch) : 4 / 3);
    // Adapt only the 3D density, not the projected size or the 2D textures.
    const now = performance.now(), dt = now - (this.drsLast || now);
    this.drsLast = now;
    // Proactive resolution budget, independent of thermal sensor availability.
    // Manual override wins; Classic keeps its original fixed resolution.
    const ceiling = this.classic || this.drsTest ? 1 : this.energyProfile === 'cool' ? 0.60 : this.energyProfile === 'balanced' ? 0.75 : 1;
    const floor = Math.min(ceiling, Math.max(0.5, Math.min(1, this.drsFloor || 0.65)));
    const mode = this.classic ? 'Classic (fixed)' : !this.drsEnabled ? 'Off' : this.drsTest ? 'Manual test' : 'Automatic';
    // The arcade runs at roughly 57.524 fields/s. Measure render cadence, not GPU time.
    if (dt > 0 && dt < 250 && !document.hidden) this.drsEMA = (this.drsEMA || dt)*0.94 + dt*0.06;
    else if (dt >= 250 || document.hidden) { this.drsEMA = 0; this.drsAdjusted = now; }
    if (mode !== this.drsMode) { this.drsMode = mode; this.drsScale = 1; this.drsAdjusted = now; }
    if (mode === 'Off' || this.classic) this.drsScale = ceiling;
    else if (mode === 'Manual test') this.drsScale = floor;
    else {
      this.drsScale = Math.min(ceiling, Math.max(floor, this.drsScale || 1));
      const elapsed = now - (this.drsAdjusted || now);
      if (this.drsEMA > 18.5 && elapsed >= 1000) {
        this.drsScale = Math.max(floor, Math.round((this.drsScale - 0.05)*100)/100);
        this.drsAdjusted = now;
      } else if (this.drsEMA > 0 && this.drsEMA < 17.8 && elapsed >= 4500) {
        this.drsScale = Math.min(ceiling, Math.round((this.drsScale + 0.05)*100)/100);
        this.drsAdjusted = now;
      }
    }
    const density = this.renderScale * this.drsScale;
    const baseW = this.classic ? SCREEN_W : Math.max(1, Math.round(lay.viewW * lay.scale * density));
    const baseH = this.classic ? SCREEN_H : Math.max(1, Math.round(SCREEN_H * lay.scale * density));
    const aspect = lay.viewW / SCREEN_H;
    const limit = Math.min(80, Math.max(0, this.overscanLimit || 0)) * Math.PI / 180;
    // Overscan factors depend only on aspect and configured limit, not sensor angle.
    let extent = this.dynamicOverscanExtent;
    if (!extent || extent.aspect !== aspect || extent.limit !== limit) {
      const ax = Math.min(limit, Math.atan(1/aspect)), ay = Math.min(limit, Math.atan(aspect));
      extent = this.dynamicOverscanExtent = { aspect, limit,
        x: Math.cos(ax)+Math.sin(ax)/aspect,
        y: Math.cos(ay)+Math.sin(ay)*aspect };
    }
    const maxDim = device.limits.maxTextureDimension2D;
    const outW = Math.min(maxDim, Math.ceil(baseW * extent.x));
    const outH = Math.min(maxDim, Math.ceil(baseH * extent.y));
    const overX = outW/baseW, overY = outH/baseH;
    const padX = (outW-baseW)/2, padY = (outH-baseH)/2;
    // Publish telemetry at 4 Hz; leave the validated overscan projection untouched.
    if (!this.drsStats || now - (this.drsStatsAt || 0) >= 250) {
      this.drsStatsAt = now;
      this.drsStats = { scale: this.drsScale, effective: this.classic ? 1 : density,
        width: baseW, height: baseH, outW, outH, fps: this.drsEMA ? 1000/this.drsEMA : 0, mode };
    }
    this.ensureTargets(outW, outH);
    const vps = this.viewports || new Float32Array(0), n = vps.length / VIEWPORT_FLOATS;
    // Display interpolation: t from the previous scene (0) to this one (1); 1 = off.
    const t = this.interp && this.interpOK && this.gpuMode ? Math.min(1, Math.max(0, interpT)) : 1;
    const sx = baseW / lay.viewW, sy = baseH / SCREEN_H, widen = lay.viewW / SCREEN_W;
    // Build all draws first so their uniforms go up in one write.
    const draws = [];
    const firstPriority = n ? vps[0] : 0;
    for (let k = 0; k < n; k++) {
      const o = k * VIEWPORT_FLOATS;
      const v = { priority: vps[o], x: vps[o + 1], y: vps[o + 2], w: vps[o + 3], h: vps[o + 4], full: vps[o + 5] > 0.5,
        checker: vps[o + 6], framedSky: vps[o + 7] > 0.5, of: vps[o + 52], oc: vps[o + 53], tf: vps[o + 54], tc: vps[o + 55], o };
      const vx = v.full ? 0 : v.x + lay.gameX0, vw = v.full ? lay.viewW : v.w;
      const expand = v.full && !v.framedSky && v.h >= SCREEN_H-1 && v.y === 0;
      const rect = expand ? [0, 0, outW, outH] : [vx*sx+padX, v.y*sy+padY, vw*sx, v.h*sy];
      const x0 = Math.max(0, Math.floor(rect[0])), y0 = Math.max(0, Math.floor(rect[1]));
      const scissor = [x0, y0, Math.max(0, Math.min(outW - x0, Math.ceil(rect[0]+rect[2])-x0)), Math.max(0, Math.min(outH - y0, Math.ceil(rect[1]+rect[3])-y0))];
      const uniform = new Float32Array(48);
      uniform.set(vps.subarray(o + 8, o + 24), 0);   // proj
      if (v.full && !v.framedSky) { uniform[0] /= widen; uniform[8] /= widen; }
      uniform.set(vps.subarray(o + 24, o + 28), 16);   // sun
      uniform.set(vps.subarray(o + 28, o + 32), 20);   // fog colour
      uniform.set(vps.subarray(o + 32, o + 36), 24);   // ambient, density, start, secret cars' sheet (web_bridge.cpp)
      if (!this.secretSheet) uniform[27] = 0;
      uniform[31] = t; uniform[30] = v.full ? 2 * lay.gameX0 / lay.viewW : 0; uniform[29] = 1;   // quality.zw (w: interpolation) / aniso
      uniform.set(vps.subarray(o + 36, o + 52), 32);   // original light
      // WebGPU rejects a viewport outside the target (the whole frame is then
      // lost: black screens in 4:3 while MANUAL/AUTO panels slide in from
      // off-screen, 2026-11-12). Draw into the visible part of the rectangle
      // and fold the difference into the projection's x and y rows (before
      // the shader's y flip both map the same way: -1 at the rectangle's
      // left/top edge), so the picture keeps its place and size.
      const view = [Math.max(0, rect[0]), Math.max(0, rect[1]), 0, 0];
      view[2] = Math.min(rect[0] + rect[2], outW) - view[0]; view[3] = Math.min(rect[1] + rect[3], outH) - view[1];
      if (view[2] < 0.5 || view[3] < 0.5 || !scissor[2] || !scissor[3]) continue;   // nothing of it on screen
      if (Math.abs(view[2] - rect[2]) > 1e-3 || Math.abs(view[3] - rect[3]) > 1e-3 || view[0] !== rect[0] || view[1] !== rect[1]) {
        for (const [row, at, size, inner] of [[0, rect[0], rect[2], view[0]], [1, rect[1], rect[3], view[1]]]) {
          const vsize = row ? view[3] : view[2], k = size / vsize, off = (2 * (at - inner) + size - vsize) / vsize;
          for (let j = 0; j < 4; j++) uniform[j * 4 + row] = k * uniform[j * 4 + row] + off * uniform[j * 4 + 3];
          if (!row) uniform[30] *= k;   // HUD shift is added in clip x after the projection
        }
      }
      if (expand) {
        for (let j=0; j<4; j++) { uniform[j*4] /= overX; uniform[j*4+1] /= overY; }
        uniform[30] /= overX;
      }
      for (let pass = 0; pass < 2; pass++) {
        const count = pass ? v.tc : v.oc, first = pass ? v.tf : v.of;
        if (!count) continue;
        const base = uniform.slice(); base[28] = pass ? -1 : 1;
        if (pass) { const d = uniform.slice(); d[28] = -1000; draws.push({ v, pass, kind: 'depth', u: d, first, count, view, scissor }); }
        draws.push({ v, pass, kind: pass ? 'trans' : 'opaque', u: base, first, count, view, scissor });
        if (!pass && v.checker > 0 && v.full && widen > 1 && this.flags?.menuFill) {   // checker mesh repeat
          const period = v.checker / widen, copies = Math.min(16, Math.ceil(2 / period));
          for (let r = 1; r <= copies; r++) for (const sign of [-1, 1]) {
            const rep = base.slice(); rep[8] += sign * r * period;
            draws.push({ v, pass, kind: 'opaque', u: rep, first, count, view, scissor });
          }
        }
      }
    }
    const need = Math.max(1, draws.length) * DRAW_STRIDE;
    // Keep modest headroom and reclaim a large idle draw allocation only
    // after 600 consecutive rendered fields below one third of capacity.
    this.drawLowFields = this.drawCapacity > 64 * DRAW_STRIDE && need * 3 < this.drawCapacity ? (this.drawLowFields || 0) + 1 : 0;
    if (need > this.drawCapacity || this.drawLowFields >= 600) {
      this.drawLowFields = 0;
      this.drawBuffer?.destroy();
      this.drawCapacity = Math.max(Math.ceil(need / DRAW_STRIDE * 1.5), 64) * DRAW_STRIDE;
      this.drawBuffer = this.makeBuffer('draws', this.drawCapacity, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
      this.drawGroup = device.createBindGroup({ layout: this.r3dLayout1, entries: [{ binding: 0, resource: { buffer: this.drawBuffer, size: 192 } }] });
      this.drawData = new Float32Array(this.drawCapacity / 4);
    }
    draws.forEach((d, i) => this.drawData.set(d.u, i * DRAW_STRIDE / 4));
    if (draws.length) device.queue.writeBuffer(this.drawBuffer, 0, this.drawData.buffer, 0, draws.length * DRAW_STRIDE);
    const encoder = device.createCommandEncoder();
    if (this.tilePending) {   // 2D layers on the GPU, as native GpuTileGen::dispatch
      const cp = encoder.beginComputePass();
      cp.setBindGroup(0, this.tileGroup);
      cp.setPipeline(this.tileExtend); cp.dispatchWorkgroups(4);
      cp.setPipeline(this.tileCompose); cp.dispatchWorkgroups(BACK_W / 8, SCREEN_H / 8);
      cp.end(); this.tilePending = false; this.stats.layerUploads++;
    }
    // One render pass per priority group: each starts with a cleared depth buffer.
    let i = 0, firstPass = true;
    const ready = this.gpuMode ? !!this.pull.group : !!this.vertexBuffer;
    if (!draws.length || !ready) {
      encoder.beginRenderPass({ colorAttachments: [{ view: this.colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        depthStencilAttachment: { view: this.depthView, depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 } }).end();
    }
    while (i < draws.length && ready) {
      const priority = draws[i].v.priority;
      const pass = encoder.beginRenderPass({
        colorAttachments: [{ view: this.colorView, loadOp: firstPass ? 'clear' : 'load', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
        depthStencilAttachment: { view: this.depthView, depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 0 } });
      firstPass = false;
      if (this.gpuMode) pass.setBindGroup(2, this.pull.group); else pass.setVertexBuffer(0, this.vertexBuffer);
      pass.setBindGroup(0, this.textureGroup);
      const pipes = this.gpuMode ? this.pullPipelines : { opaque: this.opaque, depth: this.transDepth, trans: this.translucent };
      // Opaque draws of the group first, then translucent (depth prepass, blend), as record_world.
      let lastPipeline = null, lastView = null, lastScissor = null;
      for (const wanted of [0, 1]) {
        for (let j = i; j < draws.length && draws[j].v.priority === priority; j++) {
          const d = draws[j]; if (d.pass !== wanted) continue;
          const pipeline = pipes[d.kind];
          if (pipeline !== lastPipeline) { pass.setPipeline(pipeline); lastPipeline = pipeline; }
          if (!lastView || d.view[0] !== lastView[0] || d.view[1] !== lastView[1] || d.view[2] !== lastView[2] || d.view[3] !== lastView[3]) {
            pass.setViewport(d.view[0], d.view[1], d.view[2], d.view[3], 0, 1); lastView = d.view;
          }
          if (!lastScissor || d.scissor[0] !== lastScissor[0] || d.scissor[1] !== lastScissor[1] || d.scissor[2] !== lastScissor[2] || d.scissor[3] !== lastScissor[3]) {
            pass.setScissorRect(d.scissor[0], d.scissor[1], d.scissor[2], d.scissor[3]); lastScissor = d.scissor;
          }
          pass.setBindGroup(1, this.drawGroup, [j * DRAW_STRIDE]);
          pass.draw(d.count, 1, d.first, 0);
        }
      }
      pass.end();
      while (i < draws.length && draws[i].v.priority === priority) i++;
    }
    // Compose onto the canvas.
    const f = this.flags || {}, sv = this.scrollVp || [0, 0, 0, 0];
    const fx0 = f.scrollFull ? 0 : sv[0] + lay.gameX0, fw = f.scrollFull ? lay.viewW : sv[2];
    // Compute uniform rotation coefficients once per composed frame, not per pixel.
    const ha = this.hudAngle || 0, sa = this.sceneAngle || 0;
    const hc = Math.cos(ha), hs = Math.sin(ha);
    const hAspect = (lay.viewW / SCREEN_H) * (SCREEN_W / lay.viewW);
    const fit = Math.max(Math.abs(hc) + Math.abs(hs)/hAspect, Math.abs(hc) + Math.abs(hs)*hAspect);
    const hudZoom = 1 + (1/fit - 1)*0.2;
    const cu = this.composeData || (this.composeData = new Float32Array(40));
    cu.set([lay.viewW * lay.scale / cw, SCREEN_H * lay.scale / ch, lay.ox / cw, lay.oy / ch,
      lay.gameX0 / lay.viewW, SCREEN_W / lay.viewW, f.backExtended ? 1 : 0, f.clipHud ? 1 : 0,
      f.pictureFill || 0, 0, 0, 0, ...(this.scrollFog || [0, 0, 0, 0]),
      fx0 / lay.viewW, sv[1] / SCREEN_H, (fx0 + fw) / lay.viewW, (sv[1] + sv[3]) / SCREEN_H,
      ha, sa, lay.viewW / SCREEN_H, 0, overX, overY, 0, 0,
      hc, hs, hudZoom, 0, Math.cos(sa), Math.sin(sa), 0, 0]);
    device.queue.writeBuffer(this.composeUniform, 0, cu);
    const rt1 = performance.now(), swap = this.context.getCurrentTexture(), rt2 = performance.now();
    const cp = encoder.beginRenderPass({ colorAttachments: [{ view: swap.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
    cp.setPipeline(this.composePipeline); cp.setBindGroup(0, this.composeGroup); cp.draw(3); cp.end();
    device.queue.submit([encoder.finish()]);
    const rt3 = performance.now();
    this.timing = { build: rt1 - rt0, swap: rt2 - rt1, submit: rt3 - rt2 };
    this.stats.draws = draws.length;
    if (this.performanceProbe) {
      let vertices = 0;
      for (const draw of draws) vertices += draw.count;
      this.performanceProbe({ now: rt3, cpuMs: rt3-rt0, buildMs: rt1-rt0,
        swapMs: rt2-rt1, submitMs: rt3-rt2, draws: draws.length, vertices,
        width: baseW, height: baseH, targetWidth: outW, targetHeight: outH,
        targetBytes: outW*outH*12, drawBufferBytes: this.drawCapacity || 0,
        scale: density, drsScale: this.drsScale, energy: this.energyProfile || 'off',
        manual: !!this.drsTest, classic: !!this.classic, hudAngle: this.hudAngle || 0,
        sceneAngle: this.sceneAngle || 0, flags: {...f} });
    }
  }
}
