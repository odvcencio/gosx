"use strict";
const test = require("node:test");
const { sceneFactoryProbe, transpileScene3DSource } = require("./scene3d-test-source.ts");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("node:module").createRequire(path.join(__dirname, "../runtime/package.json"))("typescript");
const { readSceneCoreSource, readSceneMountWebGLSource } = require("./scene3d-test-source.ts");

function runtime(): import("node:vm").Context {
  const context = vm.createContext({ window: { __gosx_scene3d_api: {} }, console });
  for (const name of ["10-runtime-primitives.ts", "10-runtime-scene-utils.ts", "11-scene-math.ts", "12-scene-geometry.ts", "13-scene-material.ts", "10-runtime-scene-core.ts", "15-scene-draw-plan.ts", "15b-scene-planner.ts"]) {
    let source = name === "10-runtime-scene-core.ts" ? readSceneCoreSource() : fs.readFileSync(path.join(__dirname, "bootstrap-src", name), "utf8");
    if (name === "10-runtime-scene-core.ts") source = source.slice(0, source.indexOf("// Scene3D shared API"));
    vm.runInContext(source, context, { filename: name });
  }
  return context;
}

test("material fast path checks every snapshot field including late mutations", () => {
  const api = runtime();
  const keys: string[] = vm.runInContext("sceneObjectMaterialInputKeys", api);
  const values = keys.map((_, i) => i + 1);
  const record = Object.fromEntries(keys.map((key, i) => [key, values[i]]));
  assert.equal(api.sceneObjectMaterialInputsMatch(record, values), true);
  for (const key of keys) {
    assert.equal(api.sceneObjectMaterialInputsMatch({ ...record, [key]: null }, values), false, key);
  }
});

test("material cache notices in-place edits to every specular and attenuation channel", () => {
  const api = runtime();
  for (const key of ["specularColor", "attenuationColor"]) {
    const item = api.normalizeSceneObject({ id: "tint", kind: "box", material: "standard" });
    let previous = api.sceneObjectMaterialProfile(item);
    for (let channel = 0; channel < 3; channel++) {
      const color = item[key];
      color[channel] = 0.25 * channel;
      const next = api.sceneObjectMaterialProfile(item);
      assert.notEqual(next, previous);
      assert.deepEqual(Array.from(next[key]), Array.from(color));
      assert.equal(api.sceneObjectMaterialProfile(item), next);
      previous = next;
    }
  }
});

test("a leading edit rehashes one CSS row while preserving order and nested colors", () => {
  const api = runtime();
  const rows = Array.from({ length: 64 }, (_, i) => ({ id: String(i), specularColor: [1, 1, 1] }));
  const signature = () => api.sceneCSSInputSignature({ instancedMeshes: rows.map(row => ({ ...row })) });
  const hashes = () => vm.runInContext("scenePlannerTelemetryState.cssRecordHashes", api);
  const initial = signature(), warm = hashes();
  rows[0].specularColor[1] = 0.5;
  const edited = signature();
  assert.notEqual(edited, initial);
  assert.equal(hashes() - warm, 1);
  assert.equal(signature(), edited);
  assert.equal(hashes() - warm, 1);
  rows[0].specularColor[1] = 1;
  assert.equal(signature(), initial);
  [rows[1], rows[2]] = [rows[2], rows[1]];
  assert.notEqual(signature(), initial);
});

test("CSS instance slots track changed prefixes and nested edits", () => {
  const api = runtime();
  const mesh: { id: string; color: string; count: number; specularColor?: number[] } = { id: "batch", color: "var(--ink)", count: 12 };
  const sig = () => api.sceneCSSInputSignature({ instancedMeshes: [mesh] });
  const initial = sig();
  assert.equal(sig(), initial);
  assert.notEqual(api.sceneCSSInputSignature({ background: "red", lights: [{ id: "sky" }], instancedMeshes: [mesh] }), initial);
  mesh.specularColor = [0, 0, 1];
  const nested = sig();
  mesh.specularColor[1] = 1;
  assert.notEqual(sig(), nested);
  delete mesh.specularColor;
  assert.equal(sig(), initial);
});

test("HTML rerasterization never serializes its previous generated texture into itself", () => {
  const api = runtime();
  api.document = {};
  // Exercise the real clone/serialization path, including an existing mirror
  // URL, rather than the authored-markup fallback used by non-DOM tests.
  class Element {
    declare attributes: Record<string, string>; declare innerHTML: string;
    constructor(attributes: Record<string, string>, markup: string) { this.attributes = { ...attributes }; this.innerHTML = markup; }
    cloneNode() { return new Element(this.attributes, this.innerHTML); }
    removeAttribute(key: string) { delete this.attributes[key]; }
    setAttribute(key: string, value: string) { this.attributes[key] = value; }
    querySelectorAll() { return []; }
  }
  api.XMLSerializer = class {
    serializeToString(element: Element) {
      const attrs = Object.entries(element.attributes).map(([k,v]) => `${k}="${String(v).replaceAll('&','&amp;').replaceAll('"','&quot;')}"`).join(' ');
      return `<div ${attrs}>${element.innerHTML}</div>`;
    }
  };
  vm.runInContext(sceneFactoryProbe("../runtime/scene3d/overlay-dom.ts", "createSceneOverlayDom",
    "globalThis.sceneHTMLTextureSerializeContent = sceneHTMLTextureSerializeContent;",
    "{ ...globalThis, sceneHTMLRevisions: { styles: {} } }"), api);
  const element = new Element({ class: 'relay', 'data-gosx-scope': 'terminal',
    'data-gosx-scene-html-texture-key': 'data:image/svg+xml,PREVIOUS_RASTER',
  }, '<strong>Charge 000</strong>');
  let firstLength = 0;
  for (let update = 0; update < 200; update++) {
    element.innerHTML = `<strong>Charge ${String(update).padStart(3,'0')}</strong>`;
    const previous = element.attributes['data-gosx-scene-html-texture-key'];
    const content = api.sceneHTMLTextureSerializeContent({ html: element.innerHTML }, element, 512, 192);
    assert.ok(!content.includes('data-gosx-scene-html-texture-key'));
    assert.ok(!content.includes(previous));
    assert.ok(content.includes(element.innerHTML));
    assert.ok(content.includes('data-gosx-scope="terminal"'));
    assert.equal(element.attributes['data-gosx-scene-html-texture-key'], previous, 'only the raster clone is stripped');
    const next = 'data:image/svg+xml,' + encodeURIComponent(content);
    if (!firstLength) firstLength = next.length;
    assert.equal(next.length, firstLength, 'equal-size markup keeps a constant raster payload');
    element.attributes['data-gosx-scene-html-texture-key'] = next;
  }
});

