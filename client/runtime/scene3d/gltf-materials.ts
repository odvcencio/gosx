  // Turns glTF materials and textures into Scene3D material records.
  // ---------------------------------------------------------------------------
  // PBR material extraction
  // ---------------------------------------------------------------------------

  function gltfLinearToSRGB(value: any) {
    value = Math.max(0, Math.min(1, value || 0));
    return value <= 0.0031308
      ? value * 12.92
      : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
  }

  function gltfBaseColorToHex(factor: any) {
    let hex = "#";
    for (let i = 0; i < 3; i++)
      hex += Math.round(gltfLinearToSRGB(factor[i]) * 255).toString(16).padStart(2, "0");
    return hex;
  }

  function gltfDefaultPBRMaterial() {
    return {
      kind: "standard",
      color: "#cccccc",
      // glTF's default material (used when a primitive carries no material
      // index) is metallicFactor 1.0, roughnessFactor 1.0 — see
      // gltfExtractMaterial below for the same spec defaults on an authored
      // material missing these factors.
      roughness: 1.0,
      metalness: 1.0,
      opacity: 1.0,
      emissive: 1.0,
      emissiveColor: [0, 0, 0],
      texture: "",
      normalMap: "",
      normalScale: 1.0,
      roughnessMap: "",
      metalnessMap: "",
      occlusionMap: "",
      occlusionStrength: 1.0,
      emissiveMap: "",
      alphaMode: "OPAQUE",
      doubleSided: false,
    };
  }

  // Descriptor slot, channels, role and optional source slot. UV selection
  // and sampling both use gltfMaterialTextureInfos, including extension maps.
  const GLTF_TEXTURE_SLOTS = [
    ["baseColor", "rgba", "base-color"], ["normal", "rgb", "normal"],
    ["roughness", "g", "roughness", "metallicRoughness"], ["metalness", "b", "metalness", "metallicRoughness"],
    ["occlusion", "r", "ambient-occlusion"], ["emissive", "rgb", "emissive"],
    ["diffuseTransmission", "a", "diffuse-transmission"], ["diffuseTransmissionColor", "rgb", "diffuse-transmission-color"],
    ["specularIntensity", "a", "specular-intensity", "specular"], ["specularColor", "rgb", "specular-color"],
    ["thickness", "g"], ["clearcoat", "r"], ["clearcoatRoughness", "g"],
    ["clearcoatNormal", "rgb", "normal"], ["sheenColor", "rgb", "albedo"],
    ["sheenRoughness", "a"], ["transmission", "r"], ["iridescence", "r"],
    ["iridescenceThickness", "g"], ["anisotropy", "rg"],
  ];

  function gltfImageIsPortableRaster(image: any) {
    const mime = String(image?.mimeType || "").toLowerCase();
    const uri = String(image?.uri || "").split(/[?#]/, 1)[0].toLowerCase();
    return mime === "image/png" || mime === "image/jpeg" ||
      /^data:image\/(?:png|jpeg);/i.test(String(image?.uri || "")) || /\.(?:png|jpe?g)$/.test(uri);
  }

  function gltfResolveTextureSource(gltf: any, textureInfo: any, binaryBuffer: any) {
    var texture = gltf.textures?.[textureInfo?.index];
    if (!texture) return { uri: "", basisSource: null, basisImage: null };
    const basisExtension = gltfExtension(texture, "KHR_texture_basisu");
    const image = texture.source == null ? null : gltf.images?.[texture.source];
    const basisImage = Number.isInteger(basisExtension?.source) ? gltf.images?.[basisExtension.source] : null;
    const basisSource: BasisSource | null = basisImage?.[gltfBasisKey] ?? image?.[gltfBasisKey] ?? null;
    let fallback = image;
    if (basisExtension && fallback && !gltfImageIsPortableRaster(fallback)) fallback = null;
    if ((!fallback || fallback === basisImage) && basisImage && gltfImageIsPortableRaster(basisImage)) fallback = basisImage;
    if (!fallback && !basisSource && basisExtension) {
      console.warn("[gosx] glTF texture uses KHR_texture_basisu without a prepared source, skipping map.");
    }
    if (!fallback) return { uri: "", basisSource, basisImage };
    if (fallback.uri) return { uri: fallback.uri, basisSource, basisImage };
    if (fallback.bufferView != null && (fallback !== basisImage || gltfImageIsPortableRaster(fallback))) {
      return { uri: gltfCreateBlobURLFromBufferView(gltf, fallback, binaryBuffer), basisSource, basisImage };
    }
    return { uri: "", basisSource, basisImage };
  }

  function gltfResolveTexture(gltf: any, textureInfo: any, binaryBuffer: any) {
    return gltfResolveTextureSource(gltf, textureInfo, binaryBuffer).uri;
  }

  // One embedded image can feed several material slots and channel roles.
  // Keep its Blob snapshot and URL shared within this extraction. A fresh scene
  // extraction resets the map, so re-parsing mutable input cannot retain old
  // image bytes. Weak document ownership does not retain parsed GLBs.
  var gltfEmbeddedImageURLs = new WeakMap();
  // Texture loads start after extraction, from copies of the extracted
  // materials: model hydration copies each one with Object.assign, which
  // carries symbol-keyed properties. So every material of an extraction holds
  // one shared keeper, and the registry revokes the URLs only when the last
  // copy is gone. The extraction result itself is dropped right after
  // hydration; registering on it revoked URLs before their images loaded
  // (net::ERR_FILE_NOT_FOUND on /demos/beacon, 3 December 2026). JSON and
  // Object.keys skip symbol keys, so material hashes do not see the keeper.
  var GLTF_BLOB_URL_KEEPER = Symbol("gosx.gltf.blobURLKeeper");
  var gltfBlobURLKeepers = new WeakMap();
  var gltfEmbeddedBlobRegistry = typeof FinalizationRegistry === "function"
    ? new FinalizationRegistry(function (urls: any) {
        if (typeof URL !== "undefined" && URL.revokeObjectURL) urls.forEach(function (u: any) { URL.revokeObjectURL(u); });
      })
    : null;

  function gltfCreateBlobURLFromBufferView(gltf: any, image: any, binaryBuffer: any) {
    var urls = gltfEmbeddedImageURLs.get(gltf);
    if (urls && urls.has(image)) return urls.get(image);
    var view = gltfResolveBufferView(gltf, binaryBuffer, image.bufferView, "image");
    var mimeType = image.mimeType || "application/octet-stream";
    var imageBytes = view.bytes.subarray(view.offset, view.offset + view.byteLength);
    var blob = new Blob([imageBytes], { type: mimeType });
    var uri = URL.createObjectURL(blob);
    if (urls) urls.set(image, uri);
    return uri;
  }

  type GLTFMaterial = ReturnType<typeof gltfDefaultPBRMaterial> & Record<string, unknown>;
  function gltfExtractMaterial(gltf: any, materialIndex: any, binaryBuffer: any): GLTFMaterial {
    if (materialIndex == null || !gltf.materials || materialIndex >= gltf.materials.length) {
      return gltfDefaultPBRMaterial();
    }
    var mat = gltf.materials[materialIndex];
    var pbr = mat.pbrMetallicRoughness || {};
    var baseColorFactor = pbr.baseColorFactor || [1, 1, 1, 1];

    const specular = gltfExtension(mat, "KHR_materials_specular");
    const volume = gltfExtension(mat, "KHR_materials_volume");
    var emissiveColor = gltfColor3Property(mat.emissiveFactor, [0, 0, 0]);
    var emissiveExtension = gltfExtension(mat, "KHR_materials_emissive_strength");
    const emissiveStrength = gltfExtensionFactor(emissiveExtension, "emissiveStrength", 1, 0, 1000);
    var normalScale = Number.isFinite(mat.normalTexture?.scale) ? mat.normalTexture.scale : 1.0;
    var occlusionStrength = Number.isFinite(mat.occlusionTexture?.strength)
      ? Math.max(0, Math.min(1, mat.occlusionTexture.strength)) : 1.0;
    var effectiveAlphaMode = mat.alphaMode || "OPAQUE";
    var effectiveOpacity = effectiveAlphaMode === "OPAQUE" ? 1 : baseColorFactor[3];
    var alphaCutoff = 0.5;
    if (effectiveAlphaMode === "MASK" && Number.isFinite(mat.alphaCutoff) && mat.alphaCutoff >= 0) alphaCutoff = mat.alphaCutoff;

    const textureInfos = gltfMaterialTextureInfos(mat);
    const textureDescriptors: any = {}, perMapTransforms: any = {}, urls: any = {};
    for (const [slot, channels, role = "data", source = slot] of GLTF_TEXTURE_SLOTS) {
      const info = textureInfos[source];
      if (!info) continue;
      const resolved = gltfResolveTextureSource(gltf, info, binaryBuffer);
      const uri = urls[slot] = resolved.uri;
      if (!uri && !resolved.basisSource) continue;
      const sampler = gltf.samplers?.[gltf.textures[info.index].sampler];
      const colorSpace = ["baseColor", "emissive", "specularColor", "sheenColor", "diffuseTransmissionColor"].includes(slot) ? "srgb" : "linear";
      const descriptor: any = textureDescriptors[slot] = { uri, role, colorSpace, channels, view: "2d" };
      if (resolved.basisSource) {
        // Symbol properties survive runtime object copies but remain absent
        // from JSON material hashes and serialized scene payloads.
        Object.defineProperty(descriptor, gltfBasisKey, { value: resolved.basisSource, enumerable: false });
        if (!uri) {
          // Keep fallback creation lazy: capable native consumers can use the
          // compressed source without allocating a PNG first. The resolver is
          // intentionally non-enumerable for the same hash/transport reason.
          Object.defineProperty(descriptor, "fallbackURI", {
            enumerable: false,
            value: async () => {
              const png = await resolved.basisSource!.fallbackPNG();
              const fallback = URL.createObjectURL(new Blob([png], { type: "image/png" }));
              const keeper = gltfBlobURLKeepers.get(gltf);
              if (keeper) {
                const embedded = gltfEmbeddedImageURLs.get(gltf);
                if (embedded) embedded.set(resolved.basisImage || resolved.basisSource, fallback);
              }
              return fallback;
            },
          });
        }
      }
      for (const axis of ["wrapS", "wrapT"]) {
        const value = sampler?.[axis];
        descriptor[axis] = value === 33071 || value === 33648 ? value : 10497;
      }
      const transform = gltfTextureTransformData(info);
      if (transform) {
        transform.matrix = gltfTextureTransformMatrix(info);
        perMapTransforms[slot] = descriptor.uvTransform = transform;
      }
    }
    const record: GLTFMaterial = {
      kind: "standard", color: gltfBaseColorToHex(baseColorFactor),
      roughness: pbr.roughnessFactor ?? 1, metalness: pbr.metallicFactor ?? 1,
      opacity: effectiveOpacity, emissive: emissiveStrength, emissiveColor,
      texture: urls.baseColor || "", normalMap: urls.normal || "", normalScale,
      roughnessMap: urls.roughness || "", metalnessMap: urls.metalness || "",
      occlusionMap: urls.occlusion || "", occlusionStrength, emissiveMap: urls.emissive || "",
      specularIntensityMap: urls.specularIntensity || "", specularColorMap: urls.specularColor || "",
      alphaMode: effectiveAlphaMode, doubleSided: mat.doubleSided || false,
    };
    for (const slot of ["clearcoat", "clearcoatRoughness", "clearcoatNormal", "sheenColor",
        "sheenRoughness", "transmission", "diffuseTransmission", "diffuseTransmissionColor", "iridescence", "iridescenceThickness", "anisotropy"]) {
      if (urls[slot]) record[slot + "Map"] = urls[slot];
    }
    if (effectiveAlphaMode === "MASK") record.alphaCutoff = alphaCutoff;
    if (Object.keys(textureDescriptors).length) record.textureDescriptors = textureDescriptors;

    var clearcoat = gltfExtension(mat, "KHR_materials_clearcoat");
    if (clearcoat) {
      record.clearcoat = gltfExtensionFactor(clearcoat, "clearcoatFactor", 0, 0, 1);
      record.clearcoatRoughness = gltfExtensionFactor(clearcoat, "clearcoatRoughnessFactor", 0, 0, 1);
      if (Number.isFinite(clearcoat.clearcoatNormalTexture?.scale)) record.clearcoatNormalScale = clearcoat.clearcoatNormalTexture.scale;
      else if (urls.clearcoatNormal) record.clearcoatNormalScale = 1.0;
    }
    var sheen = gltfExtension(mat, "KHR_materials_sheen");
    if (sheen) {
      var sheenColor = sheen.sheenColorFactor;
      record.sheen = Array.isArray(sheenColor) && sheenColor.length >= 3
        ? Math.max(0, Math.min(1, Math.max(Number(sheenColor[0]) || 0, Number(sheenColor[1]) || 0, Number(sheenColor[2]) || 0))) : 0;
      record.sheenColor = gltfColor3Property(sheenColor, [0, 0, 0]);
      record.sheenRoughness = gltfExtensionFactor(sheen, "sheenRoughnessFactor", 0, 0, 1);
    }
    const diffuse = gltfExtension(mat, "KHR_materials_diffuse_transmission");
    if (diffuse) {
      record.diffuseTransmission = gltfExtensionFactor(diffuse, "diffuseTransmissionFactor", 0, 0, 1);
      const tint = gltfExtensionColor3(diffuse, "diffuseTransmissionColorFactor");
      record.diffuseTransmissionColor = tint ? tint.map(c => Math.min(1, c)) : [1, 1, 1];
    }
    var transmission = gltfExtension(mat, "KHR_materials_transmission");
    if (transmission) record.transmission = gltfExtensionFactor(transmission, "transmissionFactor", 0, 0, 1);
    if (volume) Object.assign(record, {
      thickness: Math.max(0, Number.isFinite(volume.thicknessFactor) ? volume.thicknessFactor : 0),
      thicknessMap: urls.thickness,
      attenuationDistance: Math.max(0, Number.isFinite(volume.attenuationDistance) ? volume.attenuationDistance : 0),
      attenuationColor: Array.isArray(volume.attenuationColor) ? volume.attenuationColor.slice(0, 3) : [1, 1, 1],
    });
    var iridescence = gltfExtension(mat, "KHR_materials_iridescence");
    if (iridescence) {
      record.iridescence = gltfExtensionFactor(iridescence, "iridescenceFactor", 0, 0, 1);
      const { iridescenceIor: ior, iridescenceThicknessMinimum: min, iridescenceThicknessMaximum: max } = iridescence;
      record.iridescenceIOR = Number.isFinite(ior) && ior > 0 ? ior : 1.3;
      record.iridescenceThicknessMin = Number.isFinite(min) && min >= 0 ? min : 100;
      record.iridescenceThicknessMax = Number.isFinite(max) && max >= 0 ? max : 400;
    }
    var anisotropy = gltfExtension(mat, "KHR_materials_anisotropy");
    if (anisotropy) {
      var strength = gltfExtensionFactor(anisotropy, "anisotropyStrength", 0, 0, 1);
      var rotation = Number(anisotropy.anisotropyRotation) || 0;
      record.anisotropy = Math.max(-1, Math.min(1, strength * Math.cos(2 * rotation)));
      record.anisotropyStrength = strength;
      record.anisotropyRotation = rotation;
    }
    var dispersionExt: any = gltfExtension(mat, "KHR_materials_dispersion");
    if (dispersionExt) (record as any).dispersion = Number.isFinite(dispersionExt.dispersion) && dispersionExt.dispersion >= 0 ? dispersionExt.dispersion : 0;
    if (specular) {
      record.specularIntensity = gltfExtensionStrictFactor(specular, "specularFactor", 1, 0, 1);
      record.specularColor = gltfExtensionColor3(specular, "specularColorFactor") || [1, 1, 1];
    }
    var ior = gltfExtension(mat, "KHR_materials_ior");
    if (ior) {
      const value = ior.ior;
      record.ior = value === 0 || Number.isFinite(value) && value >= 1 ? value : 1.5;
    }
    if (gltfExtension(mat, "KHR_materials_unlit")) record.unlit = true;
    var uvMatrix = gltfTextureTransformMatrix(pbr.baseColorTexture);
    var normalTransform = !uvMatrix && gltfExtension(mat.normalTexture, "KHR_texture_transform");
    if (normalTransform && Array.isArray(normalTransform.scale)) {
      record.normalUVScale = [0, 1].map(function(axis) {
        var value = normalTransform.scale[axis];
        return Number.isFinite(value) ? value : 1;
      });
    }
    if (uvMatrix) record.uvTransform = uvMatrix;
    var uvInfo = gltfResolveUVSet(mat);
    record.uvSet = uvInfo.uvSet;
    record.texCoords = uvInfo.sets;
    if (Object.keys(perMapTransforms).length) record.textureTransforms = perMapTransforms;
    if (uvInfo.secondary >= 0) {
      record.uvSet1 = uvInfo.secondary;
      record.occlusionTexCoord = uvInfo.sets.occlusion === uvInfo.secondary ? 1 : 0;
      record.emissiveTexCoord = uvInfo.sets.emissive === uvInfo.secondary ? 1 : 0;
    }
    if (uvInfo.mixed && !mat.__gosxUVWarned) {
      Object.defineProperty(mat, "__gosxUVWarned", { value: true, enumerable: false });
      console.warn("[gosx] glTF material " + JSON.stringify(mat.name || String(materialIndex)) + " reads maps from different UV sets (" + JSON.stringify(uvInfo.sets) + "); primary TEXCOORD_" + uvInfo.uvSet + ".");
    }
    return record;
  }
