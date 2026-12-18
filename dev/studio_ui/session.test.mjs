import test from 'node:test';
import assert from 'node:assert/strict';
import {buildPreviewBundle, sessionStore} from './session.mjs';
import {serializeScenePatch} from './presets.mjs';

const patch = (sceneId = 'scene', edits = []) => serializeScenePatch({sceneId, edits, graph: null, tracks: []});
function memoryStorage() {
  const values = new Map();
  return {values, getItem: key => values.has(key) ? values.get(key) : null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key)};
}

test('session storage is isolated by project path and scene and validates persisted patches', () => {
  const storage = memoryStorage();
  const a = sessionStore(storage, '/project/a', 'scene'), b = sessionStore(storage, '/project/b', 'scene'), c = sessionStore(storage, '/project/a', 'other');
  assert.equal(a.load(), null);
  a.save(patch());
  assert.equal(a.load(), patch());
  assert.equal(b.load(), null);
  assert.equal(c.load(), null);
  assert.throws(() => a.save(patch('other')));
  assert.throws(() => a.save('{bad'));
  storage.setItem([...storage.values.keys()][0], 'bad');
  assert.throws(() => a.load());
  a.save(patch());
  a.clear();
  assert.equal(a.load(), null);
});

test('session storage rejects oversized payloads and storage errors propagate', () => {
  const storage = memoryStorage(), store = sessionStore(storage, '/p', 's');
  const tooLarge = ' '.repeat(1024 * 1024 + 1);
  assert.throws(() => store.save(tooLarge));
  const broken = sessionStore({getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); }}, '/p', 's');
  assert.throws(() => broken.load(), /blocked/);
  assert.throws(() => broken.save(patch('s')), /blocked/);
  assert.throws(() => broken.clear(), /blocked/);
});

test('preview safely escapes markup and scripts, validates patch and reports missing targets', () => {
  const source = patch('s', [{nodeId: 'missing', field: 'color', expected: '#888888', value: '</script>'}]);
  const html = buildPreviewBundle({projectPath: '/project?x=1', sceneId: 's', patch: source, title: '</script><img src=x onerror=alert(1)>'});
  assert.match(html, /sandbox="allow-scripts allow-same-origin"/);
  assert.match(html, /src="\/project\?x=1"/);
  assert.match(html, /\\u003c/);
  assert.doesNotMatch(html, /<img src=x/);
  assert.match(html, /openScene\(frame\.contentWindow/);
  assert.match(html, /Patch target is missing/);
  assert.throws(() => buildPreviewBundle({projectPath: '/p', sceneId: 's', patch: '{bad'}));
  assert.throws(() => buildPreviewBundle({projectPath: '/p', sceneId: 's', patch: patch('other')}));
  assert.throws(() => buildPreviewBundle({projectPath: 'https://evil.test/x', sceneId: 's', patch: source}));
});