test("moving objects reuse material profiles and in-place appearance edits invalidate them", () => {
  const api = runtime();
  const object: {
    materialKind: string; color: string; roughness: number | string; texture: string; specularColor: number[];
    customUniforms: { pulse: number[] }; textureDescriptors: { baseColor: { uri: string; colorSpace: string } };
    x?: number; customFragment?: string; renderPass?: string;
  } = { materialKind: "standard", color: "#445566", roughness: .4,
    texture: "data:image/png;base64," + "a".repeat(4096),
    specularColor: [1, .8, .6], customUniforms: { pulse: [1, 2] },
    textureDescriptors: { baseColor: { uri: "/first.png", colorSpace: "srgb" } },
  };
  const first = api.sceneObjectMaterialProfile(object);
  assert.equal(api.sceneObjectMaterialProfile({ ...object }), first, "equal actors share profile identity");
  for (let frame = 0; frame < 180; frame++) {
    object.x = frame / 60;
    assert.equal(api.sceneObjectMaterialProfile(object), first);
  }
  for (const change of [
    () => object.color = "#778899",
    () => object.texture = object.texture.slice(0, -1) + "b",
    () => object.roughness = "var(--shell-roughness)",
    () => object.specularColor[1] = .25,
    () => object.customUniforms.pulse[1] = 9,
    () => object.textureDescriptors.baseColor.colorSpace = "linear",
    () => object.customFragment = "void main() {}",
    () => object.renderPass = "alpha",
  ]) {
    const prior = api.sceneObjectMaterialProfile(object);
    change();
    const next = api.sceneObjectMaterialProfile(object);
    assert.notEqual(next, prior);
    assert.notEqual(next.key, prior.key);
    assert.equal(api.sceneObjectMaterialProfile(object), next);
  }
});

test("material key construction is cached per object and only rebuilt for the changed object", () => {
  const api = runtime();
  vm.runInContext(`(()=>{ const orig = sceneMaterialProfileKey; globalThis.__keyCalls = 0; globalThis.__keyValues = [];
    sceneMaterialProfileKey = p => { globalThis.__keyCalls++; const k = orig(p); globalThis.__keyValues.push(k); return k; }; })()`, api);
  const calls = () => api.__keyCalls, built = () => api.__keyValues.splice(0);
  const make = () => ({ x: 0, materialKind: "standard", color: "#445566", roughness: .4,
    specularColor: [1, .8, .6], customUniforms: { pulse: [1, 2] },
    textureDescriptors: { baseColor: { uri: "/first.png", colorSpace: "srgb" } } });
  // Adjacent equal inputs (including fresh nested arrays/objects) rebuild nothing.
  const a = make(); api.sceneObjectMaterialProfile(a); built();
  a.x = 1; a.specularColor = [1, .8, .6]; a.customUniforms = { pulse: [1, 2] };
  a.textureDescriptors = { baseColor: { uri: "/first.png", colorSpace: "srgb" } };
  for (let i = 0; i < 5; i++) api.sceneObjectMaterialProfile(a);
  assert.equal(calls(), 1, "adjacent equal inputs avoid duplicate key construction");
  // Many objects recolored alike produce a single new key value.
  const objs = Array.from({ length: 20 }, make); objs.forEach(o => api.sceneObjectMaterialProfile(o));
  api.__keyCalls = 0; built(); objs.forEach(o => o.color = "#abcdef");
  const recolored = objs.map(o => api.sceneObjectMaterialProfile(o));
  assert.equal(new Set(built()).size, 1, "one new key for the shared recolor");
  assert.equal(calls(), 1, "all owners share one key computation after recoloring");
  // An in-place nested edit invalidates only its owner.
  const before = recolored.map(p => p.key); api.__keyCalls = 0; built(); objs[0].specularColor[1] = .25;
  const after = objs.map(o => api.sceneObjectMaterialProfile(o));
  assert.equal(calls(), 1, "only the changed object rebuilds its key");
  assert.notEqual(after[0].key, before[0]);
  assert.deepEqual(after.slice(1).map(p => p.key), before.slice(1));
  // A near match differing only in specularColor is not reused.
  const near = make(); near.color = "#abcdef"; near.specularColor = [1, .800001, .6];
  api.__keyCalls = 0;
  assert.notEqual(api.sceneObjectMaterialProfile(near).key, after[1].key);
  assert.equal(calls(), 1);
});

