// One entry for the second UV stream, vertex colours and per-map texture
// transforms, because one program must serve a material that has several. It
// ships in the model hydration chunk: only a model carries any of the three,
// and asset-ext.ts in the glTF chunk holds the two vertex streams.
//
// A code names what a draw reads: "o" and "e" the maps on UV1, "c" the vertex
// colours, and after "|" the maps that are moved against the base colour map,
// each with its matrix.
(function () {
  var win: any = window;
  var ext: any = win.__gosx_scene3d_asset_ext || (win.__gosx_scene3d_asset_ext = {});

  var LAYER_MAPS = "clearcoatMap clearcoatRoughnessMap clearcoatNormalMap sheenColorMap sheenRoughnessMap iridescenceMap iridescenceThicknessMap anisotropyMap transmissionMap diffuseTransmissionMap diffuseTransmissionColorMap".split(" ");
  // The atlas layer of each PBR layer map, on WebGL2 and on WebGPU.
  var LAYERS: Record<string, number[]> = {
    clearcoat: [0, 0], clearcoatRoughness: [0, 0], clearcoatNormal: [1, 1], sheenColor: [2, 2], sheenRoughness: [3, 3],
    iridescence: [4, 4], iridescenceThickness: [4, 4], anisotropy: [5, 5], transmission: [6, 6],
    diffuseTransmission: [8, 10], diffuseTransmissionColor: [9, 11],
  };
  var warned = false;

  // Detail programs read neither vertex colours nor moved maps.
  function drawable(mat: any): boolean {
    return !!mat && !mat.customVertex && !mat.customFragment && !mat.customVertexWGSL && !mat.customFragmentWGSL && !mat.shaderBackend;
  }

  function detailed(mat: any, extra: boolean): boolean {
    if (!mat.detail) return false;
    if (extra && !warned) { warned = true; console.warn("[gosx] a material with detail textures draws neither vertex colours nor per-map texture transforms"); }
    return true;
  }

  function colorDrawn(obj: any, mat: any): boolean {
    var colored = !!ext.parts && drawable(mat) && !!ext.parts.colorStreamOf(obj);
    return colored && !detailed(mat, colored);
  }

  function transforms(mat: any): string {
    var descriptors = drawable(mat) && mat.textureDescriptors;
    var out = "";
    for (var slot in descriptors || null) {
      var m = descriptors[slot] && descriptors[slot].uvRelative;
      if (m && m.length === 6) out += slot + ":" + Array.prototype.map.call(m, function (n: any) { return Number(n).toFixed(6); }).join(",") + ";";
    }
    return out && !detailed(mat, true) ? out : "";
  }

  // Moves each map's read by its matrix. The vertex UVs stay where the base
  // colour map wants them.
  function moveMaps(src: string, code: string, wgsl: boolean): string {
    var moved: Record<number, boolean> = {};
    code.split(";").forEach(function (entry: string) {
      var parts = entry.split(":");
      var slot = parts[0], m = (parts[1] || "").split(",");
      if (m.length !== 6) return;
      var move = function (uv: string): string {
        var v = wgsl ? "vec3f(" : "vec3(";
        var at = v + uv + ", 1.0)";
        return (wgsl ? "vec2f(" : "vec2(") + "dot(" + v + m.slice(0, 3).join(", ") + "), " + at + "), dot(" + v + m.slice(3).join(", ") + "), " + at + "))";
      };
      var layer = LAYERS[slot] ? LAYERS[slot][wgsl ? 1 : 0] : -1;
      if (layer >= 0) {
        if (!moved[layer]) src = src.replace(new RegExp("gosxLobeMap\\(" + layer + ", ?uv\\)", "g"), "gosxLobeMap(" + layer + ", " + move("uv") + ")");
        moved[layer] = true;
        return;
      }
      var call = wgsl ? "(textureSample\\(" + slot + "Tex, ?" + slot + "Samp, ?)" : "(texture\\(u_" + slot + "Map, ?)";
      src = src.replace(new RegExp(call + "(materialUV|in\\.uv\\b|uv\\b)", "g"), function (_all: string, head: string, uv: string) { return head + move(uv); });
    });
    return src;
  }

  var streams: any = {
    wanted: function (obj: any, mat: any): boolean {
      return !!ext.parts && (ext.uv1.wanted(obj, mat) || colorDrawn(obj, mat) || !!transforms(mat));
    },

    use: function (gl: any, obj: any, mat: any, skinned: boolean, creators: any): any {
      if (!ext.parts) return null;
      var color = colorDrawn(obj, mat), moved = transforms(mat);
      if (!color && !moved) return ext.uv1.use(gl, obj, mat, skinned, creators);
      var second = ext.uv1.wanted(obj, mat);
      var layers = LAYER_MAPS.some(function (key: string) { return Boolean(mat[key]); });
      // Kept with the UV1 programs, so that uv1.bind sets their flags.
      var programs = ext.parts.programs(gl);
      var key = [skinned, color, second, layers, moved].join(" ");
      if (!(key in programs)) {
        programs[key] = (skinned ? creators.skinned : creators.base)(gl, false, {
          vertex: function (src: string) {
            var out = second ? ext.uv1.vertex(src) : src;
            return color ? ext.color0.vertex(out) : out;
          },
          fragment: function (src: string) {
            // The line sceneWebGLPBRLobeFragment switches, which lives in the renderer's chunk.
            var out = layers ? src.replace("#define GOSX_PBR_LOBE_MAPS 0", "#define GOSX_PBR_LOBE_MAPS 1\nuniform highp sampler2DArray u_pbrLobeMaps;") : src;
            if (second) out = ext.uv1.fragment(out);
            if (color) out = ext.color0.fragment(out);
            return moveMaps(out, moved, false);
          },
        });
      }
      return creators.usable(programs[key]);
    },

    bind: function (gl: any, program: any, obj: any, mat: any) { if (ext.uv1) ext.uv1.bind(gl, program, obj, mat); },
    // Runs after the vertex array is bound, because that holds no colour slot.
    bindColor: function (gl: any, program: any, obj: any) { if (ext.color0) ext.color0.bind(gl, program, obj); },

    gpuWanted: function (obj: any, mat: any): string {
      if (!ext.parts) return "";
      var code = (obj && (obj.skin || obj.computedMorph) ? "" : ext.uv1.gpuWanted(obj, mat)) + (colorDrawn(obj, mat) ? "c" : "");
      var moved = transforms(mat);
      return moved ? code + "|" + moved : code;
    },

    gpuModules: function (device: any, vertexSource: string, fragmentSource: string, code: string, owner?: any): any {
      var flags = code.split("|")[0], moved = code.slice(flags.length + 1);
      var color = flags.indexOf("c") >= 0, second = flags.replace("c", "") !== "";
      if (!color && !moved) return ext.uv1.gpuModules(device, vertexSource, fragmentSource, code, owner);
      var g = ext.parts.colorGPUState(device, owner);
      var entry = g.modules[code];
      if (!entry || entry.vertexSource !== vertexSource || entry.fragmentSource !== fragmentSource) {
        var vs = second ? ext.parts.wgslVertex(vertexSource) : vertexSource;
        var fs = second ? ext.parts.wgslFragment(fragmentSource, flags) : fragmentSource;
        var vertex = device.createShaderModule({ label: "pbr-vert-" + flags, code: color ? ext.color0.wgslVertex(vs) : vs });
        vertex.gosxVertexLayout = ext.vertexLayout(second, color);
        g.modules[code] = entry = { vertexSource, fragmentSource, vertex, fragment: device.createShaderModule({ label: "pbr-frag-" + flags, code: moveMaps(color ? ext.color0.wgslFragment(fs) : fs, moved, true) }) };
      }
      return entry;
    },

    // Binds the extra slots from slot on, each from its own first vertex.
    gpuBind: function (device: any, pass: any, obj: any, slot: number, owner: any, code: string): boolean {
      var flags = code.split("|")[0], second = flags.replace("c", "") !== "";
      if (second && !ext.uv1.gpuBind(device, pass, obj, slot, owner)) return false;
      return flags.indexOf("c") < 0 || ext.color0.gpuBind(device, pass, obj, second ? slot + 1 : slot, owner);
    },

    gpuDraw: function (device: any, pass: any, obj: any, offset: number, count: number, bindRange: any, buffers: any, owner: any, code: string): boolean {
      if (!buffers || !bindRange(pass, 0, buffers.positions, offset, count) || !bindRange(pass, 1, buffers.normals, offset, count) ||
          !bindRange(pass, 2, buffers.uvs, offset, count) || !bindRange(pass, 3, buffers.tangents, offset, count) ||
          !streams.gpuBind(device, pass, obj, 4, owner, code)) return false;
      pass.draw(count);
      return true;
    },
  };

  // A renderer that loaded first holds a stand-in.
  ext.streams = streams;
})();
