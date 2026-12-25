  // Pipeline choices that follow from an object: front face, Selena attributes, point matrices.
  // WebGPU Renderer

  // The pipeline prepare pass, the colour pass and every shadow pass each ask whether an object's
  // model matrix mirrors it. The answer is read once per rendered frame and kept on the draw record,
  // which the scene rebuilds each frame; a record drawn again in a later render() reads it afresh.
  var webGPUReflectSerial = 0;
  function sceneWebGPUObjectReflected(obj: any) {
    if (!obj.directVertices) return obj.directVertices;
    if (obj._gosxWGPUReflectSerial === webGPUReflectSerial && obj._gosxWGPUReflectMatrix === obj.modelMatrix) return obj._gosxWGPUReflectValue;
    var reflectedDirect = sceneAffineDeterminant(obj.modelMatrix, 0) < 0; if (obj.skin && sceneAffineDeterminant(obj.skin.jointMatrices, 0) < 0) reflectedDirect = !reflectedDirect; // joints carry a skinned model's transform
    obj._gosxWGPUReflectSerial = webGPUReflectSerial; obj._gosxWGPUReflectMatrix = obj.modelMatrix; obj._gosxWGPUReflectValue = reflectedDirect;
    return reflectedDirect;
  }

  function sceneWebGPUPipelineKind(reflected: any, base: any) {
    return reflected ? base + "-cw" : base;
  }

  function sceneWebGPUSelenaPipelineOptions(obj: any, reflectedDirect: any) {
    var selenaPipelineOptions = obj.doubleSided
      ? { cullMode: "none" }
      : (reflectedDirect ? { frontFace: "cw" } : null);
    return selenaPipelineOptions;
  }

  function sceneWebGPUSelenaPipelineSuffix(obj: any, reflectedDirect: any) {
    return obj.doubleSided ? ":ds" : (reflectedDirect ? ":cw" : "");
  }

  function sceneSelenaAttributeSource(name: any) {
    switch (name) {
    case "position": return "positions";
    case "normal": return "normals";
    case "uv": return "uvs";
    default: return "";
    }
  }

  function sceneSelenaAttributeComponents(type: any) {
    switch (String(type || "")) {
    case "vec2": return 2;
    case "vec3": return 3;
    case "vec4": return 4;
    // float scalars bind one component. Unknown declared types are invalid
    // descriptor metadata: report 0 so program creation fails closed instead
    // of silently widening a scalar stream to a vec3 fetch.
    case "float": return 1;
    default: return 0;
    }
  }

  function selenaPipelineFrontFace(options: any) {
    return options?.frontFace === "cw" ? "cw" : "ccw";
  }

  function sceneWebGPUPointModelMatrix(entry: any, _pointsTilt: any, _pointsModelMat: any) {
    var pointsModelMat = _pointsModelMat;
    if (entry.parentMatrix) {
      sceneMat4MultiplyInto(_pointsTilt, entry.parentMatrix, _pointsModelMat);
      pointsModelMat = _pointsTilt;
    }
    return pointsModelMat;
  }

  // Shared light matrices use WebGL's [-w,+w] clip-Z convention. WebGPU
  // clips depth to [0,w], so fold z'=(z+w)/2 into a fresh matrix used by
  // both the depth pass and receiver sampling. Keeping one converted value
  // prevents producer/consumer drift and never mutates shared input.
  function sceneWebGPUShadowDepthMatrix(matrix: any) {
    if (!matrix || matrix.length < 16) return null;
    var out = new Float32Array(16);
    for (var col = 0; col < 4; col++) {
      out[col * 4] = matrix[col * 4];
      out[col * 4 + 1] = matrix[col * 4 + 1];
      out[col * 4 + 2] = (matrix[col * 4 + 2] + matrix[col * 4 + 3]) * 0.5;
      out[col * 4 + 3] = matrix[col * 4 + 3];
    }
    return out;
  }