test("material indices remain bundle-local with shared, frozen and interleaved profiles", () => {
  const api=runtime(), profile=api.sceneObjectMaterialProfile({color:"#123456"});
  const frozen=Object.freeze({...profile,color:"#654321",key:"frozen"});
  const first={materials:[]}, second={materials:[]}, a=new Map(), b=new Map();
  assert.equal(api.sceneBundleMaterialIndex(first,a,profile),0);
  assert.equal(api.sceneBundleMaterialIndex(second,b,frozen),0);
  assert.equal(api.sceneBundleMaterialIndex(second,b,profile),1);
  for(let i=0;i<100;i++) {
    assert.equal(api.sceneBundleMaterialIndex(first,a,profile),0);
    assert.equal(api.sceneBundleMaterialIndex(second,b,profile),1);
    assert.equal(api.sceneBundleMaterialIndex(second,b,frozen),0);
  }
  assert.equal(first.materials.length,1);
  assert.equal(second.materials.length,2);
  assert.equal(JSON.stringify(profile).includes("_sceneBundle"),false);
  assert.equal(typeof profile._sceneBundleToken,"number");
});

test("direct TRS matrices match point transforms with rotation, nonuniform scale and drift", () => {
  const api = runtime();
  for (let frame = 0; frame < 40; frame++) {
    const object = { x: frame / 7, y: -.7, z: -3, rotationX: .27, rotationY: frame*.09, rotationZ: -.15,
      scaleX: 1.7, scaleY: frame%2 ? -.8 : .8, scaleZ: .6,
      spinX: .15, spinY: -.2, spinZ: .11, shiftX: .3, shiftY: .2, shiftZ: .1, driftPhase: .4, driftSpeed: 1.3 };
    const t=frame*.07, matrix=api.sceneObjectModelMatrix(object,t);
    for (const p of [[0,0,0],[1,0,0],[0,1,0],[0,0,1],[.3,-.7,1.5]]) {
      const expected: Record<string, number>={}; api.translateScenePointInto(expected,...p,object,t);
      for (const [axis,k] of ['x','y','z'].map((axis,k): [string, number]=>[axis,k])) {
        const actual=matrix[k]*p[0]+matrix[k+4]*p[1]+matrix[k+8]*p[2]+matrix[k+12];
        assert.ok(Math.abs(actual-expected[axis])<.00001, axis);
      }
    }
  }
});

// The Go side of this fixture is TestObjectMotionCrossRuntimeFixture in scene.
test("a spinning and floating object is where Go raycasts and native previews place it", () => {
  const api = runtime();
  const samples: { object: object; time: number; points: { local: number[]; world: number[] }[] }[] =
    JSON.parse(fs.readFileSync(path.join(__dirname, "testdata/object-motion.json"), "utf8"));
  for (const { object, time, points } of samples) {
    for (const { local, world } of points) {
      const out = { x: 0, y: 0, z: 0 };
      api.translateScenePointInto(out, ...local, object, time);
      [out.x, out.y, out.z].forEach((value, axis) => assert.ok(Math.abs(value - world[axis]) < 1e-12, JSON.stringify({ object, time, local, out })));
    }
  }
});

test("affine bounds and camera depths enclose the actual transformed corners", () => {
  const api=runtime(), local={minX:-2,maxX:1,minY:-.5,maxY:3,minZ:-1,maxZ:2};
  const camera={x:3,y:4,z:8,rotationX:-.5,rotationY:.2,rotationZ:.1};
  for(let i=0;i<40;i++) {
    const object={x:i*.1,y:1,z:-2,rotationX:.3,rotationY:i*.13,rotationZ:-.2,scaleX:1.5,scaleY:.7,scaleZ:i%2?-.9:.9};
    const m=api.sceneObjectModelMatrix(object,0), bounds=api.sceneTransformMeshBounds(local,m);
    const actual: Record<string, number>={minX:Infinity,minY:Infinity,minZ:Infinity,maxX:-Infinity,maxY:-Infinity,maxZ:-Infinity};
    for(let j=0;j<8;j++) {
      const p: Record<string, number>={}; api.translateScenePointInto(p,j&1?local.maxX:local.minX,j&2?local.maxY:local.minY,j&4?local.maxZ:local.minZ,object,0);
      for(const axis of ['X','Y','Z']) { actual['min'+axis]=Math.min(actual['min'+axis],p[axis.toLowerCase()]); actual['max'+axis]=Math.max(actual['max'+axis],p[axis.toLowerCase()]); }
    }
    for(const k in actual) assert.ok(Math.abs(actual[k]-bounds[k])<.00001,k);
    // Move camera components in opposite directions: their sum remains the
    // same, but the depth result must follow the actual pose.
    camera.x+=.03; camera.z-=.03;
    const depth=api.sceneBoundsDepthMetrics(bounds,camera,object), expected=[];
    for(let j=0;j<8;j++) {
      const p=api.sceneInverseRotatePoint({x:(j&1?bounds.maxX:bounds.minX)-camera.x,y:(j&2?bounds.maxY:bounds.minY)-camera.y,z:(j&4?bounds.maxZ:bounds.minZ)-camera.z},camera.rotationX,camera.rotationY,camera.rotationZ);
      expected.push(-p.z);
    }
    assert.ok(Math.abs(depth.near-Math.min(...expected))<.00001);
    assert.ok(Math.abs(depth.far-Math.max(...expected))<.00001);
  }
});

