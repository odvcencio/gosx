import assert from 'node:assert/strict';
import test from 'node:test';
import {moveKey, nearestKey, quantizeTime} from './timeline.mjs';

test('timeline quantizes to 60Hz and reorders while replacing duplicate positions', () => {
  assert.equal(quantizeTime(1.001), 1);
  const keys = [{time:0,value:1},{time:1,value:2},{time:2,value:3}];
  assert.deepEqual(moveKey(keys, 0, 1.001), [{time:1,value:1},{time:2,value:3}]);
  assert.deepEqual(moveKey(keys, 2, .5), [{time:0,value:1},{time:.5,value:3},{time:1,value:2}]);
  assert.deepEqual(keys, [{time:0,value:1},{time:1,value:2},{time:2,value:3}]);
});

test('timeline jumps to nearest key across tracks', () => {
  const tracks = [{keys:[{time:1},{time:4}]},{keys:[{time:2}]}];
  assert.equal(nearestKey(tracks, 2, -1), 1);
  assert.equal(nearestKey(tracks, 2, 1), 4);
  assert.equal(nearestKey(tracks, 0, -1), 0);
});
