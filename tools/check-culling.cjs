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

console.log('Culling checks passed: render-pass restore, providers, main roots, bin stage roots, CPU gates.');