test("profile reuse observes registry changes and keeps dynamic shader factories live", () => {
  const api = runtime();
  const object = { materialKind: "shell" };
  const first = api.sceneObjectMaterialProfile(object);
  api.registerSceneMaterialProfile("shell", { opacity: .5, shaderData: [2, .1, .9] });
  const registered = api.sceneObjectMaterialProfile(object);
  assert.notEqual(registered, first);
  assert.equal(registered.opacity, .5);
  let pulse = 0;
  api.registerSceneMaterialProfile("shell", { shaderData: () => [2, ++pulse, 1] });
  const a = api.sceneObjectMaterialProfile(object);
  const b = api.sceneObjectMaterialProfile(object);
  assert.notEqual(a, b);
  assert.ok(b.shaderData[1] > a.shaderData[1]);
  api.unregisterSceneMaterialProfile("shell");
  assert.notEqual(api.sceneObjectMaterialProfile(object).key, registered.key);
});

test("CSS property reads are shared within a resolution pass and refresh on the next pass", () => {
  const api = runtime();
  let reads = 0, color = "#123456";
  api.window.getComputedStyle = () => ({ getPropertyValue: (name: string) => { reads++; return name === "--shell" ? color : ""; } });
  const mount = {};
  const pass = api.sceneCSSResolverContext({ mount });
  for (let i = 0; i < 1000; i++) {
    assert.equal(api.sceneCSSReadPropertyOnElement(pass, mount, "--shell"), color);
    assert.equal(api.sceneCSSReadPropertyOnElement(pass, mount, "--missing"), null);
  }
  assert.equal(reads, 2, "cache empty inherited properties as well as existing values");
  color = "#abcdef";
  const next = api.sceneCSSResolverContext({ mount, revision: 2 });
  assert.equal(api.sceneCSSReadPropertyOnElement(next, mount, "--shell"), color);
  assert.equal(reads, 3);
});

test("embedded texture content is scanned once across changing frame seeds and both planners", () => {
  const api = runtime();
  const texture = "data:image/png;base64," + "a".repeat(1024 * 1024);
  const first = api.scenePlannerHashString(2166136261, texture);
  assert.equal(api.sceneLongStringHashScannedUnits, texture.length);
  for (let frame = 0; frame < 180; frame++) {
    assert.equal(api.scenePlannerHashString(frame, texture), api.sceneHashString(frame, texture));
  }
  assert.equal(api.sceneLongStringHashScannedUnits, texture.length);
  assert.equal(api.scenePlannerHashString(2166136261, texture), first);
  assert.notEqual(api.scenePlannerHashString(2166136260, texture), first);
  assert.notEqual(api.scenePlannerHashString(2166136261, texture.slice(0, -1) + "b"), first);
});

test("cached texture digest preserves keyed material appearance invalidation", () => {
  const api = runtime();
  const texture = "data:image/png;base64," + "a".repeat(4096);
  const material = { key: "stable:" + texture, kind: "standard", texture, color: "#ffffff", opacity: 1, emissive: 0, roughness: .5, metalness: .3 };
  const hash = (value: object) => api.scenePlannerMaterialsHash({ materials: [value] });
  const initial = hash(material);
  for (const [field, value] of Object.entries({ color: "#113355", opacity: .4, emissive: .7, roughness: .8, metalness: .6, texture: texture.slice(0, -1) + "b" })) {
    assert.notEqual(hash({ ...material, [field]: value }), initial, field);
  }
  assert.equal(hash({ ...material }), initial);
});

test("texture digest retention is bounded by entry count and total string storage", () => {
  const api = runtime();
  // Smaller budgets exercise real eviction without allocating large fixtures.
  api.sceneLongStringHashMaxEntries = 3;
  api.sceneLongStringHashMaxUnits = 1400;
  const value = "a".repeat(400);
  const original = api.scenePlannerHashString(123, value);
  for (let i = 0; i < 20; i++) api.sceneHashString(i, value + i);
  assert.ok(api.sceneLongStringHashes.size <= 3);
  assert.ok(api.sceneLongStringHashUnits <= 1400);
  assert.equal(api.scenePlannerHashString(123, value), original, "eviction must not change a digest");
  api.sceneHashString(1, "x".repeat(1500));
  assert.ok(api.sceneLongStringHashUnits <= 1400, "oversized strings must not enter the cache");
});

test("material identities stay compact, exact and bounded with embedded atlases", () => {
  const api = runtime();
  const texture = "data:image/png;base64," + "a".repeat(1024 * 1024);
  const material = {kind:"standard", color:"#ffffff", texture, opacity:1};
  const first = api.sceneMaterialProfileKey(material);
  assert.ok(first.length < 1024, "material lookup must not concatenate the atlas into every actor key");
  for (let i = 0; i < 180; i++) assert.equal(api.sceneMaterialProfileKey({...material}), first);
  assert.notEqual(api.sceneMaterialProfileKey({...material, texture:texture.slice(0,-1)+"b"}), first);
  const token = api.sceneMaterialIdentityAtom(texture);
  assert.notEqual(api.sceneMaterialIdentityAtom(token), token, "literal values cannot impersonate interned tokens");
  for (let i = 0; i < 80; i++) api.sceneMaterialIdentityAtom("x".repeat(300)+i);
  assert.ok(vm.runInContext("sceneMaterialIdentityAtoms.size", api) <= 64);
  assert.ok(vm.runInContext("sceneMaterialIdentityUnits", api) <= 16*1024*1024);
  assert.notEqual(api.sceneMaterialIdentityAtom("x".repeat(300)), token, "an evicted token must never identify different data");
});

