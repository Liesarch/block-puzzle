// Run with node tools/check-culling.cjs. No renderer or dependencies needed.
// Exercises the render-pass culling manager with mocks and checks the real
// game's culling wiring for both the main board and the bin stage.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const read = name => fs.readFileSync(path.resolve(__dirname, '..', name), 'utf8');
const host = read('index.html'), bin = read('bin.js');

function section(source, from, to) {
  const a = source.indexOf(from), b = source.indexOf(to, a);
  assert(a >= 0 && b > a, 'Missing section ' + from);
  return source.slice(a, b);
}

/* ---------- 1. Run the actual render-pass culler with tiny mocks ---------- */
class Matrix4 {
  constructor() { this.tx = 0; this.s = 1; }
  multiplyMatrices() { return this; }
  getMaxScaleOnAxis() { return this.s; }
}
class Vector3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  applyMatrix4(m) { if (m && m.tx) this.x += m.tx; return this; }
}
class Sphere {
  constructor() { this.center = new Vector3(); this.radius = 0; }
}
let sphereTest = () => true;
class Frustum {
  setFromProjectionMatrix(m) { this.proj = m; }
  intersectsSphere(s) { return sphereTest(s); }
}
const THREE = { Matrix4, Vector3, Sphere, Frustum };
const camera = {
  projectionMatrix: new Matrix4(), matrixWorldInverse: new Matrix4(),
  updateMatrixWorld() { this.updated = (this.updated || 0) + 1; }
};
const scene = {};
let duringRender = null;
const renderer = {
  render(s, c) {
    assert.equal(s, scene); assert.equal(c, camera);
    if (duringRender) duringRender();
  }
};
const cullSource = section(host, '/* ---------- 8b. culling', 'let resScale');
const ctx = vm.createContext({ THREE, camera, renderer, scene });
vm.runInContext(cullSource + '\nthis.CULL = CULL; this.renderScene = renderScene;', ctx);
const CULL = ctx.CULL, renderScene = ctx.renderScene;

// Minimal Object3D-like node.
function node(name, parent = null, visible = true) {
  const o = {
    name, parent, visible, children: [], matrixWorld: new Matrix4(),
    add(c) { c.parent = this; this.children.push(c); return c; },
    updateWorldMatrix() {},
    matrixUpdate(n) { this.matrixWorld.tx = n; }
  };
  if (parent) parent.children.push(o);
  return o;
}

// refresh builds the frustum and update flags.
CULL.refresh();
assert.equal(camera.updated >= 1, true);
assert.equal(CULL.ready, true);
assert.equal(CULL.backface, true);

// Root culling hides out-of-view subtrees for the render call only.
sphereTest = s => s.center.x < 5; // x < 5 is in view
const rootScene = node('scene');
const board = node('board', rootScene), tower = node('tower', rootScene), binRoot = node('bin', rootScene);
const stain = node('stain', rootScene, false); // logically hidden by showOutside-like code
const childOfHidden = node('hidden-child', stain);
const stage = node('stage', rootScene);
const board3 = node('board-in-bin', rootScene);
CULL.addRoot(board, () => [0, 0.8, 0, 1]);
CULL.addRoot(tower, () => [0, 2, 0, 1]);
CULL.addRoot(binRoot, () => [0, 2, 0, 1]);
CULL.addRoot(stain, () => [0, 0.8, 0, 1]);
CULL.addRoot(stage, () => [50, 2, 0, 3]);
CULL.addRoot(board3, () => [1, 0.8, 0, 1]);
board.matrixUpdate(0);
tower.matrixUpdate(20);       // out of view
binRoot.matrixUpdate(30);     // out of view
stage.matrixUpdate(50);       // out of view
board3.matrixUpdate(1);       // in view
let seen = null;
duringRender = () => {
  seen = {
    board: board.visible, tower: tower.visible, binRoot: binRoot.visible,
    stain: stain.visible, childOfHidden: childOfHidden.visible,
    stage: stage.visible, board3: board3.visible, hidden: CULL.hiddenCount
  };
};
renderScene();
assert.deepEqual(seen, {
  board: true, tower: false, binRoot: false,
  stain: false, childOfHidden: true,
  stage: false, board3: true, hidden: 3
});
// All logical visible flags are restored/untouched after rendering.
assert.equal(board.visible, true);
assert.equal(tower.visible, true);
assert.equal(binRoot.visible, true);
assert.equal(stain.visible, false);
assert.equal(childOfHidden.visible, true);
assert.equal(stage.visible, true);
assert.equal(CULL.hiddenCount, 0);

