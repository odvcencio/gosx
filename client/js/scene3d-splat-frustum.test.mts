import test from 'node:test';
import assert from 'node:assert/strict';
import { splatStreamView } from '../runtime/scene3d/splat-frustum.ts';
import type { SplatStreamPage } from '../runtime/scene3d/splat-stream.ts';

const identity = (): number[] => [1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1];
const page = (min:[number,number,number], max:[number,number,number]):SplatStreamPage => ({id:0,offset:0,count:1,min,max,shScale:0,children:[]});
const perspective = ():number[] => {
  const f=1/Math.tan(Math.PI/6), n=.1, far=100;
  return [f,0,0,0, 0,f,0,0, 0,0,-(far+n)/(far-n),-1, 0,0,-2*far*n/(far-n),0];
};

test('frustum follows node movement and rejects only bounds fully outside', () => {
  const model=identity(), view=identity(), proj=perspective();
  const isVisible=splatStreamView(model,'y',view,proj,500).visible;
  assert.equal(isVisible(page([20,0,-5],[21,1,-4])),false);
  model[12]=-20;
  assert.equal(splatStreamView(model,'y',view,proj,500).visible(page([20,0,-5],[21,1,-4])),true);
  assert.equal(splatStreamView(identity(),'y',view,proj,500).visible(page([0,0,-.05],[0,0,-.01])),false);
  assert.equal(splatStreamView(identity(),'y',view,proj,500).visible(page([0,0,-.11],[0,0,-.09])),true);
});

test('camera inverse, nonuniform conservative scale and all source axes', () => {
  const model=identity(); model[0]=2; model[5]=3; model[10]=4; model[12]=3;
  const view=identity(); view[12]=-5;
  const result=splatStreamView(model,'y',view,perspective(),200);
  assert.deepEqual(result.eye,[1,0,0]);
  assert.equal(result.pixelsPerRadian,400);
  for (const axis of ['y','-y','z','-z'] as const) {
    const transformed=splatStreamView(identity(),axis,identity(),perspective(),100);
    const y = axis === 'z' ? 2 : axis === '-z' ? -2 : 0;
    const z = axis === 'y' ? -2 : axis === '-y' ? 2 : 0;
    assert.equal(transformed.visible(page([-.1,y-.1,z-.1],[.1,y+.1,z+.1])),true);
    assert.equal(transformed.visible(page([-.1,-y-.1,-z-.1],[.1,-y+.1,-z+.1])),false);
    assert.equal(transformed.visible(page([30,30,30],[31,31,31])),false);
  }
});

test('degenerate and non-finite transforms fail open', () => {
  const bad=identity(); bad[0]=0;
  assert.equal(splatStreamView(bad,'y',identity(),perspective(),100).visible(page([100,100,100],[101,101,101])),true);
});