interface PlannerScene {
  materials: object[];
  objects: { id: string; kind: string; materialIndex: number; x: number | string; y: number; z: number }[];
  meshObjects: { id: string; kind: string; materialIndex: number; depthCenter: number | string; vertexOffset: number; vertexCount: number }[];
}
test("numeric camera depths and poses reuse CSS resolution while the draw plan stays current", () => {
  const api = runtime();
  let reads = 0, tint = "#123456";
  api.window.getComputedStyle = () => ({getPropertyValue: (name: string) => {
    reads++; return name === "--shell" ? tint : "";
  }});
  const mount = {}, camera = {x:0,y:0,z:10}, viewport = {width:800,height:600};
  const make = (frame: number, depth: number | string = frame + 4): PlannerScene => ({
    materials: [{kind:"standard",color:"var(--shell)",opacity:1}],
    objects: [{id:"pilot",kind:"box",materialIndex:0,x:frame,y:0,z:0}],
    meshObjects: [{id:"bug",kind:"mesh",materialIndex:0,depthCenter:depth,vertexOffset:0,vertexCount:3}],
  });
  let source = make(0), prepared = api.prepareScene(source,camera,viewport,null,{mount,revision:0});
  const initialReads = reads, signature = prepared.cssCache.inputSignature;
  assert.equal(prepared.ir.materials[0].color, tint);
  for (let frame=1;frame<=60;frame++) {
    source=make(frame);
    const prior=prepared;
    prepared=api.prepareScene(source,camera,viewport,prior,{mount,revision:0});
    assert.equal(prepared.cssCache.inputSignature,signature);
    assert.equal(prepared.ir.objects[0].x,frame);
    assert.equal(prepared.ir.meshObjects[0].depthCenter,frame+4);
    // Mesh depth reaches the plan through the pass buckets, which a cache hit
    // re-reads from the current records; it no longer forces a rebuild.
    assert.equal(prepared.signature,prior.signature,"mesh depth alone does not rebuild the plan");
    assert.equal(prepared.pbrPasses.opaque[0],source.meshObjects[0],"cached passes follow the current records");
  }
  assert.equal(reads,initialReads,"camera movement must not repeat computed-style reads");
  tint="#abcdef";
  prepared=api.prepareScene(source,camera,viewport,prepared,{mount,revision:1});
  assert.equal(prepared.ir.materials[0].color,tint);
  assert.ok(reads>initialReads,"a CSS revision still refreshes appearance");
  source=make(0,"var(--depth, 7)");
  prepared=api.prepareScene(source,camera,viewport,prepared,{mount,revision:1});
  assert.equal(prepared.ir.meshObjects[0].depthCenter,7);
  source=make(0,42);
  prepared=api.prepareScene(source,camera,viewport,prepared,{mount,revision:1});
  assert.equal(prepared.ir.meshObjects[0].depthCenter,42,"removing a CSS binding must discard its old patch");
  api.testNow=1000;
  vm.runInContext("Date.now = () => testNow",api);
  prepared=api.prepareScene(source,camera,viewport,prepared,{mount,revision:1,animationUntil:2000});
  const animationReads=reads;
  api.testNow=1020;
  tint="#fedcba";
  prepared=api.prepareScene(source,camera,viewport,prepared,{mount,revision:1,animationUntil:2000});
  assert.ok(reads>animationReads,"active CSS transitions refresh each transition frame");
  assert.equal(prepared.ir.materials[0].color,tint);
  const numeric=api.sceneCSSInputSignature(make(0));
  assert.notEqual(api.sceneCSSInputSignature(make(0,"var(--depth, 7)")),numeric);
  source=make(0);source.meshObjects[0].id="replacement";
  assert.notEqual(api.sceneCSSInputSignature(source),numeric,"replacement targets invalidate indexed patches");
  source=make(0);source.objects[0].x="var(--position, 1)";
  assert.notEqual(api.sceneCSSInputSignature(source),numeric);
});

test("CSS field tags distinguish missing properties and in-place edits", () => {
  const api = runtime();
  for (const collection of ["materials", "meshObjects", "instancedMeshes"]) {
    const record: { id: string; roughness?: string; metalness?: string } = { id: "panel", roughness: "var(--finish)" };
    const hash = () => api.sceneCSSInputSignature({ [collection]: [record] });
    const original = hash();
    delete record.roughness;
    const absent = hash();
    record.metalness = "var(--finish)";
    assert.equal(new Set([original, absent, hash()]).size, 3, collection);
    delete record.metalness;
    record.roughness = "var(--finish)";
    assert.equal(hash(), original);
    record.roughness = "var(--other)";
    assert.notEqual(hash(), original);
  }
});

