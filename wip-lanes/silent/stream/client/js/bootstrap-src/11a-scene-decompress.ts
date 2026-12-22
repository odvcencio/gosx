  // Scene decompression — TurboQuant scalar dequantizer for compressed vertex data.
  // Decompresses compressedPositions/compressedSizes/compressedTransforms arrays
  // that were scalar-quantized on the Go side (min/max per chunk, b-bit indices).

  // Decoded-size budget for one decompress call: a chunk whose declared
  // count would push the result past this is skipped before allocating
  // the index array, so a small payload cannot claim unbounded work.
  var SCENE_DECOMPRESS_MAX_VALUES = 16777216;

  function sceneDecompressArray(chunks) {
    if (!Array.isArray(chunks) || chunks.length === 0) return null;
    var result = [];
    for (var ci = 0; ci < chunks.length; ci++) {
      var chunk = chunks[ci];
      if (!chunk || typeof chunk !== "object") continue;
      var packed = chunk.packed;
      var minVal = chunk.norm;      // "norm" field stores the min value
      var maxVal = chunk.maxVal;
      var count = chunk.count;
      var bitWidth = chunk.bitWidth;

      if (!packed || typeof count !== "number" || Math.floor(count) !== count || count < 2) continue;
      if (typeof bitWidth !== "number" || Math.floor(bitWidth) !== bitWidth || bitWidth < 1 || bitWidth > 30) {
        if (typeof console !== "undefined" && console.warn) {
          console.warn("[gosx] scene decompression: unsupported bitWidth " + bitWidth + "; chunk skipped");
        }
        continue;
      }
      if (result.length + count > SCENE_DECOMPRESS_MAX_VALUES) {
        if (typeof console !== "undefined" && console.warn) {
          console.warn("[gosx] scene decompression: decoded-size budget exceeded; chunk skipped");
        }
        continue;
      }

      // Decode base64 packed bytes if needed
      var bytes;
      if (typeof packed === "string") {
        bytes = sceneBase64Decode(packed);
      } else if (packed instanceof Uint8Array) {
        bytes = packed;
      } else if (Array.isArray(packed)) {
        bytes = new Uint8Array(packed);
      } else {
        continue;
      }

      // Required packed length, checked before unpacking: short payloads
      // must not silently decode missing bytes as zero (mirrors the Go
      // decoder's overflow-safe packed-length check).
      var requiredBytes = Math.ceil(count * bitWidth / 8);
      if (bytes.length < requiredBytes) {
        if (typeof console !== "undefined" && console.warn) {
          console.warn("[gosx] scene decompression: packed payload has " + bytes.length + " bytes, needs " + requiredBytes + "; chunk skipped");
        }
        continue;
      }

      var levels = (1 << bitWidth) - 1;
      var step = levels > 0 ? (maxVal - minVal) / levels : 0;

      // Unpack b-bit indices and dequantize
      var indices = sceneUnpackIndices(bytes, count, bitWidth);
      for (var i = 0; i < count; i++) {
        result.push(minVal + indices[i] * step);
      }
    }
    return result.length > 0 ? result : null;
  }

  function sceneUnpackIndices(src, count, bitWidth) {
    var indices = new Int32Array(count);
    switch (bitWidth) {
      case 1:
        for (var i = 0; i < count; i++) {
          indices[i] = (src[i >> 3] >> (i & 7)) & 1;
        }
        break;
      case 2:
        for (var i = 0; i < count; i++) {
          indices[i] = (src[i >> 2] >> ((i & 3) * 2)) & 3;
        }
        break;
      case 4:
        for (var i = 0; i < count; i++) {
          indices[i] = (src[i >> 1] >> ((i & 1) * 4)) & 15;
        }
        break;
      case 8:
        for (var i = 0; i < count; i++) {
          indices[i] = src[i];
        }
        break;
      default:
        var bitPos = 0;
        var mask = (1 << bitWidth) - 1;
        for (var i = 0; i < count; i++) {
          var val = 0;
          for (var b = 0; b < bitWidth; b++) {
            if (src[bitPos >> 3] & (1 << (bitPos & 7))) {
              val |= 1 << b;
            }
            bitPos++;
          }
          indices[i] = val & mask;
        }
    }
    return indices;
  }

  // Decompress a points entry in place — replaces compressedPositions and
  // compressedSizes with decompressed positions and sizes arrays, so the
  // render pipeline sees plain float arrays.
  function sceneReinterleave(data, stride) {
    var n = data.length / stride;
    var out = new Array(data.length);
    for (var c = 0; c < stride; c++) {
      for (var i = 0; i < n; i++) {
        out[i * stride + c] = data[c * n + i];
      }
    }
    return out;
  }

  // Reinterleave when a per-lane stride is set (compressed transforms /
  // strided positions), else pass through. Returns the (possibly new) array.
  function sceneReinterleaveMaybe(arr, stride) {
    return arr && stride > 1 ? sceneReinterleave(arr, stride) : arr;
  }

  function sceneDecompressPointsEntry(entry) {
    if (entry.compressedPositions && !entry.positions) {
      entry.positions = sceneDecompressArray(entry.compressedPositions);
      if (entry.positions && entry.positionStride > 1) {
        entry.positions = sceneReinterleave(entry.positions, entry.positionStride);
      }
      if (entry.positions) {
        delete entry.compressedPositions;
      }
    }
    if (entry.compressedSizes && !entry.sizes) {
      entry.sizes = sceneDecompressArray(entry.compressedSizes);
      if (entry.sizes) {
        delete entry.compressedSizes;
      }
    }
  }

  // Decompress an instanced mesh entry in place. Transforms compressed
  // deinterleaved by mat4 lane (transformStride) are reinterleaved to the
  // [m0..m15, ...] stream the renderer expects.
  function sceneDecompressInstancedMeshEntry(entry) {
    if (entry.compressedTransforms && !entry.transforms) {
      entry.transforms = sceneReinterleaveMaybe(
        sceneDecompressArray(entry.compressedTransforms), entry.transformStride);
      if (entry.transforms) {
        delete entry.compressedTransforms;
      }
    }
  }

  // Decompress an animation channel entry in place — replaces compressedTimes/
  // compressedValues with decompressed times/values arrays so the animation
  // mixer sees plain float arrays.
  function sceneDecompressAnimationChannel(channel) {
    if (channel.compressedTimes && !channel.times) {
      channel.times = sceneDecompressArray(channel.compressedTimes);
      if (channel.times) {
        delete channel.compressedTimes;
      }
    }
    if (channel.compressedValues && !channel.values) {
      channel.values = sceneDecompressArray(channel.compressedValues);
      if (channel.values) {
        delete channel.compressedValues;
      }
    }
  }

  // Decompress all compressed data in scene props. Called once at scene init
  // before the render loop starts. Mutates entries in place for zero-copy.
  //
  // Progressive mode: decompress preview first (fast, low quality), store full
  // resolution as pending. A follow-up call to sceneUpgradeProgressive() swaps
  // in the full-quality data.
  //
  // LOD mode: keep both preview and full decompressed. The render loop selects
  // which to use based on camera distance.
  function sceneDecompressProps(props) {
    var scene = sceneProps(props);
    var comp = props && props.compression;
    var progressive = comp && comp.progressive;
    var lod = comp && comp.lod;
    var lodThreshold = comp && comp.lodThreshold || 20;

    var points = scene && Array.isArray(scene.points) ? scene.points :
                 (props && Array.isArray(props.points) ? props.points : []);
    for (var i = 0; i < points.length; i++) {
      var entry = points[i];
      // Procedural layers expand first: a generator descriptor produces the
      // same plain arrays an explicit layer would have arrived with, so every
      // path below (progressive, LOD, plain) sees one shape. Entries without a
      // descriptor are untouched.
      if (typeof sceneGeneratePointsEntry === "function") {
        sceneGeneratePointsEntry(entry);
      }
      if (progressive || lod) {
        // Decompress preview immediately for fast first paint
        if (entry.previewPositions && !entry.positions) {
          entry.positions = sceneDecompressArray(entry.previewPositions);
          if (entry.positions && entry.positionStride > 1) {
            entry.positions = sceneReinterleave(entry.positions, entry.positionStride);
          }
          // Store full-res data for upgrade
          entry._pendingPositions = entry.compressedPositions;
          entry._positionStride = entry.positionStride || 0;
          entry._previewActive = true;
          delete entry.previewPositions;
        } else if (!entry.positions && entry.compressedPositions) {
          // No preview (the Go encoder omits an equal-quality preview):
          // decode the full data now instead of skipping the field.
          entry.positions = sceneDecompressArray(entry.compressedPositions);
          if (entry.positions && entry.positionStride > 1) {
            entry.positions = sceneReinterleave(entry.positions, entry.positionStride);
          }
          if (entry.positions) {
            delete entry.compressedPositions;
            if (lod) {
              entry._fullPositions = entry.positions;
              entry._previewPositions = entry.positions;
              entry._lodThreshold = lodThreshold;
            }
          }
        }
        // Without progressive nothing upgrades a preview later, and only
        // positions and transforms switch with distance: the rest decodes in full.
        if (progressive && entry.previewSizes && !entry.sizes) {
          entry.sizes = sceneDecompressArray(entry.previewSizes);
          entry._pendingSizes = entry.compressedSizes;
          delete entry.previewSizes;
        } else if (!entry.sizes && entry.compressedSizes) {
          entry.sizes = sceneDecompressArray(entry.compressedSizes);
          if (entry.sizes) {
            delete entry.compressedSizes;
          }
        }
        if (lod) {
          // Also decompress full-res for LOD switching
          if (entry._pendingPositions) {
            entry._fullPositions = sceneDecompressArray(entry._pendingPositions);
            if (entry._fullPositions && entry._positionStride > 1) {
              entry._fullPositions = sceneReinterleave(entry._fullPositions, entry._positionStride);
            }
            entry._previewPositions = entry.positions;
            entry._lodThreshold = lodThreshold;
          }
        }
      } else {
        sceneDecompressPointsEntry(entry);
      }
    }

    var meshes = scene && Array.isArray(scene.instancedMeshes) ? scene.instancedMeshes :
                 (props && Array.isArray(props.instancedMeshes) ? props.instancedMeshes : []);
    for (var i = 0; i < meshes.length; i++) {
      var entry = meshes[i];
      if (progressive || lod) {
        if (entry.previewTransforms && !entry.transforms) {
          entry.transforms = sceneReinterleaveMaybe(
            sceneDecompressArray(entry.previewTransforms), entry.transformStride);
          entry._pendingTransforms = entry.compressedTransforms;
          entry._previewActive = true;
          delete entry.previewTransforms;
        } else if (!entry.transforms && entry.compressedTransforms) {
          entry.transforms = sceneReinterleaveMaybe(
            sceneDecompressArray(entry.compressedTransforms), entry.transformStride);
          if (entry.transforms) {
            delete entry.compressedTransforms;
            if (lod) {
              entry._fullTransforms = entry.transforms;
              entry._previewTransforms = entry.transforms;
              entry._lodThreshold = lodThreshold;
            }
          }
        }
        if (lod && entry._pendingTransforms) {
          entry._fullTransforms = sceneReinterleaveMaybe(
            sceneDecompressArray(entry._pendingTransforms), entry.transformStride);
          entry._previewTransforms = entry.transforms;
          entry._lodThreshold = lodThreshold;
        }
      } else {
        sceneDecompressInstancedMeshEntry(entry);
      }
    }

    var animations = scene && Array.isArray(scene.animations) ? scene.animations :
                     (props && Array.isArray(props.animations) ? props.animations : []);
    for (var i = 0; i < animations.length; i++) {
      var clip = animations[i];
      var channels = clip && Array.isArray(clip.channels) ? clip.channels : [];
      for (var j = 0; j < channels.length; j++) {
        var channel = channels[j];
        if (progressive) {
          if (channel.previewTimes && !channel.times) {
            channel.times = sceneDecompressArray(channel.previewTimes);
            channel._pendingTimes = channel.compressedTimes;
            channel._previewActive = true;
            delete channel.previewTimes;
          } else if (!channel.times && channel.compressedTimes) {
            channel.times = sceneDecompressArray(channel.compressedTimes);
            if (channel.times) {
              delete channel.compressedTimes;
            }
          }
          if (channel.previewValues && !channel.values) {
            channel.values = sceneDecompressArray(channel.previewValues);
            channel._pendingValues = channel.compressedValues;
            delete channel.previewValues;
          } else if (!channel.values && channel.compressedValues) {
            channel.values = sceneDecompressArray(channel.compressedValues);
            if (channel.values) {
              delete channel.compressedValues;
            }
          }
        } else {
          sceneDecompressAnimationChannel(channel);
        }
      }
    }
  }

  // Upgrade progressive entries from preview to full resolution.
  // Called after the first frame renders (requestIdleCallback or setTimeout).
  function sceneUpgradeProgressive(props, liveState) {
    var scene = sceneProps(props);
    var points = scene && Array.isArray(scene.points) ? scene.points :
                 (props && Array.isArray(props.points) ? props.points : []);
    for (var i = 0; i < points.length; i++) {
      var entry = points[i];
      var livePoint = liveState && Array.isArray(liveState.points) ? liveState.points[i] : null;
      if (entry._pendingPositions) {
        entry.positions = sceneDecompressArray(entry._pendingPositions);
        if (entry.positions && entry._positionStride > 1) {
          entry.positions = sceneReinterleave(entry.positions, entry._positionStride);
        }
        delete entry._pendingPositions;
        delete entry._positionStride;
        delete entry._previewActive;
        // Clear cached typed arrays so the renderer rebuilds buffers
        delete entry._cachedPos;
        if (livePoint && entry.positions) {
          // The renderer reads the normalized live record, not raw props:
          // install the upgraded array there too and drop its caches.
          livePoint.positions = entry.positions;
          if (livePoint._fullPositions) {
            livePoint._fullPositions = entry.positions;
          }
          delete livePoint._cachedPos;
        }
      }
      if (entry._pendingSizes) {
        entry.sizes = sceneDecompressArray(entry._pendingSizes);
        delete entry._pendingSizes;
        delete entry._cachedSizes;
        if (livePoint && entry.sizes) {
          livePoint.sizes = entry.sizes;
          delete livePoint._cachedSizes;
        }
      }
    }
    var meshes = scene && Array.isArray(scene.instancedMeshes) ? scene.instancedMeshes :
                 (props && Array.isArray(props.instancedMeshes) ? props.instancedMeshes : []);
    for (var i = 0; i < meshes.length; i++) {
      var entry = meshes[i];
      var liveMesh = liveState && Array.isArray(liveState.instancedMeshes) ? liveState.instancedMeshes[i] : null;
      if (entry._pendingTransforms) {
        // Reinterleave deinterleaved lanes exactly like the preview and
        // ordinary decode paths, or the upgraded matrices scramble lanes
        // across instances.
        entry.transforms = sceneReinterleaveMaybe(
          sceneDecompressArray(entry._pendingTransforms), entry.transformStride);
        delete entry._pendingTransforms;
        delete entry._previewActive;
        if (liveMesh && entry.transforms) {
          liveMesh.transforms = entry.transforms;
          if (liveMesh._fullTransforms) {
            liveMesh._fullTransforms = entry.transforms;
          }
          delete liveMesh._cachedTransforms;
        }
      }
    }
    var animations = scene && Array.isArray(scene.animations) ? scene.animations :
                     (props && Array.isArray(props.animations) ? props.animations : []);
    for (var i = 0; i < animations.length; i++) {
      var clip = animations[i];
      var liveClip = liveState && Array.isArray(liveState.animations) ? liveState.animations[i] : null;
      var channels = clip && Array.isArray(clip.channels) ? clip.channels : [];
      for (var j = 0; j < channels.length; j++) {
        var channel = channels[j];
        var liveChannel = liveClip && Array.isArray(liveClip.channels) ? liveClip.channels[j] : null;
        if (channel._pendingTimes) {
          channel.times = sceneDecompressArray(channel._pendingTimes);
          delete channel._pendingTimes;
          delete channel._previewActive;
          if (liveChannel && channel.times) {
            liveChannel.times = channel.times instanceof Float32Array ? channel.times : new Float32Array(channel.times);
          }
        }
        if (channel._pendingValues) {
          channel.values = sceneDecompressArray(channel._pendingValues);
          delete channel._pendingValues;
          if (liveChannel && channel.values) {
            liveChannel.values = channel.values instanceof Float32Array ? channel.values : new Float32Array(channel.values);
          }
        }
      }
    }
  }

  // LOD: swap positions, or instance transforms, by the camera's distance to
  // the layer or batch as it stands in the world. parent is the world matrix of
  // its group.
  function sceneApplyLOD(entry, cameraX, cameraY, cameraZ, parent) {
    var full = entry._fullTransforms, preview = entry._previewTransforms;
    var points = entry._fullPositions && entry._previewPositions;
    if (!points && !(full && preview)) return;
    var x = entry.x || 0, y = entry.y || 0, z = entry.z || 0;
    if (!points) {
      // A batch has no position of its own: the middle of its instances.
      if (!entry._lodCenter || entry._lodCenter.source !== full) {
        var sum = [0, 0, 0], count = Math.floor(full.length / 16);
        for (var i = 0; i < count * 16; i++) if (i % 16 >= 12 && i % 16 < 15) sum[i % 16 - 12] += full[i];
        entry._lodCenter = { source: full, at: sum.map(function(v) { return count ? v / count : 0; }) };
      }
      x = entry._lodCenter.at[0];
      y = entry._lodCenter.at[1];
      z = entry._lodCenter.at[2];
    }
    var matrices = [entry.parentMatrix, parent];
    for (var m, k = 0; k < matrices.length; k++) {
      if (!(m = matrices[k])) continue;
      var px = x, py = y, pz = z;
      x = m[0] * px + m[4] * py + m[8] * pz + m[12];
      y = m[1] * px + m[5] * py + m[9] * pz + m[13];
      z = m[2] * px + m[6] * py + m[10] * pz + m[14];
    }
    var wantFull = Math.hypot(x - cameraX, y - cameraY, z - cameraZ) < (entry._lodThreshold || 20);
    if (points) {
      var hasFull = entry.positions === entry._fullPositions;
      if (wantFull !== hasFull) {
        entry.positions = wantFull ? entry._fullPositions : entry._previewPositions;
        delete entry._cachedPos; // force buffer rebuild
      }
    } else if (entry._lodFull !== wantFull) {
      entry._lodFull = wantFull;
      entry.transforms = wantFull ? full : preview;
      delete entry._cachedTransforms;
    }
  }
