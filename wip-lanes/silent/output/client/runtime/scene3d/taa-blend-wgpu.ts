// taaDrawBlendedMask marks alpha-blended and additive meshes reactive, for TAAUConfig.ReactiveMask.
function taaDrawBlendedMask(st: any, r: any, pass: any, drawList: any, depthView: any, ms: boolean) {
  const list = drawList.alpha.concat(drawList.additive).filter((o: any) => o && !o.viewCulled && o.retainedGeometry && o.modelMatrix?.length >= 16);
  if (!list.length) return 0;
  const mask = taaInstancePipeline(st, r, true, ms), data = new Float32Array(36);
  taaGrowBuffer(r, st, "blendedUniform", "gosx-taa-blended", 144, true);
  const models = taaGrowBuffer(r, st, "blendedModels", "gosx-taa-blended-models", list.length * 64);
  data.set(st.jitteredViewProjection, 0);
  r.device.queue.writeBuffer(st.blendedUniform, 0, data, 0, 36);
  pass.setPipeline(wgpuRequirePipeline(mask.pipeline));
  pass.setBindGroup(0, r.device.createBindGroup({ layout: taaVelocityPipeline(st, r).layout, entries: [{ binding: 0, resource: { buffer: st.blendedUniform, size: 144 } }] }), [0]);
  pass.setBindGroup(1, r.device.createBindGroup({ layout: mask.depthLayout, entries: [{ binding: 0, resource: depthView }] }));
  let drawn = 0;
  list.forEach((obj: any, i: number) => {
    r.device.queue.writeBuffer(models, i * 64, new Float32Array(obj.modelMatrix.slice(0, 16)));
    if (!r.bindPositions(pass, 0, obj)) return;
    pass.setVertexBuffer(1, models, i * 64, 64);
    const indices = r.bindIndices(pass, obj);
    if (indices > 0) pass.drawIndexed(indices); else pass.draw(obj.vertexCount);
    drawn += 1;
  });
  return drawn;
}
