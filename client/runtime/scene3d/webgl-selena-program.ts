  // Selena material programs for WebGL2.
  function sceneSelenaMaterialLayout(material: any) {
    var layout = material && material.shaderLayout;
    if (!layout || typeof layout !== "object") return null;
    if (!layout.uniformBlock || typeof layout.uniformBlock !== "object") return null;
    if (!Array.isArray(layout.uniformBlock.fields)) return null;
    return layout;
  }

  function sceneSelenaIsMaterial(material: any) {
    return Boolean(
      material &&
      material.shaderBackend === "selena" &&
      sceneSelenaMaterialLayout(material) &&
      typeof material.customVertex === "string" &&
      material.customVertex.trim() &&
      typeof material.customFragment === "string" &&
      material.customFragment.trim()
    );
  }

  function sceneSelenaFloatCount(type: any) { return ({ float: 1, vec2: 2, vec3: 3, vec4: 4, mat3: 9, mat4: 16 } as any)[String(type || "")] || 1; }
// webgpu-surface-state.ts carries an identical copy of this helper; each renderer backend chunk loads on its own, so this file must not depend on the other for a small pure function
  function sceneWebGLSelenaAttributeComponents(type: any) { return ({ float: 1, vec2: 2, vec3: 3, vec4: 4 } as any)[String(type || "")] || 0; }

  function sceneSelenaUniformDefault(layout: any, name: any) {
    var defaults = layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.defaults)
      ? layout.uniformBlock.defaults
      : [];
    for (var i = 0; i < defaults.length; i++) {
      if (defaults[i] && defaults[i].name === name) {
        return defaults[i].values;
      }
    }
    return undefined;
  }

  // Upload one resolved Selena uniform value by its DECLARED type (not by the
  // JS shape of the value): a `vec3` param given a bare number must still go
  // out as a vec3. Shared by the mesh path (uploadSelenaUniforms) and the
  // custom post path (createScenePostProcessor.applyCustomPost) so the two
  // cannot drift apart again — WebGL customPost previously carried its own
  // shape-driven copy that skipped reserved uniforms entirely.
  function sceneSelenaUploadScalar(value: any) {
    if (Array.isArray(value) || (value && typeof value.length === "number")) {
      return sceneNumber(value[0], 0);
    }
    return sceneNumber(value, 0);
  }

  function sceneSelenaUploadUniformArray(gl: any, loc: any, type: any, value: any, count: number) {
    sceneWebGLSelenaUploadUniformArrayImpl(gl, loc, type, value, count);
  }

  function sceneSelenaUploadUniform(gl: any, loc: any, type: any, value: any, count: number = 0) {
    // count > 1: flat array value; declared type drives upload (see helpers below line 9850).
    if (count > 1) { sceneSelenaUploadUniformArray(gl, loc, type, value, count); return; }
    const t: string = String(type || ""), n = (i: number) => sceneNumber(value && value[i], 0);
    if (t === "int" || t === "bool") return sceneWebGLSelenaUploadIntScalar(gl, loc, t, value);
    if (t === "uint") return sceneWebGLSelenaUploadUintScalar(gl, loc, value);
    if ((t === "vec3" || t === "vec4") && (typeof value === "string" || (Array.isArray(value) && typeof value[0] === "string"))) return sceneWebGLSelenaUploadHexColor(gl, loc, t, typeof value === "string" ? value : value[0]);
    if (t === "mat4") return gl.uniformMatrix4fv(loc, false, value);
    if (t === "mat3") return gl.uniformMatrix3fv(loc, false, value);
    if (t === "vec4") return gl.uniform4f(loc, n(0), n(1), n(2), n(3));
    if (t === "vec3") return gl.uniform3f(loc, n(0), n(1), n(2));
    if (t === "vec2") return gl.uniform2f(loc, n(0), n(1));
    gl.uniform1f(loc, sceneSelenaUploadScalar(value));
  }

  // Degraded resolver used only when a post processor is built without the
  // renderer's resolver injected. It applies author values and compiled
  // layout defaults, but it CANNOT supply live reserved uniforms such as
  // time, because the per-frame clock lives in the renderer closure.
  function selenaPostFallbackUniformValue(material: any, layout: any, field: any) {
    var name = field && field.name;
    var values = material && material.customUniforms;
    if (values && typeof values === "object" && Object.prototype.hasOwnProperty.call(values, name)) {
      return values[name];
    }
    var def = sceneSelenaUniformDefault(layout, name);
    if (def !== undefined) return def;
    var count = sceneSelenaFloatCount(field && field.type);
    if (count === 16) return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    if (count === 9) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    return 0;
  }

  function sceneSelenaTextureURL(material: any, texture: any, index: any) {
    var name = texture && texture.name;
    var values = material && material.customUniforms;
    if (values && typeof values === "object" && name && typeof values[name] === "string" && values[name].trim()) {
      return values[name].trim().startsWith("gosx:") ? "" : values[name].trim();
    }
    // A texture map entry under the name binds the param too.
    const own = (material && name && typeof material[name] === "string" && material[name].trim()) || material?.textureDescriptors?.data?.[name]?.uri;
    if (own) return own.trim();
    if (index === 0 && material && typeof material.texture === "string" && material.texture.trim()) {
      return material.texture.trim();
    }
    return "";
  }

  function sceneSelenaTextureDescriptors(layout: any) {
    return layout && Array.isArray(layout.textures) ? layout.textures : [];
  }

  function sceneSelenaUniformLocations(gl: any, program: any, layout: any) {
    var fields = layout && layout.uniformBlock && Array.isArray(layout.uniformBlock.fields)
      ? layout.uniformBlock.fields
      : [];
    var uniforms: any = {};
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      if (!field || typeof field.name !== "string") continue;
      uniforms[field.name] = gl.getUniformLocation(program, field.name);
    }
    return scenePBRTagUBOs(gl, program, uniforms);
  }

  // Augment a Selena mesh material's compiled vertex GLSL so it can drive a
  // GPU-skinned draw (rigged glTF fighters). Selena's default (no vertex())
  // mesh materials emit `gl_Position = mvp * vec4(position, 1.0)` with `mvp`
  // already model-free (view*proj) and `normalMatrix` hardcoded to identity —
  // the established convention is that `position`/`normal` arrive PRE-BAKED
  // to world space (see appendSceneMeshObjectToBundle's CPU bake loop for
  // static meshes in 10-runtime-scene-core.js). Skinned objects skip that
  // CPU bake (object.skin branch) and hand the raw bind-pose attributes
  // straight through instead, so a Selena material bound as-is on a skinned
  // draw would render the frozen bind pose with no model placement at all.
  //
  // This rewrites the attribute declarations for `position`/`normal` to
  // `a_position`/`a_normal` (raw, local-space) and injects a small preamble
  // at the top of main() that: (1) computes the per-vertex joint skin
  // matrix from a_joints/a_weights/u_jointMatrices exactly like
  // SCENE_PBR_SKINNED_VERTEX_SOURCE does, (2) applies u_modelMatrix, and
  // (3) rebinds `position`/`normal` as fresh locals holding the resulting
  // WORLD-SPACE values — satisfying the same "already world-space" contract
  // the rest of the compiled Selena body (and normalMatrix=identity) expect,
  // with zero changes to the generated body itself. Returns null when the
  // material doesn't declare a `position` attribute in the expected form
  // (the caller then leaves the skinned draw on the standard PBR fallback).
  function scenePBRSelenaSkinAugmentVertex(source: any) {
    if (typeof source !== "string" || !source) return null;
    var posMatch = /\b(attribute|in)\s+vec3\s+position\s*;/.exec(source);
    if (!posMatch) return null;
    var qualifier = posMatch[1];
    var out = source.replace(posMatch[0], qualifier + " vec3 a_position;");

    var hasNormal = false;
    var normMatch = /\b(attribute|in)\s+vec3\s+normal\s*;/.exec(out);
    if (normMatch) {
      hasNormal = true;
      out = out.replace(normMatch[0], normMatch[1] + " vec3 a_normal;");
    }

    var mainMarker = "void main() {";
    var mainIdx = out.indexOf(mainMarker);
    if (mainIdx < 0) return null;

    var extraDecls =
      "\n" + qualifier + " vec4 a_joints;" +
      "\n" + qualifier + " vec4 a_weights;" +
      "\nuniform mat4 u_modelMatrix;" +
      "\n" + (/#version\s+300\s+es/.test(source) ? SCENE_GLSL_JOINT_PALETTE : SCENE_GLSL_JOINT_PALETTE_LEGACY) +
      "\nuniform bool u_hasSkin;\n" + SCENE_GLSL_AFFINE_NORMAL + "\n";
    out = out.slice(0, mainIdx) + extraDecls + out.slice(mainIdx);

    mainIdx = out.indexOf(mainMarker);
    var bodyStart = mainIdx + mainMarker.length;
    var skinBlock =
      "\n  mat4 selenaSkinMatrix = u_hasSkin ? (" +
      "\n      a_weights.x * gosxJointMatrix(int(a_joints.x)) +" +
      "\n      a_weights.y * gosxJointMatrix(int(a_joints.y)) +" +
      "\n      a_weights.z * gosxJointMatrix(int(a_joints.z)) +" +
      "\n      a_weights.w * gosxJointMatrix(int(a_joints.w))" +
      "\n  ) : mat4(1.0);" +
      "\n  vec4 selenaSkinWorldPos4 = u_modelMatrix * (selenaSkinMatrix * vec4(a_position, 1.0));" +
      "\n  vec3 position = selenaSkinWorldPos4.xyz;";
    if (hasNormal) {
      skinBlock += "\n  vec3 normal = gosxAffineNormal(mat3(u_modelMatrix * selenaSkinMatrix), a_normal).xyz;";
    }
    out = out.slice(0, bodyStart) + skinBlock + out.slice(bodyStart);
    return { source: out, hasNormal: hasNormal };
  }

  // Fixed Selena vertex-layout built-ins that never participate in the
  // custom-stream record (their binding is owned by the builtin path).
  var SCENE_WEBGL_RESERVED_ATTRIBUTES = "position positions normal normals uv uvs uv1 tangent tangents index indices skin skinIndex joints weights".split(" ");

  // sceneSelenaDiscardProgram releases a compiled Selena program whose
  // attribute descriptor failed validation, so a failed compile path never
  // leaks GPU programs across repeated material rejections.
  function sceneSelenaDiscardProgram(gl: any, info: any) {
    if (!info) return;
    if (info.program) gl.deleteProgram(info.program);
    if (info.vertexShader) gl.deleteShader(info.vertexShader);
    if (info.fragmentShader) gl.deleteShader(info.fragmentShader);
  }

  function createSceneSelenaProgram(gl: any, material: any, skinned: any, selective = false) {
    var layout = sceneSelenaMaterialLayout(material);
    if (!layout || (layout.requires && layout.requires.glVertexTextureUnits > sceneCachedGLParameter(gl, gl.MAX_VERTEX_TEXTURE_IMAGE_UNITS))) return null; // device has too few vertex texture units
    var vertexSource = sceneWebGLNormalizeCustomShaderSource(material.customVertex);
    var fragmentSource = sceneWebGLNormalizeCustomShaderSource(selective ? material.specularFragmentGLSL : material.customFragment);
    var skinInfo: any = null;
    if (skinned) {
      skinInfo = scenePBRSelenaSkinAugmentVertex(vertexSource);
      if (!skinInfo) return null;
      vertexSource = skinInfo.source;
    } if (material.shadowVertex) vertexSource = material.shadowVertex(vertexSource);
    return scenePBRCreateShaderProgram(gl, vertexSource, fragmentSource, skinned ? "Selena shader (skinned)" : "Selena shader", function(program: any, vertexShader: any, fragmentShader: any) {
      var attrs: any = {};
      var layoutAttrs = Array.isArray(layout.attributes) ? layout.attributes : [];
      var result: any = {
        program: program,
        vertexShader: vertexShader,
        fragmentShader: fragmentShader,
        attributes: attrs,
        uniforms: sceneSelenaUniformLocations(gl, program, layout),
        layout: layout,
        skinned: Boolean(skinned),
        // Validated Selena custom descriptors as one compact ordered flat
        // array: [name, compiledLocation, componentWidth, ...].
        customAttributes: [],
      };
      var seenCustomLocations: any = {};
      for (var i = 0; i < layoutAttrs.length; i++) {
        var attr = layoutAttrs[i] || {};
        var attrName = attr.name;
        // Reserved built-in layout entries are part of the fixed Selena vertex
        // layout; their binding is owned by the builtin path, so they are
        // excluded from the custom-stream record.
        var isReserved = SCENE_WEBGL_RESERVED_ATTRIBUTES.indexOf(attrName) >= 0;
        if (typeof attrName !== "string") {
          sceneSelenaDiscardProgram(gl, result);
          return null;
        }
        var glName = attrName;
        if (skinned && attrName === "position") glName = "a_position";
        else if (skinned && attrName === "normal" && skinInfo.hasNormal) glName = "a_normal";
        var size = sceneWebGLSelenaAttributeComponents(attr.type);
        var loc = gl.getAttribLocation(program, glName);
        attrs[attrName] = { loc: loc, size: size };
        if (!isReserved && (size < 1 || loc < 0 || seenCustomLocations[loc])) {
          // Fail closed unless the descriptor has a known tuple width and the
          // vertex shader exposes it at a unique compiled location; anything else
          // discards the program so the object takes the journaled builtin-PBR
          // fallback.
          sceneSelenaDiscardProgram(gl, result);
          return null;
        }
        seenCustomLocations[loc] = true;
        if (!isReserved) result.customAttributes.push(attrName, loc, size);
      }
      if (skinned) {
        result.skinUniforms = Object.assign(scenePBRUniformLocations(gl, program, "modelMatrix jointTexture jointTexCount hasSkin"), {
          jointMatrices: gl.getUniformLocation(program, "u_jointMatrices[0]"),
        });
        result.skinAttributes = scenePBRProgramLocations(gl, program, "joints weights", true);
      }
      return result;
    });
  }