// A throw during render still restores flags.
sphereTest = s => s.center.x > 5;
CULL.refresh();
duringRender = () => { assert.equal(board.visible, false); throw new Error('render failed'); };
assert.throws(() => renderScene(), /render failed/);
assert.equal(board.visible, true);
assert.equal(tower.visible, true);
assert.equal(stain.visible, false);
assert.equal(CULL.hiddenCount, 0);

// Providers: root hits hide visible shadows, skip invisible ones, and leave
// hidden-parent subtrees alone. Restore never turns a logically hidden flag on.
sphereTest = s => s.center.x > 0; // only x > 0 is in view
CULL.refresh();
const pRoot = node('piece-out', rootScene); pRoot.matrixUpdate(-9);
const pShadow = node('piece-shadow', rootScene); pShadow.matrixUpdate(-9);
const qRoot = node('piece-in', rootScene); qRoot.matrixUpdate(9);
const qShadow = node('piece-shadow', rootScene); qShadow.matrixUpdate(9);
const invisibleShadow = node('piece-shadow-hidden', rootScene, false); invisibleShadow.matrixUpdate(-9);
const childUnderHiddenParent = node('piece-under-hidden', stain);
const provider = (test, cull) => {
  assert.equal(test(pRoot, 0, 0, 0, 1), false);
  assert.equal(pRoot.visible, false);
  cull.hide(pShadow);
  assert.equal(pShadow.visible, false);
  assert.equal(test(qRoot, 0, 0, 0, 1), true);
  cull.hide(invisibleShadow);
  assert.equal(invisibleShadow.visible, false);
  // Ancestor logically hidden: test reports true and does not register a hide.
  assert.equal(test(childUnderHiddenParent, 0, 0, 0, 1), true);
  assert.equal(childUnderHiddenParent.visible, true);
};
CULL.addProvider(provider);
duringRender = () => {
  assert.equal(pRoot.visible, false); assert.equal(pShadow.visible, false);
  assert.equal(qRoot.visible, true); assert.equal(qShadow.visible, true);
  assert.equal(invisibleShadow.visible, false);
  assert.equal(childUnderHiddenParent.visible, true);
};
renderScene();
assert.equal(pRoot.visible, true);
assert.equal(pShadow.visible, true);
assert.equal(qRoot.visible, true);
assert.equal(qShadow.visible, true);
assert.equal(invisibleShadow.visible, false);
assert.equal(childUnderHiddenParent.visible, true);
duringRender = null;

// objectInView is a live predicate: respects logical visibility and hard disable.
CULL.refresh();
assert.equal(CULL.objectInView(qRoot, 0, 0, 0, 1), true);
assert.equal(CULL.objectInView(pRoot, 0, 0, 0, 1), false);
assert.equal(CULL.objectInView(stain, 0, 0, 0, 1), false);
CULL.enabled = false;
assert.equal(CULL.objectInView(pRoot, 0, 0, 0, 1), true);
assert.equal(CULL.objectInView(stain, 0, 0, 0, 1), true);
CULL.enabled = true;