interface RetainedMesh {
  id: string; kind: string; materialIndex: number; renderPass: string; _renderPassDerived: boolean | null;
  depthCenter: number; vertexOffset: number; vertexCount: number; retainedGeometry: boolean; opacity?: string; color?: string;
}
test("producer-stamped retained meshes avoid repeated CSS string hashing without masking mutations", (t) => {
  const api = runtime();
  const makeRecord = (index: number): RetainedMesh => ({
    id: `actor-${index}`, kind: "mesh", materialIndex: index % 7,
    renderPass: "opaque", _renderPassDerived: false,
    depthCenter: index / 10, vertexOffset: 0, vertexCount: 36,
    retainedGeometry: true,
  });
  const owners = Array.from({ length: 832 }, () => ({}));
  const stamped = owners.map((owner, index) => {
    const record = makeRecord(index);
    api.sceneStampRetainedMeshCSSInput(record, owner);
    return record;
  });
  const generic = stamped.map((_, index) => makeRecord(index));
  const countStringHashes = (records: RetainedMesh[]) => {
    let calls = 0;
    const original = api.scenePlannerHashString;
    api.scenePlannerHashString = function(...args: unknown[]) { calls++; return original(...args); };
    const started = process.hrtime.bigint();
    for (let iteration = 0; iteration < 80; iteration++) {
      api.sceneCSSInputSignature({ meshObjects: records });
    }
    const elapsedMS = Number(process.hrtime.bigint() - started) / 1e6;
    api.scenePlannerHashString = original;
    return { calls, elapsedMS };
  };
  const fast = countStringHashes(stamped);
  const slow = countStringHashes(generic);
  assert.ok(fast.calls < slow.calls / 8,
    `guarded fingerprints should remove per-record string hashes (${fast.calls} vs ${slow.calls})`);
  t.diagnostic(`66,560 retained records: stamped=${fast.elapsedMS.toFixed(2)}ms/${fast.calls} string hashes generic=${slow.elapsedMS.toFixed(2)}ms/${slow.calls}`);
  const measureFreshFrames = (stamp: boolean) => {
    const started = process.hrtime.bigint();
    for (let frame = 0; frame < 80; frame++) {
      const records = owners.map((owner, index) => {
        const record = makeRecord(index);
        if (stamp) api.sceneStampRetainedMeshCSSInput(record, owner);
        return record;
      });
      api.sceneCSSInputSignature({ meshObjects: records });
    }
    return Number(process.hrtime.bigint() - started) / 1e6;
  };
  const stampedFreshMS = measureFreshFrames(true);
  const genericFreshMS = measureFreshFrames(false);
  t.diagnostic(`80 fresh 832-record frames incl stamping: stamped=${stampedFreshMS.toFixed(2)}ms generic=${genericFreshMS.toFixed(2)}ms`);
  const sameOwner = {};
  const firstFrame = makeRecord(5);
  api.sceneStampRetainedMeshCSSInput(firstFrame, sameOwner);
  const firstFrameSignature = api.sceneCSSInputSignature({ meshObjects: [firstFrame] });
  const secondFrame = makeRecord(5);
  api.sceneStampRetainedMeshCSSInput(secondFrame, sameOwner);
  assert.equal(api.sceneCSSInputSignature({ meshObjects: [secondFrame] }), firstFrameSignature,
    "fresh producer records with the same owner and tuple retain their CSS signature");
  secondFrame.materialIndex++;
  api.sceneStampRetainedMeshCSSInput(secondFrame, sameOwner);
  const changedMaterial = api.sceneCSSInputSignature({ meshObjects: [secondFrame] });
  assert.notEqual(changedMaterial, firstFrameSignature, "material-index changes invalidate the owner tuple");
  secondFrame.renderPass = "alpha";
  api.sceneStampRetainedMeshCSSInput(secondFrame, sameOwner);
  assert.notEqual(api.sceneCSSInputSignature({ meshObjects: [secondFrame] }), changedMaterial,
    "render-pass changes invalidate the owner tuple");

  const bundle = { meshObjects: [stamped[0]] };
  const initial = api.sceneCSSInputSignature(bundle);
  stamped[0].id = "replacement";
  assert.notEqual(api.sceneCSSInputSignature(bundle), initial, "identity mutation invalidates the producer stamp");
  stamped[0].id = "actor-0";
  api.sceneStampRetainedMeshCSSInput(stamped[0], owners[0]);
  const restored = api.sceneCSSInputSignature(bundle);
  stamped[0]._renderPassDerived = null;
  assert.notEqual(api.sceneCSSInputSignature(bundle), restored,
    "undefined/boolean/null render-pass provenance remains distinct");
  stamped[0]._renderPassDerived = false;
  api.sceneStampRetainedMeshCSSInput(stamped[0], owners[0]);
  const opaque = api.sceneCSSInputSignature(bundle);
  stamped[0].opacity = "var(--mesh-opacity)";
  assert.notEqual(api.sceneCSSInputSignature(bundle), opaque,
    "an added CSS material input falls back to the general record hash");
  const objectCollection = { objects: [stamped[1]] };
  const objectSignature = api.sceneCSSInputSignature(objectCollection);
  stamped[1].color = "var(--actor-color)";
  assert.notEqual(api.sceneCSSInputSignature(objectCollection), objectSignature,
    "a stamp is trusted only under the meshObjects collection schema");
});