// Backface culling: enabled by default, and toggling switches non-double-sided
// materials to DoubleSide (disabling it) and restores their original sides.
const gl2 = {
  CULL_FACE: 2884, BACK: 1028, calls: [],
  enable(c) { this.calls.push(['enable', c]); },
  disable(c) { this.calls.push(['disable', c]); },
  cullFace(c) { this.calls.push(['cullFace', c]); }
};
const frontMat = { side: 0, needsUpdate: false };
const doubleMat = { side: 2, needsUpdate: false };
const backMat = { side: 1, needsUpdate: false };
const arrayMat = { side: 0, needsUpdate: false };
const backfaceScene = { traverse(fn) { fn({ material: frontMat }); fn({ material: doubleMat }); fn({ material: backMat }); fn({ material: [arrayMat] }); } };
const backfaceRenderer = { getContext: () => gl2 };
const backfaceCtx = vm.createContext({ THREE: Object.assign({}, THREE, { DoubleSide: 2 }), camera, renderer: backfaceRenderer, scene: backfaceScene });
vm.runInContext(cullSource + '\nthis.CULL = CULL;', backfaceCtx);
const CULL2 = backfaceCtx.CULL;
assert.equal(CULL2.backface, true);
CULL2.setBackfaceCulling(false);
assert.equal(CULL2.backface, false);
assert.equal(frontMat.side, 2);
assert.equal(doubleMat.side, 2);
assert.equal(backMat.side, 2);
assert.equal(arrayMat.side, 2);
assert(gl2.calls.some(c => c[0] === 'disable' && c[1] === gl2.CULL_FACE));
CULL2.setBackfaceCulling(true);
assert.equal(CULL2.backface, true);
assert.equal(frontMat.side, 0);
assert.equal(doubleMat.side, 2);
assert.equal(backMat.side, 1);
assert.equal(arrayMat.side, 0);
assert(gl2.calls.some(c => c[0] === 'enable' && c[1] === gl2.CULL_FACE));
assert(gl2.calls.some(c => c[0] === 'cullFace' && c[1] === gl2.BACK));

/* ---------- 2. Static wiring checks for main view and bin view ---------- */
// Every game render call goes through renderScene (which restores logical flags).
const renderCalls = [...host.matchAll(/renderer\.render\(scene, camera\)/g)].length;
assert.equal(renderCalls, 1, 'renderer.render(scene, camera) should only appear inside renderScene');
assert(host.includes('try { CULL.run(); renderer.render(scene, camera); }'));
assert(host.includes('finally { CULL.restore(); }'));
assert(host.includes('if (!renderer.getContext().isContextLost()) renderScene();'));
assert(host.includes('tick(dt);\n  renderScene();'));
assert(host.includes('render() { renderScene(); }'));
assert(!/renderer\.render\(/.test(bin));
// Backface culling is enabled explicitly in the renderer setup and exposed
// through the CULL manager (default on, toggleable with the original sides saved).
assert(host.includes('gl.enable(gl.CULL_FACE)'));
assert(host.includes('gl.cullFace(gl.BACK)'));
assert(host.includes('CULL.setBackfaceCulling(true)'));
assert(host.includes('backfaceMaterials'));

// The renderer setup really issues the GL backface-culling commands.
const gl3 = {
  CULL_FACE: 2884, BACK: 1028, calls: [],
  enable(c) { this.calls.push(['enable', c]); },
  disable(c) { this.calls.push(['disable', c]); },
  cullFace(c) { this.calls.push(['cullFace', c]); }
};
const setupSrc = section(host, 'renderer.setClearColor(HORIZON, 1);', 'const scene = new THREE.Scene();');
vm.runInContext(setupSrc, vm.createContext({ HORIZON: 0, renderer: { getContext: () => gl3, setClearColor() {} } }));
assert(gl3.calls.some(c => c[0] === 'enable' && c[1] === gl3.CULL_FACE));
assert(gl3.calls.some(c => c[0] === 'cullFace' && c[1] === gl3.BACK));

// Main roots and dynamic pieces are registered.
for (const s of [
  'CULL.addRoot(BOARD.group',
  'CULL.addRoot(STAIN.group',
  'CULL.addRoot(TOWER.root',
  'CULL.addRoot(BIN.root',
  'CULL.refresh();',
  'for (const p of G.pieces)',
  'if (m.shadow && m.shadow.visible) test(m.shadow'
]) assert(host.includes(s), 'Missing main culling wiring: ' + s);
assert(host.includes('updateParticles, updatePuddles, updateTween, CULL'));

// Bin view: stage root, edge props, stage pieces and CPU gates.
assert(bin.includes('updateParticles, updatePuddles, updateTween, CULL } = engine;'));
for (const s of [
  'CULL.addRoot(EDGE.kiln.group',
  'CULL.addRoot(TILES.group',
  'CULL.addRoot(set, stageCullBounds)',
  'for (const list of [BSTAGE.heap, SOC.res, SOC.fallen])',
  'function stageInView()',
  'if (!stageInView())',
  'CULL.objectInView(BOARD.group',
  'CULL.objectInView(k.group, ...KILN_CULL)'
]) assert(bin.includes(s), 'Missing bin culling wiring: ' + s);
// updateBinStageAmbience and socUpdate both gate on stageInView.
assert(bin.includes('if (!stageInView()) { if (BSTAGE.buzz)'));
assert(bin.includes('if (!stageInView()) return;'));

// The existing logical visibility switches stay authoritative.
const showOutside = section(bin, 'function showOutside(on)', '/* ---------- 19e3.');
assert(showOutside.includes('TOWER.root.visible = on; BIN.root.visible = on; STAIN.group.visible = on; EDGE.group.visible = on;'));
assert(showOutside.includes('if (BSTAGE.set) BSTAGE.set.visible = !on;'));

// Bounds helpers return finite positive radii for both empty and populated tiles.
const tilesSrc = section(bin, 'function updateTilesCullBounds()', 'const TILE_GEO');
const tileCtx = vm.createContext({ EDGE_X: 96, EDGE: { Z: 0 }, Math,
  TILES: { bounds: null, meshes: [] } });
vm.runInContext(tilesSrc + '\nthis.TILES = TILES; updateTilesCullBounds();', tileCtx);
let b = tileCtx.TILES.bounds;
assert(Number.isFinite(b[0]) && Number.isFinite(b[3]) && b[3] > 0);
for (const x of [97, 103, 111]) tileCtx.TILES.meshes.push({ position: { x, z: -5 } });
vm.runInContext('updateTilesCullBounds()', tileCtx);
b = tileCtx.TILES.bounds;
const cx = b[0], cz = b[2], r = b[3];
for (const x of [97, 103, 111]) assert.equal(Math.hypot(x - cx, -5 - cz) <= r, true);

const stageBoundsSrc = section(bin, 'function stageCullBounds()', 'function buildBinStageSet()');
const sbCtx = vm.createContext({ Math, BSTAGE: { c: { x: 2, y: 0, z: -3 }, H: 16, R: 7 } });
vm.runInContext(stageBoundsSrc + '\nthis.stageCullBounds = stageCullBounds;', sbCtx);
const sb = Array.from(sbCtx.stageCullBounds());
assert.deepEqual(sb.slice(0, 3), [2, 8, -3]);
assert(sb[3] > 10);

/* ---------- 3. Batching: static bin props (mounds, mould defects, nails/rings/tape) ---------- */
// The real batchStatic helper runs on tiny math/attribute mocks. This checks that
// static meshes collapse per material, that transforms are baked into root space,
// that noBatch/multi-material meshes survive, and that geometries are only
// disposed when nothing else still uses them.
class Mat4 {
  constructor() { this.elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]; }
  copy(m) { for (let i = 0; i < 16; i++) this.elements[i] = m.elements[i]; return this; }
  multiplyMatrices(a, b) {
    const e = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a.elements[k * 4 + r] * b.elements[c * 4 + k];
      e[c * 4 + r] = s;
    }
    for (let i = 0; i < 16; i++) this.elements[i] = e[i];
    return this;
  }
  invert() {
    const m = this.elements, row = [];
    for (let r = 0; r < 4; r++) row.push([m[r], m[4 + r], m[8 + r], m[12 + r], r === 0 ? 1 : 0, r === 1 ? 1 : 0, r === 2 ? 1 : 0, r === 3 ? 1 : 0]);
    for (let col = 0; col < 4; col++) {
      let piv = col;
      for (let r = col + 1; r < 4; r++) if (Math.abs(row[r][col]) > Math.abs(row[piv][col])) piv = r;
      const tmp = row[col]; row[col] = row[piv]; row[piv] = tmp;
      const d = row[col][col] || 1e-12;
      for (let c = 0; c < 8; c++) row[col][c] /= d;
      for (let r = 0; r < 4; r++) if (r !== col) { const f = row[r][col]; if (f !== 0) for (let c = 0; c < 8; c++) row[r][c] -= f * row[col][c]; }
    }
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) m[c * 4 + r] = row[r][4 + c];
    return this;
  }
}
class Mat3 {
  constructor() { this.elements = [1, 0, 0, 0, 1, 0, 0, 0, 1]; }
  getNormalMatrix(m) {
    const e = m.elements;
    const A = [[e[0], e[4], e[8]], [e[1], e[5], e[9]], [e[2], e[6], e[10]]];
    const det = A[0][0] * (A[1][1] * A[2][2] - A[1][2] * A[2][1]) - A[0][1] * (A[1][0] * A[2][2] - A[1][2] * A[2][0]) + A[0][2] * (A[1][0] * A[2][1] - A[1][1] * A[2][0]);
    const id = 1 / det;
    const inv = [
      [(A[1][1] * A[2][2] - A[1][2] * A[2][1]) * id, (A[0][2] * A[2][1] - A[0][1] * A[2][2]) * id, (A[0][1] * A[1][2] - A[0][2] * A[1][1]) * id],
      [(A[1][2] * A[2][0] - A[1][0] * A[2][2]) * id, (A[0][0] * A[2][2] - A[0][2] * A[2][0]) * id, (A[0][2] * A[1][0] - A[0][0] * A[1][2]) * id],
      [(A[1][0] * A[2][1] - A[1][1] * A[2][0]) * id, (A[0][1] * A[2][0] - A[0][0] * A[2][1]) * id, (A[0][0] * A[1][1] - A[0][1] * A[1][0]) * id]
    ];
    const N = [[inv[0][0], inv[1][0], inv[2][0]], [inv[0][1], inv[1][1], inv[2][1]], [inv[0][2], inv[1][2], inv[2][2]]];
    this.elements = [N[0][0], N[1][0], N[2][0], N[0][1], N[1][1], N[2][1], N[0][2], N[1][2], N[2][2]];
    return this;
  }
}
class Vec3 {
  constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }
  set(x, y, z) { this.x = x; this.y = y; this.z = z; return this; }
  applyMatrix4(m) { const e = m.elements, x = this.x, y = this.y, z = this.z;
    this.x = e[0] * x + e[4] * y + e[8] * z + e[12];
    this.y = e[1] * x + e[5] * y + e[9] * z + e[13];
    this.z = e[2] * x + e[6] * y + e[10] * z + e[14];
    return this;
  }
  applyMatrix3(m) { const e = m.elements, x = this.x, y = this.y, z = this.z;
    this.x = e[0] * x + e[3] * y + e[6] * z;
    this.y = e[1] * x + e[4] * y + e[7] * z;
    this.z = e[2] * x + e[5] * y + e[8] * z;
    return this;
  }
  normalize() { const l = Math.hypot(this.x, this.y, this.z) || 1; this.x /= l; this.y /= l; this.z /= l; return this; }
}
class Attr {
  constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.count = array.length / itemSize; }
  getX(i) { return this.array[i * this.itemSize]; }
  getY(i) { return this.array[i * this.itemSize + 1]; }
  getZ(i) { return this.itemSize > 2 ? this.array[i * this.itemSize + 2] : 0; }
}
class F32 extends Attr { constructor(array, itemSize) { super(array, itemSize); } }
class Geo {
  constructor() { this.attributes = {}; this.index = null; this.disposed = false; }
  setAttribute(n, a) { this.attributes[n] = a; return this; }
  setIndex(i) { this.index = i; return this; }
  computeBoundingSphere() { return this; }
  dispose() { this.disposed = true; }
}
class Obj3D {
  constructor() { this.children = []; this.visible = true; this.userData = {}; this.parent = null;
    this.position = new Vec3(); this.scale = new Vec3(1, 1, 1); this.rotation = { x: 0, y: 0, z: 0 };
    this.matrixAutoUpdate = true;
    this.matrix = new Mat4(); this.matrixWorld = new Mat4(); this.isMesh = false; }
  add(c) { if (c.parent) c.parent.remove(c); c.parent = this; this.children.push(c); return c; }
  remove(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parent = null; return this; }
  traverse(fn) { fn(this); for (const c of this.children) c.traverse(fn); }
  updateMatrix() {
    if (!this.matrixAutoUpdate) return;
    const e = this.matrix.elements, p = this.position, s = this.scale, cy = Math.cos(this.rotation.y), sy = Math.sin(this.rotation.y);
    e[0] = cy * s.x; e[1] = 0; e[2] = -sy * s.x; e[3] = 0;
    e[4] = 0; e[5] = s.y; e[6] = 0; e[7] = 0;
    e[8] = sy * s.z; e[9] = 0; e[10] = cy * s.z; e[11] = 0;
    e[12] = p.x; e[13] = p.y; e[14] = p.z; e[15] = 1;
  }
  updateWorldMatrix(up, down) {
    if (up && this.parent) this.parent.updateWorldMatrix(true, false);
    if (this.matrixAutoUpdate) this.updateMatrix();
    const p = this.parent ? this.parent.matrixWorld : new Mat4();
    this.matrixWorld.copy(p).multiplyMatrices(p, this.matrix);
    if (down) for (const c of this.children) c.updateWorldMatrix(false, true);
  }
}
class Mesh extends Obj3D { constructor(geo, mat) { super(); this.isMesh = true; this.geometry = geo; this.material = mat; } }
class Group extends Obj3D { constructor() { super(); this.isMesh = false; } }
const batchingSrc = section(bin, 'function batchStatic(root', '// the dead: piled against the wall');
const batchingCtx = vm.createContext({ THREE: { Matrix4: Mat4, Vector3: Vec3, Matrix3: Mat3, BufferGeometry: Geo, Float32BufferAttribute: F32, Mesh } });
vm.runInContext(batchingSrc + '\nthis.batchStatic = batchStatic;', batchingCtx);
const batchStatic = batchingCtx.batchStatic;
function makeGeo(positions, noNormal = false) {
  const g = new Geo();
  g.setAttribute('position', new F32(positions.flat(), 3));
  if (!noNormal) g.setAttribute('normal', new F32(positions.flatMap(() => [0, 1, 0]), 3));
  g.setAttribute('uv', new F32(positions.flatMap((_, i) => [i * 0.1, i * 0.2]), 2));
  const idx = [];
  for (let i = 0; i + 2 < positions.length; i += 3) idx.push(i, i + 1, i + 2);
  if (idx.length) g.setIndex(new F32(idx, 1));
  return g;
}
const root = new Group();
root.position.set(10, 5, 2);
root.updateWorldMatrix(true, true);
const matA = {}, matB = {}, matC = {};
const a1 = new Mesh(makeGeo([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), matA); a1.position.set(1, 2, 3); root.add(a1);
const a2 = new Mesh(makeGeo([[0, 0, 0], [2, 0, 0], [0, 2, 0]]), matA); a2.scale.set(2, 1, 1); root.add(a2);
const b1 = new Mesh(makeGeo([[5, 5, 5], [6, 5, 5], [5, 6, 5]]), matB); root.add(b1);
const sharedGeo = makeGeo([[7, 7, 7], [8, 7, 7], [7, 8, 7]]);
const b2 = new Mesh(sharedGeo, matB); root.add(b2);
const c1 = new Mesh(makeGeo([[1, 1, 1], [2, 1, 1], [1, 2, 1]]), matC); root.add(c1);
const hidden = new Mesh(makeGeo([[9, 9, 9], [10, 9, 9], [9, 10, 9]]), matA); hidden.userData.noBatch = true; root.add(hidden);
const multi = new Mesh(sharedGeo, [matA, matB]); root.add(multi);
// nested groups: their world transform must be baked, and a flagged group skips its subtree
const matD = {};
const nest = new Group();
const nestMesh = new Mesh(makeGeo([[2, 2, 2], [3, 2, 2], [2, 3, 2]]), matD);
nestMesh.position.set(3, 4, 5);
nest.add(nestMesh); root.add(nest);
const nest2 = new Group(); nest2.userData.noBatch = true;
const nest2Mesh = new Mesh(makeGeo([[6, 6, 6], [7, 6, 6], [6, 7, 6]]), matD);
nest2.add(nest2Mesh); root.add(nest2);
root.updateWorldMatrix(true, true);
const merged = batchStatic(root, { disposeGeometry: true });
assert.equal(merged.length, 4, 'one merged mesh per material');
let allMeshes = 0; root.traverse(o => { if (o.isMesh) allMeshes++; });
assert.equal(allMeshes, 7, '4 merged + hidden + multi + skipped nested');
const byMat = m => merged.find(o => o.material === m);
const mergedA = byMat(matA), mergedB = byMat(matB), mergedC = byMat(matC);
assert(mergedA && mergedB && mergedC, 'merged meshes exist');
const flat = g => Array.from(g.attributes.position.array);
assert.equal(mergedA.geometry.attributes.position.count, 6, 'a1+a2 vertices baked');
assert.ok(flat(mergedA.geometry).some((v, i, a) => i % 3 === 0 && Math.abs(v - 1) < 1e-9 && Math.abs(a[i + 1] - 2) < 1e-9 && Math.abs(a[i + 2] - 3) < 1e-9), 'root translation not baked into local space');
assert.ok(flat(mergedA.geometry).some((v, i, a) => i % 3 === 0 && Math.abs(v - 4) < 1e-9 && Math.abs(a[i + 1]) < 1e-9 && Math.abs(a[i + 2]) < 1e-9), 'per-mesh scale not baked');
assert.equal(mergedB.geometry.attributes.position.count, 6, 'shared-geometry mesh merged');
assert.ok(flat(mergedB.geometry).some((v, i, a) => i % 3 === 0 && Math.abs(v - 7) < 1e-9 && Math.abs(a[i + 1] - 7) < 1e-9), 'shared geometry vertices merged');
assert.equal(mergedC.geometry.attributes.position.count, 3, 'single-mesh group still merges to one draw');
const mergedD = byMat(matD);
assert.equal(mergedD.geometry.attributes.position.count, 3, 'noBatch nested subtree skipped');
assert.ok(flat(mergedD.geometry).some((v, i, a) => i % 3 === 0 && Math.abs(v - 5) < 1e-9 && Math.abs(a[i + 1] - 6) < 1e-9 && Math.abs(a[i + 2] - 7) < 1e-9), 'nested group transform baked');
assert.equal(nest2Mesh.geometry.disposed, false, 'noBatch nested geometry kept');
assert.equal(hidden.geometry.disposed, false, 'noBatch geometry kept');
assert.equal(multi.geometry, sharedGeo, 'multi-material mesh kept');
assert.equal(sharedGeo.disposed, false, 'shared geometry still used elsewhere is not disposed');
assert.equal(c1.geometry.disposed, true, 'uniquely-used batched geometry disposed');
assert.equal(a1.parent, null, 'removed meshes are detached');

// Wiring: the mound batch and both mould batch passes exist and are used.
assert(bin.includes('batchStatic(g, { disposeGeometry: true })'), 'defect internals are batched');
assert(bin.includes('batchStatic(group, { disposeGeometry: true })'), 'mould static bits are batched');
assert(bin.includes('rebuildMoundMesh()'), 'mound render mesh is rebuilt from records');
assert(bin.includes('BSTAGE.moundMesh'), 'mound render mesh tracked for disposal');
const defectSrc = section(bin, 'function defectMesh', 'function rescueWarn');
assert(defectSrc.includes('warn.userData.noBatch = true'), 'warning disc stays separately animatable');
const heapSrc = section(bin, 'function fillBinStageHeap', 'function clearBinStageHeap');
assert(heapSrc.includes('BSTAGE.mounds.push({ x, y: -0.02, z, sx, sy, sz, ry: r() * TAU })'), 'mounds are collision records');
assert(heapSrc.includes('rebuildMoundMesh()'), 'mound mesh rebuilt after heap creation');
const moldSrc = section(bin, 'function buildMold', 'function moldKnock');
assert(moldSrc.includes('plank.userData.noBatch = true'), 'rails stay individually animatable');
assert(moldSrc.includes('shadow.userData.noBatch = true'), 'tray shadow not batched');
assert(moldSrc.includes('inset.userData.noBatch = true'), 'inset texture map not batched');
assert(moldSrc.includes('under.userData.noBatch = true'), 'under-floors not batched');
const breakSrc = section(bin, 'function breakSpot', 'function socPopulate');
assert(breakSrc.includes('Math.hypot(x-m.x,z-m.z)-m.sz*.75'), 'breakSpot uses mound records');
const socSrc = section(bin, 'function socPopulate', 'function nearDiscard');
assert(socSrc.includes('m.sy=.014') && socSrc.includes('rebuildMoundMesh()'), 'flatten writes records and rebuilds the mesh');

// Moving trash blocks: the heap is batched as a static group, and settled
// fallen blocks are baked so their face/limbs stop being posed every frame.
const heapBuildSrc = section(bin, 'function fillBinStageHeap', 'function clearBinStageHeap');
assert(heapBuildSrc.includes('BSTAGE.heapRoot.add(m.root)'), 'heap debris uses its own batch root');
assert(heapBuildSrc.includes('batchStatic(BSTAGE.heapRoot, { disposeGeometry: false })'), 'heap debris is batched');
assert(heapBuildSrc.includes('roByMat'), 'heap face draw orders are restored after batching');
const heapClearSrc = section(bin, 'function clearBinStageHeap', 'function stageInView');
assert(heapClearSrc.includes('BSTAGE.heapBatch'), 'heap batch is removed on rebuild');
const batchFallSrc = section(bin, 'function batchFallen', 'function animateFallen');
assert(batchFallSrc.includes('p.batched = true'), 'settled fallen block is batched');
assert(batchFallSrc.includes('disposeGeometry: false'), 'shared geometry is kept when batching a model');
assert(batchFallSrc.includes('dullEyes(p, true)'), 'baked fallen blocks are dull-eyed, matching the live look');
assert(batchFallSrc.includes('p.batchFailed'), 'unbatchable models are not retried every frame');
const animFallSrc = section(bin, 'function animateFallen', 'function socNotice');
assert(animFallSrc.includes('if (p.batched)'), 'batched fallen block skips per-frame posing');
assert(animFallSrc.includes('p._bt < 0.25'), 'batched fallen aging/shadow is throttled');
const socSrc2 = section(bin, 'function socUpdate', 'const BUBBLE_GEO');
assert(socSrc2.includes('SOC._sepAcc'), 'bin separation is throttled');
assert(socSrc2.includes('1 / 30'), 'bin separation runs at 30 Hz');
const disposeSrc = section(host, 'function disposeModel(p)', 'function disposeGhost');
assert(disposeSrc.includes('m.batchMeshes'), 'batched merged geometry is disposed');

// The mound rebuild itself: one render mesh for all records, replaced (and its
// old geometry disposed) when a record changes such as the carton flatten.
const rebuildSrc = section(bin, 'function rebuildMoundMesh', 'function fillBinStageHeap');
const moundCtx = vm.createContext({
  TAU: Math.PI * 2,
  THREE: { Matrix4: Mat4, Vector3: Vec3, Matrix3: Mat3, BufferGeometry: Geo, Float32BufferAttribute: F32, Mesh, Group, SphereGeometry: function () { return makeGeo([[0, 0, 0], [1, 0, 0], [0, 1, 0]]); } },
  BSTAGE: { set: new Group(), mounds: [
    { x: 1, y: -0.02, z: 2, sx: 1, sy: 1, sz: 1, ry: 0 },
    { x: 3, y: -0.02, z: 4, sx: 2, sy: 0.5, sz: 1.5, ry: 1 },
    { x: 5, y: -0.02, z: 6, sx: 0.5, sy: 0.2, sz: 0.8, ry: 2 }
  ], moundMesh: null, moundMat: {} }
});
vm.runInContext(batchingSrc + rebuildSrc + '\nthis.rebuildMoundMesh = rebuildMoundMesh;', moundCtx);
const moundBStage = moundCtx.BSTAGE;
moundCtx.rebuildMoundMesh();
assert.equal(moundBStage.set.children.length, 1, 'all mounds baked into one render mesh');
assert.equal(moundBStage.moundMesh.geometry.attributes.position.count, 9, 'all mound vertices kept');
assert.equal(moundBStage.moundMesh.parent, moundBStage.set, 'mound render mesh is parented to the stage set');
const firstMoundMesh = moundBStage.moundMesh;
moundBStage.mounds[0].sy = 0.014; // flattened under the carton
moundCtx.rebuildMoundMesh();
assert.notEqual(moundBStage.moundMesh, firstMoundMesh, 'flatten rebuilds the render mesh');
assert.equal(firstMoundMesh.geometry.disposed, true, 'old mound geometry disposed');
assert.equal(moundBStage.moundMesh.geometry.attributes.position.count, 9, 'flatten keeps all vertices');

console.log('Culling checks passed: render-pass restore, providers, main roots, bin stage roots, CPU gates, static batching.');