test("HTML surface material keys stay compact without aliasing content changes", () => {
  const api=runtime(), entry={id:"relay"};
  const texture={key:"html:"+"a".repeat(1024*1024),width:512,height:256};
  const key=api.sceneHTMLTextureMaterialKey(entry,texture,.8);
  assert.ok(key.length<128);
  for(let i=0;i<60;i++) assert.equal(api.sceneHTMLTextureMaterialKey(entry,texture,.8),key);
  for(const [e,t,o] of [
    [{id:"other"},texture,.8],
    [entry,{...texture,key:texture.key.slice(0,-1)+"b"},.8],
    [entry,{...texture,width:1024},.8],
    [entry,{...texture,height:512},.8],
    [entry,texture,.7],
  ]) assert.notEqual(api.sceneHTMLTextureMaterialKey(e,t,o),key);
  assert.equal(texture.key.length,1024*1024+5,"upload identity is preserved");
});

test("instanced model templates preserve normalization and re-read batch appearance", () => {
  const api=runtime();
  const batch={id:"swarm",src:" /swarm.glb ",color:"#ffaa00",roughness:.2,visible:false,static:false,
    specularColor:[.8,.7,.6],instances:[{id:"alpha",x:2,scaleX:-1,rotationY:.5},null,
      {z:4,parentMatrix:[1,0,0,0,0,1,0,0,0,0,1,0,3,0,0,1]}]};
  const models=api.sceneInstancedGLBMeshToModels(batch,0);
  assert.equal(models.length,2);
  for(const [slot,index] of [[0,0],[1,2]]) {
    const instance=batch.instances[index]!;
    const raw: Record<string, unknown>={...instance,id:batch.id+"/"+(instance.id||"instance-"+index),src:batch.src};
    for(const key of ['color','roughness','visible','static','specularColor'] as const) raw[key]=batch[key];
    const expected=api.normalizeSceneModel(raw,"0-"+index);expected._instancedGLB=true;expected._instancedGLBSharedAppearance=false;
    assert.equal(JSON.stringify(models[slot]),JSON.stringify(expected));
  }
  assert.notEqual(models[0],models[1]);
  batch.color="#0011ff";batch.specularColor[1]=.1;
  const next=api.sceneInstancedGLBMeshToModels(batch,0);
  assert.equal(next[0].materialOverride.color,"#0011ff");
  assert.equal(next[0].materialOverride.specularColor[1],.1);
  assert.equal(models[0].materialOverride.color,"#ffaa00");
});


test("large instance batches normalize their shared declaration once", () => {
  const api=runtime(),normalize=api.normalizeSceneModel;let normalizations=0;
  api.normalizeSceneModel=(...args: unknown[])=>{normalizations++;return normalize(...args);};
  const batch: { id: string; src: string; color?: string; instances: object[] }={id:"swarm",src:"/actor.glb",instances:Array.from({length:180},(_,i)=>({id:String(i),x:i}))};
  const models=api.sceneInstancedGLBMeshToModels(batch,0);
  assert.equal(models.length,180);assert.equal(normalizations,1);
  assert.equal(new Set(models.map((m: { id: string })=>m.id)).size,180);
  batch.color="#abcdef";api.sceneInstancedGLBMeshToModels(batch,0);
  assert.equal(normalizations,2,"fresh commands re-evaluate shared appearance");
});

test("rigid declarations omit pose metadata while explicit empty clips retain bind semantics", () => {
  const api = runtime();
  const rigid = api.normalizeSceneInstancedGLBInstance({id:"same",x:1},0);
  assert.equal(Object.hasOwn(rigid,"animation"),false);
  const rigidModel = api.sceneInstancedGLBMeshToModels({id:"actors",src:"/a.glb",instances:[rigid]},0)[0];
  assert.equal(Object.hasOwn(rigidModel,"_crowdPose"),false);
  const idle = api.normalizeSceneInstancedGLBInstance({id:"same",animation:"Idle",animationTime:.75,animationLoop:true},0);
  const bind = api.normalizeSceneInstancedGLBInstance({id:"same",animation:""},0);
  assert.equal(Object.hasOwn(bind,"animation"),true);
  const model = api.sceneInstancedGLBMeshToModels({id:"actors",src:"/a.glb",instances:[idle]},0)[0];
  const empty = api.sceneInstancedGLBMeshToModels({id:"actors",src:"/a.glb",instances:[bind]},0)[0];
  assert.equal(model._crowdPose.animation,"Idle");
  assert.equal(empty._crowdPose.animation,"");
  // Dynamic poses must never enter the immutable hydration declaration key.
  api.__poseModels=[rigidModel,model,empty];
  vm.runInContext("globalThis.__poseKeys=__poseModels.map(m=>sceneInstancedGLBHydrationTemplates.get(m))",api);
  assert.equal(new Set(api.__poseKeys).size,1);
});


interface CrowdStageState {
  _crowdWebGLRequested: boolean; _crowdRenderer?: object; _modelHydrationGeneration?: number;
  _crowdWaiters: (() => void)[] | null;
}
interface StageResult {
  ok: boolean; error?: string;
  staged: { objects: { _crowdSkin: { atlas: object }; vertices: object }[]; modelSkins: object[] };
}

function crowdStageFixture() {
  const api = runtime();
  vm.runInContext(ts.transpileModule(readSceneMountWebGLSource(), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, api);
  const batch = api.normalizeSceneInstancedGLBMeshEntry({id:'mite',src:'/mite.glb',blendMode:'opaque',instances:[{id:'10000',animation:'Idle',animationTime:.3,animationLoop:true}]}, 0, null);
  const model = api.sceneCloneHydrationModel(api.sceneInstancedGLBMeshToModels(batch,0)[0]);
  assert.equal(model.materialOverride.blendMode, 'opaque');
  assert.equal(model._crowdPose.animation, 'Idle');
  const vertices = {joints:new Float32Array(4),weights:new Float32Array([1,0,0,0])};
  const shared = {...vertices,immutable:true,revision:0};
  const atlas = {primitives:new Map([[vertices,{vertices:shared,bounds:{}}]])};
  const asset = {objects:[{skin:{},skinIndex:0,vertices,material:{kind:'standard'}}],skins:[{}],animations:[],points:[],labels:[],sprites:[],html:[],lights:[]};
  let prepares=0;
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/model-hydration.ts"), api);
  { const hydration = fs.readFileSync(path.join(__dirname, '../runtime/scene3d/model-hydration.ts'), 'utf8');
    vm.runInContext(ts.transpileModule(hydration.slice(hydration.indexOf('  const SCENE_MATERIAL_OVERRIDE_SOURCE_KEYS'), hydration.indexOf('  function resolveSceneModelAssetURL(')), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, api); }
  api.asset = asset;
  vm.runInContext("sceneModelAssetCache.set('/mite.glb', { asset }); sceneModelAssetReady.add('/mite.glb');", api);
  api.gosxSceneEmit = () => {};
  vm.runInContext(transpileScene3DSource("../runtime/scene3d/model-looks.ts"), api);
  api.sceneModelHydrationIsCurrent=()=>true;
  api.ensureAnimationFeatureLoaded=async()=>({buildCrowdAtlas:()=>atlas,crowdPoseRows:()=>new Float32Array([1,2,.3])});
  return { api, model, atlas, asset, shared, renderer: { prepareCrowdAtlas: () => prepares++ }, prepares: () => prepares };
}

test("default opaque instanced batch reaches crowd staging with its resolved material override", async () => {
  const { api, model, atlas, asset, shared, renderer, prepares } = crowdStageFixture();
  const state={_crowdWebGLRequested:true,_crowdRenderer:renderer};
  const result: StageResult=await api.sceneModelHydrationAPI().stage(state,model,0,1);
  assert.equal(result.ok,true, result.error);
  assert.equal(prepares(),1);
  assert.equal(result.staged.objects[0]._crowdSkin.atlas,atlas);
  assert.equal(result.staged.objects[0].vertices,shared);
  assert.equal(result.staged.modelSkins.length,0);
  assert.equal(api.sceneCrowdPrimitiveMaterialEligible(asset.objects[0],{materialOverride:{opacity:.5}}),false);
  assert.equal(api.sceneCrowdPrimitiveMaterialEligible(asset.objects[0],{materialOverride:{materialKind:'custom'}}),false);
});

test("a crowd whose file is ready before the renderer waits for it and still draws as a crowd", async () => {
  const { api, model, atlas, renderer, prepares } = crowdStageFixture();
  const state: CrowdStageState = { _crowdWebGLRequested: true, _crowdWaiters: [] };
  let settled = false;
  const staging: Promise<StageResult> = api.sceneModelHydrationAPI().stage(state, model, 0, 1).then((result: StageResult) => { settled = true; return result; });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(settled, false, "staging waits for the renderer");
  state._crowdRenderer = renderer;
  api.sceneReleaseCrowdWaiters(state, true);
  const result = await staging;
  assert.equal(result.ok, true, result.error);
  assert.equal(prepares(), 1);
  assert.equal(result.staged.objects[0]._crowdSkin.atlas, atlas);
  assert.equal(state._crowdWaiters, null, "later crowds do not wait");
});

test("a crowd that waits for the renderer gives up when the scene is replaced or closed", async () => {
  const { api, model, prepares } = crowdStageFixture();
  const state: CrowdStageState = { _crowdWebGLRequested: true, _crowdWaiters: [], _modelHydrationGeneration: 1 };
  api.sceneModelHydrationIsCurrent = (meta: { generation: number }) => meta.generation === state._modelHydrationGeneration;
  const staging: Promise<StageResult> = api.sceneModelHydrationAPI().stage(state, model, 0, 1);
  await new Promise((resolve) => setTimeout(resolve, 5));
  api.invalidateSceneModelHydration(state);
  const result = await staging;
  assert.equal(result.ok, true, result.error);
  assert.equal(result.staged.objects.length, 0);
  assert.equal(prepares(), 0);
  assert.deepEqual([...state._crowdWaiters!], [], "the next generation can wait again");
});

test("CSS hot schemas match uncached hashing across replacements and in-place changes", () => {
  const api = runtime();
  for (const schema of ["Material", "Mesh", "Instanced"]) {
    const keys = vm.runInContext("sceneCSS" + schema + "InputKeys", api);
    const r = Object.fromEntries(keys.map((k: string, i: number) => [k, i + 1]));
    r.specularColor = [1, 0, 0];
    const check = (prefix = 17) => {
      const expected = api.sceneCSSHashRecordKeys(api.scenePlannerHashNumber(prefix, 1), r, keys);
      for (let i = 0; i < 2; i++) {
        assert.equal(api.sceneCSSHashCollection(prefix, [{...r}], keys), expected, schema);
      }
    };
    check();
    r.specularColor[0] = 0.999999;
    check();
    check(91);
    for (const key of keys) {
      const old = r[key];
      r[key] = "var(--changed)";
      check();
      delete r[key];
      check();
      r[key] = old;
      check();
    }
    r.color = {nested: [1,2]};
    check();
    r.color.nested[1] = 3;
    check();
  }
});
