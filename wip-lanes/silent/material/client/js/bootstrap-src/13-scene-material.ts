  // Scene material — normalization, profiling, and shader data for material kinds.

  var sceneMaterialProfileRegistry = Object.create(null);
  var sceneMaterialProfileRegistryVersion = 0;

  const SCENE_MATERIAL_KIND_KEY_PATTERN = /^[a-z][a-z0-9_-]*$/;

  function sceneMaterialProfileKindKey(value) {
    const key = typeof value === "string" ? value.trim().toLowerCase() : "";
    return key && SCENE_MATERIAL_KIND_KEY_PATTERN.test(key) ? key : "";
  }

  function sceneMaterialProfileBlendMode(value) {
    const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (mode) {
      case "opaque":
      case "solid":
        return "opaque";
      case "alpha":
      case "transparent":
      case "translucent":
        return "alpha";
      case "add":
      case "additive":
      case "glow":
      case "emissive":
        return "additive";
      default:
        return "";
    }
  }

  function sceneMaterialProfileRenderPass(value) {
    const pass = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (pass) {
      case "opaque":
      case "alpha":
      case "additive":
        return pass;
      case "add":
        return "additive";
      case "transparent":
      case "translucent":
        return "alpha";
      default:
        return "";
    }
  }

  function sceneNormalizeMaterialShaderData(values, fallback) {
    if (values && typeof values.length === "number" && values.length >= 3) {
      return [
        sceneNumber(values[0], fallback ? fallback[0] : 0),
        sceneNumber(values[1], fallback ? fallback[1] : 0),
        sceneNumber(values[2], fallback ? fallback[2] : 1),
      ];
    }
    return fallback ? fallback.slice(0, 3) : null;
  }

  function sceneRegisteredMaterialProfile(kind) {
    const key = sceneMaterialProfileKindKey(kind);
    return key && sceneMaterialProfileRegistry[key] || null;
  }

  function sceneMaterialProfileSnapshot(profile) {
    if (!profile) {
      return null;
    }
    return {
      kind: profile.kind,
      version: profile.version,
      opacity: profile.opacity,
      emissive: profile.emissive,
      blendMode: profile.blendMode,
      renderPass: profile.renderPass,
      shaderData: profile.shaderData ? profile.shaderData.slice(0, 3) : undefined,
      key: profile.key,
      dynamicShaderData: typeof profile.shaderDataFactory === "function",
    };
  }

  function registerSceneMaterialProfile(kind, profile) {
    const key = sceneMaterialProfileKindKey(kind);
    if (!key) {
      return null;
    }
    const src = profile && typeof profile === "object" ? profile : {};
    const record = {
      kind: key,
      version: sceneMaterialProfileRegistryVersion + 1,
      opacity: Object.prototype.hasOwnProperty.call(src, "opacity") ? clamp01(sceneNumber(src.opacity, 1)) : undefined,
      emissive: Object.prototype.hasOwnProperty.call(src, "emissive") ? clamp01(sceneNumber(src.emissive, 0)) : undefined,
      blendMode: sceneMaterialProfileBlendMode(src.blendMode),
      renderPass: sceneMaterialProfileRenderPass(src.renderPass),
      shaderData: typeof src.shaderData === "function" ? null : sceneNormalizeMaterialShaderData(src.shaderData, null),
      shaderDataFactory: typeof src.shaderData === "function" ? src.shaderData : null,
      key: typeof src.key === "string" ? src.key : "",
    };
    sceneMaterialProfileRegistryVersion = record.version;
    sceneMaterialProfileRegistry[key] = record;
    return sceneMaterialProfileSnapshot(record);
  }

  function unregisterSceneMaterialProfile(kind) {
    const key = sceneMaterialProfileKindKey(kind);
    if (!key || !sceneMaterialProfileRegistry[key]) {
      return false;
    }
    delete sceneMaterialProfileRegistry[key];
    sceneMaterialProfileRegistryVersion += 1;
    return true;
  }

  function listSceneMaterialProfiles() {
    return Object.keys(sceneMaterialProfileRegistry).sort().map(function(kind) {
      return sceneMaterialProfileSnapshot(sceneMaterialProfileRegistry[kind]);
    });
  }

  function normalizeSceneMaterialKind(value) {
    const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (kind) {
      case "flat":
      case "ghost":
      case "glass":
      case "glow":
      case "matte":
      case "standard":
      case "custom":
      case "line-basic":
      case "line-dashed":
        return kind;
      default:
        if (sceneRegisteredMaterialProfile(kind)) {
          return kind;
        }
        return "flat";
    }
  }

  function sceneDefaultMaterialOpacity(kind) {
    const profile = sceneRegisteredMaterialProfile(kind);
    if (profile && profile.opacity !== undefined) {
      return profile.opacity;
    }
    switch (normalizeSceneMaterialKind(kind)) {
      case "ghost":
        return 0.42;
      case "glass":
        return 0.28;
      case "glow":
        return 0.92;
      default:
        return 1;
    }
  }

  function sceneDefaultMaterialEmissive(kind) {
    const profile = sceneRegisteredMaterialProfile(kind);
    if (profile && profile.emissive !== undefined) {
      return profile.emissive;
    }
    switch (normalizeSceneMaterialKind(kind)) {
      case "ghost":
        return 0.12;
      case "glass":
        return 0.08;
      case "glow":
        return 0.42;
      default:
        return 0;
    }
  }

  function sceneDefaultMaterialBlendMode(kind) {
    const profile = sceneRegisteredMaterialProfile(kind);
    if (profile && profile.blendMode) {
      return profile.blendMode;
    }
    switch (normalizeSceneMaterialKind(kind)) {
      case "ghost":
      case "glass":
        return "alpha";
      case "glow":
        return "additive";
      default:
        return "opaque";
    }
  }

  function normalizeSceneMaterialBlendMode(value, kind, opacity, maskOpaque) {
    const mode = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (mode) {
      case "opaque":
      case "solid":
        return "opaque";
      case "alpha":
      case "transparent":
      case "translucent":
        return "alpha";
      case "add":
      case "additive":
      case "glow":
      case "emissive":
        return "additive";
      default: {
        const fallback = sceneDefaultMaterialBlendMode(kind);
        if (fallback !== "opaque") {
          return fallback;
        }
        if (maskOpaque) {
          return "opaque";
        }
        return opacity < 0.999 ? "alpha" : "opaque";
      }
    }
  }

  function normalizeSceneMaterialRenderPass(value, blendMode, opacity, kind, maskOpaque) {
    const pass = typeof value === "string" ? value.trim().toLowerCase() : "";
    switch (pass) {
      case "opaque":
      case "alpha":
      case "additive":
        return pass;
      case "add":
        return "additive";
      case "transparent":
      case "translucent":
        return "alpha";
      default:
        if (blendMode === "additive") {
          return "additive";
        }
        const profile = sceneRegisteredMaterialProfile(kind);
        if (profile && profile.renderPass) {
          return profile.renderPass;
        }
        // An explicit alpha blend selects the alpha pass unless an
        // explicit pass or a registered profile supersedes it, even when
        // mask-opaque routing would otherwise default to opaque.
        if (blendMode === "alpha") {
          return "alpha";
        }
        if (maskOpaque) {
          return "opaque";
        }
        return blendMode === "alpha" || opacity < 0.999 ? "alpha" : "opaque";
    }
  }

  // Scene/glTF-authored index of refraction (the KHR_materials_ior numeric
  // contract): finite ior >= 1 is valid with no upper truncation; an
  // explicit numeric 0 is the glTF compatibility mode that pins the
  // dielectric Fresnel to 1 (it is neither a default nor a clamp); missing,
  // null, invalid, non-finite, negative and 0<ior<1 all default safely.
  // CSS var strings ride the existing explicit-var machinery and come back
  // trimmed; null, false and empty strings are never coerced to zero.
  function sceneNormalizeMaterialIor(value, fallback) {
    if (sceneCSSVarReference(value)) {
      return String(value).trim();
    }
    var numeric = value;
    if (typeof numeric === "string") {
      numeric = numeric.trim() !== "" ? Number(numeric) : NaN;
    } else if (typeof numeric !== "number") {
      numeric = NaN;
    }
    if (numeric === 0) {
      return 0;
    }
    if (Number.isFinite(numeric) && numeric >= 1) {
      return numeric;
    }
    if (sceneCSSVarReference(fallback)) {
      return String(fallback).trim();
    }
    // The inherited fallback must satisfy the same numeric contract as the
    // direct value: sceneNumber(fallback, 1.5) coerces null, false and ""
    // to 0 — silently enabling the glTF zero mode — and passes negative or
    // 0<ior<1 numbers straight through. Revalidating under the same rule
    // terminates because the hard 1.5 default is always valid.
    return sceneNormalizeMaterialIor(fallback, 1.5);
  }

  // Specular intensity (KHR-style numeric contract): finite intensity within
  // [0, 1] is valid with an explicit 0 preserved; missing, null, booleans,
  // empty strings, non-finite and out-of-range values fall back to a valid
  // inherited value or the hard default of 1. CSS var strings ride the
  // existing explicit-var machinery and come back trimmed.
  function sceneNormalizeMaterialSpecularIntensity(value, fallback) {
    if (sceneCSSVarReference(value)) {
      return String(value).trim();
    }
    var numeric = value;
    if (typeof numeric === "string") {
      numeric = numeric.trim() !== "" ? Number(numeric) : NaN;
    } else if (typeof numeric !== "number") {
      numeric = NaN;
    }
    if (Number.isFinite(numeric) && numeric >= 0 && numeric <= 1) {
      return numeric;
    }
    if (sceneCSSVarReference(fallback)) {
      return String(fallback).trim();
    }
    // The inherited fallback must satisfy the same numeric contract as the
    // direct value; the hard default of 1 is always valid, so revalidation
    // terminates.
    return sceneNormalizeMaterialSpecularIntensity(fallback, 1);
  }

  function sceneIsSpecularColorArray(value) {
    if (Array.isArray(value)) {
      return true;
    }
    if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView) {
      return ArrayBuffer.isView(value) && !(typeof DataView !== "undefined" && value instanceof DataView);
    }
    return false;
  }

  function sceneSpecularColorComponent(component) {
    if (typeof component === "string") {
      component = component.trim() !== "" ? Number(component) : NaN;
    } else if (typeof component !== "number") {
      component = NaN;
    }
    return Number.isFinite(component) && component >= 0 ? component : NaN;
  }

  // A specular tint triple is valid only as a whole: exactly three
  // components, each a finite non-negative number (numeric component
  // strings parse under the scalar convention). Only arrays and typed
  // arrays qualify — arbitrary array-like objects, strings (which would
  // index characters), holes, nulls, booleans, negative and non-finite
  // components invalidate the entire triple.
  function sceneParseSpecularColorTriple(value) {
    if (!sceneIsSpecularColorArray(value) || value.length !== 3) {
      return null;
    }
    const triple = [
      sceneSpecularColorComponent(value[0]),
      sceneSpecularColorComponent(value[1]),
      sceneSpecularColorComponent(value[2]),
    ];
    return triple.every(Number.isFinite) ? triple : null;
  }

  // Numeric CSS-style triples ("0.5 0.5 0.5" / "0.5,0.5,0.5") are accepted
  // as explicit LINEAR-space colors: exactly three numeric tokens separated
  // by whitespace or commas. Anything else (bare numbers like "123", wrong
  // token counts, junk tokens, negatives) is rejected wholesale. No gamma
  // conversion happens here and CSS var text never reaches this parser —
  // var references are resolved by the caller first.
  function sceneParseSpecularColorText(text) {
    if (typeof text !== "string") {
      return null;
    }
    const parts = text.trim().split(/[\s,]+/).filter(Boolean);
    if (parts.length !== 3) {
      return null;
    }
    const triple = parts.map(sceneSpecularColorComponent);
    return triple.every(Number.isFinite) ? triple : null;
  }

  // Specular tint (KHR-style color factor): LINEAR RGB, never sRGB. A valid
  // triple is consumed whole; any invalid shape or component (including a
  // single bad channel) makes the whole color invalid, so the inherited
  // fallback color or the hard [1, 1, 1] default applies — there is no
  // per-channel repair. The returned value is always a fresh snapshot so
  // mutating author inputs cannot mutate normalized or cached materials.
  function sceneNormalizeMaterialSpecularColor(value, fallback) {
    if (sceneCSSVarReference(value)) {
      return String(value).trim();
    }
    const parsed = sceneParseSpecularColorTriple(value)
      || sceneParseSpecularColorText(value);
    if (parsed) {
      return parsed;
    }
    if (sceneCSSVarReference(fallback)) {
      return String(fallback).trim();
    }
    const fallbackParsed = sceneParseSpecularColorTriple(fallback)
      || sceneParseSpecularColorText(fallback);
    if (fallbackParsed) {
      return fallbackParsed;
    }
    return [1, 1, 1];
  }

  // glTF emissiveFactor is an optional linear RGB triple. Keep absence
  // distinct from authored black so the PBR shader only uses its legacy
  // albedo-tinted emission fallback for materials that never supplied a
  // colour factor. Return a fresh array to keep profile snapshots isolated.
  function sceneCopyFiniteRGB(value, fallback) {
    const copy = function(source) {
      if (!source || typeof source.length !== "number" || source.length !== 3) return null;
      const result = [source[0], source[1], source[2]];
      return result.every(function(component) {
        return typeof component === "number" && Number.isFinite(component) && component >= 0;
      }) ? result : null;
    };
    return copy(value) || copy(fallback) || undefined;
  }

  // Scene/glTF-authored alpha cutoff:
  // finite numbers >= 0 are valid with no upper clamp — 0 and values above
  // 1 included; nonempty numeric strings are accepted. An explicit null
  // disables the cutoff outright. undefined inherits a validated fallback;
  // booleans, empty strings, unparseable text, non-finite and negative
  // values fall back safely, terminating at null. CSS var strings ride the
  // existing explicit-var machinery and come back trimmed; null, false and
  // empty strings are never coerced to 0.
  function sceneNormalizeMaterialAlphaCutoff(value, fallback) {
    if (value === null) {
      return null;
    }
    if (sceneCSSVarReference(value)) {
      return String(value).trim();
    }
    var numeric = value;
    if (typeof numeric === "string") {
      numeric = numeric.trim() !== "" ? Number(numeric) : NaN;
    } else if (typeof numeric !== "number") {
      numeric = NaN;
    }
    if (Number.isFinite(numeric) && numeric >= 0) {
      return numeric;
    }
    if (fallback === null) {
      return null;
    }
    if (sceneCSSVarReference(fallback)) {
      return String(fallback).trim();
    }
    // The inherited fallback must satisfy the same numeric contract as the
    // direct value; the hard null default always terminates the recursion.
    return sceneNormalizeMaterialAlphaCutoff(fallback, null);
  }

  // Alpha-mask routing provenance helpers. A numeric-enabled cutoff (finite
  // number >= 0, including 0; null and invalid values are disabled) on a
  // built-in shader forces surviving mask fragments opaque, so derived
  // (non-explicit) blend/renderPass choices default to opaque. Explicit
  // choices and authored shaders (custom/Selena) keep their legacy behavior.
  function sceneMaterialMaskActive(alphaCutoff) {
    const cutoff = sceneNormalizeMaterialAlphaCutoff(alphaCutoff, null);
    return typeof cutoff === "number" && Number.isFinite(cutoff);
  }

  function sceneMaterialHasDirectAuthoredShaderValues(values) {
    if (!values || typeof values !== "object") {
      return false;
    }
    if (String(values.shaderBackend || "").trim().toLowerCase() === "selena") {
      return true;
    }
    return Boolean(
      (typeof values.customVertex === "string" && values.customVertex.trim()) ||
      (typeof values.customFragment === "string" && values.customFragment.trim()) ||
      (typeof values.customVertexWGSL === "string" && values.customVertexWGSL.trim()) ||
      (typeof values.customFragmentWGSL === "string" && values.customFragmentWGSL.trim()) ||
      (typeof values.shaderSource === "string" && values.shaderSource.trim())
    );
  }

  function sceneMaterialHasAuthoredShaderValues(values) {
    if (sceneMaterialHasDirectAuthoredShaderValues(values)) {
      return true;
    }
    // Raw scene objects may carry material fields on a nested
    // item.material source; shader detection must see the same effective
    // values the normalizer inheritance uses.
    return !!(values && typeof values === "object" &&
      sceneMaterialHasDirectAuthoredShaderValues(values.material));
  }

  // Effective per-field shader values the normalizers actually inherit.
  // Authorship must be judged per field: a string item value wins (nested
  // material first for objects/instanced meshes, direct-only for named
  // records), and a non-string value inherits the current string instead
  // of clearing — matching actual field normalization. Clearing one shader
  // field must not clear a retained sibling field.
  const SCENE_SHADER_AUTHORED_KEYS = [
    "shaderBackend",
    "customVertex",
    "customFragment",
    "customVertexWGSL",
    "customFragmentWGSL", "specularFragmentGLSL", "specularFragmentWGSL",
    "shaderSource",
  ];

  function sceneEffectiveShaderValues(item, current, directOnly) {
    const values = {};
    for (let i = 0; i < SCENE_SHADER_AUTHORED_KEYS.length; i += 1) {
      const key = SCENE_SHADER_AUTHORED_KEYS[i];
      const itemValue = item && typeof item === "object"
        ? (directOnly ? item[key] : sceneObjectMaterialValue(item, key))
        : undefined;
      const currentValue = current && typeof current === "object" ? current[key] : undefined;
      values[key] = typeof itemValue === "string"
        ? itemValue
        : (typeof currentValue === "string" ? currentValue : "");
    }
    return values;
  }

  // Resolves the object that supplied a routed blend/pass value so the
  // derived marker is read from that same object:
  // - "blendAlias" mirrors sceneObjectBlendModeValue: material blendMode,
  //   item blendMode, then the blend alias (material blend, item blend),
  //   including its handling of undefined values.
  // - "material" mirrors sceneObjectMaterialValue: material own property,
  //   then item own property, no blend alias.
  // - "direct" reads only the item's own property, never nested material.
  // With no route value, the fallback (current) object supplies the marker.
  function sceneRoutedValueSource(item, name, mode) {
    if (!item || typeof item !== "object") {
      return null;
    }
    if (mode === "direct") {
      return Object.prototype.hasOwnProperty.call(item, name) ? item : null;
    }
    const material = sceneObjectMaterialSource(item);
    if (mode === "blendAlias") {
      const materialHasBlendMode =
        material && Object.prototype.hasOwnProperty.call(material, "blendMode");
      if (materialHasBlendMode && material.blendMode !== undefined) {
        return material;
      }
      if (!materialHasBlendMode &&
          Object.prototype.hasOwnProperty.call(item, "blendMode") &&
          item.blendMode !== undefined) {
        return item;
      }
      if (material && Object.prototype.hasOwnProperty.call(material, "blend")) {
        return material;
      }
      return Object.prototype.hasOwnProperty.call(item, "blend") ? item : null;
    }
    if (material && Object.prototype.hasOwnProperty.call(material, name)) {
      return material;
    }
    return Object.prototype.hasOwnProperty.call(item, name) ? item : null;
  }

  function sceneRoutedValueExplicit(item, current, hasItemValue, name, derivedKey, mode) {
    if (!hasItemValue) {
      return current[derivedKey] !== true;
    }
    const source = sceneRoutedValueSource(item, name, mode);
    return !(source && source[derivedKey] === true);
  }

  function sceneRoutedBlendExplicit(item, current, hasItemValue, mode) {
    return sceneRoutedValueExplicit(item, current, hasItemValue,
      "blendMode", "_blendModeDerived", mode || "blendAlias");
  }

  function sceneRoutedPassExplicit(item, current, hasItemValue, mode) {
    return sceneRoutedValueExplicit(item, current, hasItemValue,
      "renderPass", "_renderPassDerived", mode || "material");
  }

  function sceneMaterialMaskOpaqueRouting(material) {
    if (!material || typeof material !== "object" ||
        sceneMaterialHasAuthoredShaderValues(material)) {
      return false;
    }
    return sceneMaterialMaskActive(material.alphaCutoff);
  }

  function sceneObjectMaterialSource(item) {
    return item && item.material && typeof item.material === "object" ? item.material : null;
  }

  function sceneObjectMaterialKindValue(item) {
    if (!item || typeof item !== "object") {
      return "";
    }
    if (typeof item.material === "string" && item.material.trim()) {
      return item.material.trim();
    }
    if (typeof item.materialKind === "string" && item.materialKind.trim()) {
      return item.materialKind.trim();
    }
    const material = sceneObjectMaterialSource(item);
    if (material && typeof material.kind === "string" && material.kind.trim()) {
      return material.kind.trim();
    }
    return "";
  }

  function sceneObjectMaterialValue(item, name) {
    if (!item || typeof item !== "object") {
      return undefined;
    }
    const material = sceneObjectMaterialSource(item);
    if (material && Object.prototype.hasOwnProperty.call(material, name)) {
      return material[name];
    }
    return Object.prototype.hasOwnProperty.call(item, name) ? item[name] : undefined;
  }

  function sceneObjectMaterialHasValue(item, name) {
    if (!item || typeof item !== "object") {
      return false;
    }
    const material = sceneObjectMaterialSource(item);
    if (material && Object.prototype.hasOwnProperty.call(material, name)) {
      return true;
    }
    return Object.prototype.hasOwnProperty.call(item, name);
  }

  function sceneObjectBlendModeValue(item) {
    const direct = sceneObjectMaterialValue(item, "blendMode");
    if (direct !== undefined) {
      return direct;
    }
    const material = sceneObjectMaterialSource(item);
    if (material && Object.prototype.hasOwnProperty.call(material, "blend")) {
      return material.blend;
    }
    return item && Object.prototype.hasOwnProperty.call(item, "blend") ? item.blend : undefined;
  }

  function sceneObjectBlendModeHasValue(item) {
    if (!item || typeof item !== "object") {
      return false;
    }
    if (sceneObjectMaterialHasValue(item, "blendMode")) {
      return true;
    }
    const material = sceneObjectMaterialSource(item);
    if (material && Object.prototype.hasOwnProperty.call(material, "blend")) {
      return true;
    }
    return Object.prototype.hasOwnProperty.call(item, "blend");
  }

  // A moving object usually changes its pose, not its material. Keep the
  // normalized profile with its owner instead of rebuilding keys and shader
  // data for every mesh part on every frame. Weak ownership drops the entry
  // when that object leaves the scene. Snapshot nested inputs too: callers may
  // edit a descriptor or tint in place without replacing the containing object.
  const sceneObjectMaterialProfiles = new WeakMap();
  // One weak ref to the most recently fully-built cache entry, for
  // adjacent objects carrying an identical material (mass recolors).
  let sceneLastMaterialProfileEntryRef = null;
  const sceneSharedMaterialProfiles = new Map();
  const sceneObjectMaterialInputKeys = [
    "detail", "materialKind", "opacity", "color", "texture", "wireframe", "unlit", "alphaCutoff", "blendMode",
    "emissive", "emissiveColor", "normalScale", "normalUVScale", "occlusionStrength", "occlusionTexCoord", "emissiveTexCoord", "roughness", "metalness", "ior", "specularIntensity", "specularColor",
    "clearcoat", "clearcoatRoughness", "clearcoatRoughnessMap", "clearcoatNormalMap", "clearcoatNormalScale",
    "sheen", "sheenColor", "sheenRoughness", "sheenColorMap", "sheenRoughnessMap",
    "subsurface", "thickness", "thicknessMap", "specularAA", "attenuationDistance", "attenuationColor",
    "transmission", "transmissionMap", "dispersion",
    "iridescence", "iridescenceIOR", "iridescenceThicknessMin", "iridescenceThicknessMax", "iridescenceThicknessMap",
    "anisotropy", "anisotropyRotation", "anisotropyMap", "lineDash",
    "dashSize", "gapSize", "customVertex", "customFragment", "customVertexWGSL",
    "customFragmentWGSL", "specularFragmentGLSL", "specularFragmentWGSL", "customUniforms", "shaderBackend", "shaderLayout",
    "shaderSource", "shaderSourceFiles", "normalMap", "roughnessMap", "metalnessMap",
    "occlusionMap", "emissiveMap", "textureDescriptors", "renderPass",
    "_blendModeDerived", "_renderPassDerived",
    "ormMap", "heightMap", "parallaxScale", "neuralBRDF",
    "diffuseTransmission", "diffuseTransmissionColor", "diffuseTransmissionMap", "diffuseTransmissionColorMap",
    "rimColor", "rimPower", "rimStrength", "clearcoatMap", "iridescenceMap",
  ];

  function sceneMaterialInputEqual(value, snapshot) {
    // Keep the common scalar guard small enough for the JS engine to
    // inline at each fixed field. Only nested values need the recursive walk.
    return Object.is(value, snapshot) || sceneMaterialNestedEqual(value, snapshot);
  }

  function sceneMaterialNestedEqual(value, snapshot) {
    if (!value || !snapshot || typeof value !== "object" || typeof snapshot !== "object") return false;
    if (Array.isArray(value) !== Array.isArray(snapshot)) return false;
    const keys = Object.keys(value);
    const priorKeys = Object.keys(snapshot);
    if (keys.length !== priorKeys.length) return false;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key !== priorKeys[i] && !Object.prototype.propertyIsEnumerable.call(snapshot, key)) return false;
      const child = value[key], prior = snapshot[key];
      if (child === prior) {
        if (child !== 0 || 1 / child === 1 / prior) continue;
        return false;
      }
      if (child !== child && prior !== prior) continue;
      if (!child || !prior || typeof child !== "object" || typeof prior !== "object") return false;
      if (!sceneMaterialInputEqual(child, prior)) return false;
    }
    return true;
  }

  // Normalized PBR tints are RGB triples. Check the lanes directly so
  // unchanged meshes do not allocate four Object.keys arrays per frame.
  function sceneMaterialTintEqual(value, snapshot) {
    if (Array.isArray(value) && Array.isArray(snapshot) && value.length === 3 && snapshot.length === 3) {
      return Object.is(value[0], snapshot[0]) && Object.is(value[1], snapshot[1]) && Object.is(value[2], snapshot[2]);
    }
    return sceneMaterialInputEqual(value, snapshot);
  }

  // Direct property reads let the browser specialize the normalized mesh
  // shapes. Keep the order in lockstep with the snapshot schema (tested).
  function sceneObjectMaterialInputsMatch(object, inputs) {
    return sceneMaterialInputEqual(object.detail, inputs[0]) &&
      sceneMaterialInputEqual(object.materialKind, inputs[1]) &&
      sceneMaterialInputEqual(object.opacity, inputs[2]) &&
      sceneMaterialInputEqual(object.color, inputs[3]) &&
      sceneMaterialInputEqual(object.texture, inputs[4]) &&
      sceneMaterialInputEqual(object.wireframe, inputs[5]) &&
      sceneMaterialInputEqual(object.unlit, inputs[6]) &&
      sceneMaterialInputEqual(object.alphaCutoff, inputs[7]) &&
      sceneMaterialInputEqual(object.blendMode, inputs[8]) &&
      sceneMaterialInputEqual(object.emissive, inputs[9]) &&
      sceneMaterialInputEqual(object.emissiveColor, inputs[10]) &&
      sceneMaterialInputEqual(object.normalScale, inputs[11]) &&
      sceneMaterialInputEqual(object.normalUVScale, inputs[12]) &&
      sceneMaterialInputEqual(object.occlusionStrength, inputs[13]) &&
      sceneMaterialInputEqual(object.occlusionTexCoord, inputs[14]) &&
      sceneMaterialInputEqual(object.emissiveTexCoord, inputs[15]) &&
      sceneMaterialInputEqual(object.roughness, inputs[16]) &&
      sceneMaterialInputEqual(object.metalness, inputs[17]) &&
      sceneMaterialInputEqual(object.ior, inputs[18]) &&
      sceneMaterialInputEqual(object.specularIntensity, inputs[19]) &&
      sceneMaterialTintEqual(object.specularColor, inputs[20]) &&
      sceneMaterialInputEqual(object.clearcoat, inputs[21]) &&
      sceneMaterialInputEqual(object.clearcoatRoughness, inputs[22]) &&
      sceneMaterialInputEqual(object.clearcoatRoughnessMap, inputs[23]) &&
      sceneMaterialInputEqual(object.clearcoatNormalMap, inputs[24]) &&
      sceneMaterialInputEqual(object.clearcoatNormalScale, inputs[25]) &&
      sceneMaterialInputEqual(object.sheen, inputs[26]) &&
      sceneMaterialInputEqual(object.sheenColor, inputs[27]) &&
      sceneMaterialInputEqual(object.sheenRoughness, inputs[28]) &&
      sceneMaterialInputEqual(object.sheenColorMap, inputs[29]) &&
      sceneMaterialInputEqual(object.sheenRoughnessMap, inputs[30]) &&
      sceneMaterialInputEqual(object.subsurface, inputs[31]) &&
      sceneMaterialInputEqual(object.thickness, inputs[32]) &&
      sceneMaterialInputEqual(object.thicknessMap, inputs[33]) &&
      sceneMaterialInputEqual(object.specularAA, inputs[34]) &&
      sceneMaterialInputEqual(object.attenuationDistance, inputs[35]) &&
      sceneMaterialTintEqual(object.attenuationColor, inputs[36]) &&
      sceneMaterialInputEqual(object.transmission, inputs[37]) &&
      sceneMaterialInputEqual(object.transmissionMap, inputs[38]) &&
      sceneMaterialInputEqual(object.dispersion, inputs[39]) &&
      sceneMaterialInputEqual(object.iridescence, inputs[40]) &&
      sceneMaterialInputEqual(object.iridescenceIOR, inputs[41]) &&
      sceneMaterialInputEqual(object.iridescenceThicknessMin, inputs[42]) &&
      sceneMaterialInputEqual(object.iridescenceThicknessMax, inputs[43]) &&
      sceneMaterialInputEqual(object.iridescenceThicknessMap, inputs[44]) &&
      sceneMaterialInputEqual(object.anisotropy, inputs[45]) &&
      sceneMaterialInputEqual(object.anisotropyRotation, inputs[46]) &&
      sceneMaterialInputEqual(object.anisotropyMap, inputs[47]) &&
      sceneMaterialInputEqual(object.lineDash, inputs[48]) &&
      sceneMaterialInputEqual(object.dashSize, inputs[49]) &&
      sceneMaterialInputEqual(object.gapSize, inputs[50]) &&
      sceneMaterialInputEqual(object.customVertex, inputs[51]) &&
      sceneMaterialInputEqual(object.customFragment, inputs[52]) &&
      sceneMaterialInputEqual(object.customVertexWGSL, inputs[53]) &&
      sceneMaterialInputEqual(object.customFragmentWGSL, inputs[54]) &&
      sceneMaterialInputEqual(object.specularFragmentGLSL, inputs[55]) &&
      sceneMaterialInputEqual(object.specularFragmentWGSL, inputs[56]) &&
      sceneMaterialInputEqual(object.customUniforms, inputs[57]) &&
      sceneMaterialInputEqual(object.shaderBackend, inputs[58]) &&
      sceneMaterialInputEqual(object.shaderLayout, inputs[59]) &&
      sceneMaterialInputEqual(object.shaderSource, inputs[60]) &&
      sceneMaterialInputEqual(object.shaderSourceFiles, inputs[61]) &&
      sceneMaterialInputEqual(object.normalMap, inputs[62]) &&
      sceneMaterialInputEqual(object.roughnessMap, inputs[63]) &&
      sceneMaterialInputEqual(object.metalnessMap, inputs[64]) &&
      sceneMaterialInputEqual(object.occlusionMap, inputs[65]) &&
      sceneMaterialInputEqual(object.emissiveMap, inputs[66]) &&
      sceneMaterialInputEqual(object.textureDescriptors, inputs[67]) &&
      sceneMaterialInputEqual(object.renderPass, inputs[68]) &&
      sceneMaterialInputEqual(object._blendModeDerived, inputs[69]) &&
      sceneMaterialInputEqual(object._renderPassDerived, inputs[70]) &&
      sceneMaterialInputEqual(object.ormMap, inputs[71]) &&
      sceneMaterialInputEqual(object.heightMap, inputs[72]) &&
      sceneMaterialInputEqual(object.parallaxScale, inputs[73]) &&
      sceneMaterialInputEqual(object.neuralBRDF, inputs[74]) &&
      sceneMaterialInputEqual(object.diffuseTransmission, inputs[75]) &&
      sceneMaterialInputEqual(object.diffuseTransmissionColor, inputs[76]) &&
      sceneMaterialInputEqual(object.diffuseTransmissionMap, inputs[77]) &&
      sceneMaterialInputEqual(object.diffuseTransmissionColorMap, inputs[78]) &&
      sceneMaterialTintEqual(object.rimColor, inputs[79]) &&
      sceneMaterialInputEqual(object.rimPower, inputs[80]) &&
      sceneMaterialInputEqual(object.rimStrength, inputs[81]) &&
      sceneMaterialInputEqual(object.clearcoatMap, inputs[82]) &&
      sceneMaterialInputEqual(object.iridescenceMap, inputs[83]);
  }

  // sceneNormalUVScale normalizes a normal-map UV scale (a tiling detail map)
  // to [u, v] with finite signed entries, or returns fallback.
  function sceneNormalUVScale(value, fallback) {
    if (!value || typeof value.length !== "number" || value.length < 2) return fallback === undefined ? null : fallback;
    var u = Number(value[0]), v = Number(value[1]);
    if (!isFinite(u) || !isFinite(v)) return fallback === undefined ? null : fallback;
    return u === 1 && v === 1 ? null : [u, v];
  }

  function sceneObjectMaterialProfile(object) {
    const cacheable = object && typeof object === "object";
    const cached = cacheable && sceneObjectMaterialProfiles.get(object);
    if (cached && cached.registryVersion === sceneMaterialProfileRegistryVersion) {
      // Rigid imported wrappers are engine-owned immutable material snapshots.
      // Their membership key forces a replacement for every appearance,
      // template or texture-scope change, while pose commits only update the
      // parent matrix/crowd rows. Avoid recursively comparing nested imported
      // texture descriptors for every primitive on every rendered frame.
      if (object._rigidMaterialProfileStable === true) return cached.profile;
      // A model object keeps a revision of its material inputs. Only the
      // engine's model patch changes them (and advances it), so an equal
      // revision needs no walk of every input, nested uniform maps included.
      if (object._matRev >= 0 && object._matRev === cached.rev) return cached.profile;
      if (sceneObjectMaterialInputsMatch(object, cached.inputs)) return cached.profile;
    }
    if (cacheable && typeof WeakRef === "function" && sceneLastMaterialProfileEntryRef) {
      const lastEntry = sceneLastMaterialProfileEntryRef.deref();
      if (lastEntry && lastEntry !== cached &&
        lastEntry.registryVersion === sceneMaterialProfileRegistryVersion &&
        Object.is(lastEntry.rev, object._matRev) &&
        sceneObjectMaterialInputsMatch(object, lastEntry.inputs)) {
        sceneObjectMaterialProfiles.set(object, lastEntry);
        return lastEntry.profile;
      }
    }
    const kind = normalizeSceneMaterialKind(object && object.materialKind);
    const opacity = clamp01(sceneNumber(object && object.opacity, sceneDefaultMaterialOpacity(kind)));
    // Routing must judge the same effective shader fields this profile
    // actually copies to the renderer (the flattened top-level values),
    // not stale nested source material retained on instanced entries.
    const maskOpaque = sceneMaterialMaskActive(object && object.alphaCutoff) &&
      !sceneMaterialHasDirectAuthoredShaderValues(object);
    // A positive derived marker means computed. Raw (unmarked) values are
    // authored only when they carry a recognized explicit route value; a
    // raw profile with no route value at all conveys the computed default,
    // and an explicit (marker === false) marker always stays authored.
    // Recognition reuses the shared profile alias maps so raw authored
    // aliases (transparent/translucent/add/solid/glow/emissive) stay
    // authored exactly like canonical opaque/alpha/additive values.
    const blendMarker = object && object._blendModeDerived;
    const passMarker = object && object._renderPassDerived;
    const blendDerived = blendMarker === true ||
      (blendMarker !== false &&
        sceneMaterialProfileBlendMode(object && object.blendMode) === "");
    const passDerived = passMarker === true ||
      (passMarker !== false &&
        sceneMaterialProfileRenderPass(object && object.renderPass) === "");
    let profile = {
      kind,
      color: object && typeof object.color === "string" && object.color ? object.color : "#8de1ff",
      texture: object && typeof object.texture === "string" ? object.texture.trim() : "",
      opacity,
      // A flat material takes no light, whichever renderer draws it.
      unlit: (object && object.materialKind === "flat") || sceneBool(object && object.unlit, false),
      wireframe: sceneBool(object && object.wireframe, true),
      blendMode: normalizeSceneMaterialBlendMode(
        blendDerived ? "" : (object && object.blendMode),
        kind,
        opacity,
        maskOpaque,
      ),
      emissive: sceneNonnegativeNumberOrCSSVar(object && object.emissive, sceneDefaultMaterialEmissive(kind)),
      emissiveColor: sceneCopyFiniteRGB(object && object.emissiveColor, undefined),
      normalScale: sceneNumber(object && object.normalScale, 1),
      normalUVScale: sceneNormalUVScale(object && object.normalUVScale, null),
      occlusionStrength: clamp01(sceneNumber(object && object.occlusionStrength, 1)),
      ...sceneMaterialUVSets(object && object.occlusionTexCoord, object && object.emissiveTexCoord),
      roughness: kind === "matte" ? 1 : sceneNumberOrCSSVar(object && object.roughness, 0.5),
      metalness: kind === "matte" ? 0 : sceneNumberOrCSSVar(object && object.metalness, 0),
      ior: sceneNormalizeMaterialIor(object && object.ior, 1.5),
      alphaCutoff: sceneNormalizeMaterialAlphaCutoff(object && object.alphaCutoff, null),
      specularIntensity: kind === "matte" ? 0 : sceneNormalizeMaterialSpecularIntensity(object && object.specularIntensity, 1),
      specularColor: sceneNormalizeMaterialSpecularColor(object && object.specularColor, null),
      clearcoat: sceneNumberOrCSSVar(object && object.clearcoat, 0),
      clearcoatRoughness: clamp01(sceneNumber(object && object.clearcoatRoughness, 0)),
      clearcoatRoughnessMap: object && typeof object.clearcoatRoughnessMap === "string" ? object.clearcoatRoughnessMap.trim() : "",
      clearcoatNormalMap: object && typeof object.clearcoatNormalMap === "string" ? object.clearcoatNormalMap.trim() : "",
      clearcoatNormalScale: sceneNumber(object && object.clearcoatNormalScale, 1),
      sheen: sceneNumberOrCSSVar(object && object.sheen, 0),
      sheenColor: sceneCopyFiniteRGB(object && object.sheenColor, undefined),
      sheenRoughness: object && object.sheenRoughness != null ? clamp01(sceneNumber(object.sheenRoughness, 0.5)) : undefined,
      sheenColorMap: object && typeof object.sheenColorMap === "string" ? object.sheenColorMap.trim() : "",
      sheenRoughnessMap: object && typeof object.sheenRoughnessMap === "string" ? object.sheenRoughnessMap.trim() : "",
      transmission: sceneNumberOrCSSVar(object && object.transmission, 0),
      diffuseTransmission: sceneClampNumberOrCSSVar(object && object.diffuseTransmission, 0, 0, 1),
      diffuseTransmissionColor: sceneCopyFiniteRGB(object && object.diffuseTransmissionColor, undefined),
      diffuseTransmissionMap: object && typeof object.diffuseTransmissionMap === "string" ? object.diffuseTransmissionMap.trim() : "",
      diffuseTransmissionColorMap: object && typeof object.diffuseTransmissionColorMap === "string" ? object.diffuseTransmissionColorMap.trim() : "",
      transmissionMap: object && typeof object.transmissionMap === "string" ? object.transmissionMap.trim() : "",
      dispersion: Math.max(0, sceneNumber(object && object.dispersion, 0)),
      subsurface: clamp01(sceneNumber(object && object.subsurface, 0)),
      thickness: Math.max(0, sceneNumber(object && object.thickness, 0)),
      thicknessMap: object && typeof object.thicknessMap === "string" ? object.thicknessMap.trim() : "",
      specularAA: sceneNormalizeSpecularAA(object && object.specularAA),
      attenuationDistance: Math.max(0, sceneNumber(object && object.attenuationDistance, 0)),
      attenuationColor: sceneCopyFiniteRGB(object && object.attenuationColor, [1, 1, 1]),
      iridescence: sceneNumberOrCSSVar(object && object.iridescence, 0),
      iridescenceIOR: object && object.iridescenceIOR != null ? Math.max(1, sceneNumber(object.iridescenceIOR, 1.3)) : 1.3,
      iridescenceThicknessMin: object && object.iridescenceThicknessMin != null ? Math.max(0, sceneNumber(object.iridescenceThicknessMin, 100)) : 100,
      iridescenceThicknessMax: object && object.iridescenceThicknessMax != null ? Math.max(0, sceneNumber(object.iridescenceThicknessMax, 400)) : 400,
      iridescenceThicknessMap: object && typeof object.iridescenceThicknessMap === "string" ? object.iridescenceThicknessMap.trim() : "",
      anisotropy: sceneNumberOrCSSVar(object && object.anisotropy, 0),
      anisotropyRotation: sceneNumber(object && object.anisotropyRotation, 0),
      anisotropyMap: object && typeof object.anisotropyMap === "string" ? object.anisotropyMap.trim() : "",
      rimColor: sceneCopyFiniteRGB(object && object.rimColor, undefined),
      rimPower: sceneNumber(object && object.rimPower, 0) || 2,
      rimStrength: Math.max(0, sceneNumber(object && object.rimStrength, 0)),
      clearcoatMap: object && typeof object.clearcoatMap === "string" ? object.clearcoatMap.trim() : "",
      iridescenceMap: object && typeof object.iridescenceMap === "string" ? object.iridescenceMap.trim() : "",
      lineDash: sceneBool(object && object.lineDash, false),
      dashSize: sceneNumber(object && object.dashSize, 0),
      gapSize: sceneNumber(object && object.gapSize, 0),
      customVertex: typeof (object && object.customVertex) === "string" ? object.customVertex : "",
      customFragment: typeof (object && object.customFragment) === "string" ? object.customFragment : "",
      customVertexWGSL: typeof (object && object.customVertexWGSL) === "string" ? object.customVertexWGSL : "",
      customFragmentWGSL: typeof (object && object.customFragmentWGSL) === "string" ? object.customFragmentWGSL : "",
      specularFragmentGLSL: typeof (object && object.specularFragmentGLSL) === "string" ? object.specularFragmentGLSL : "",
      specularFragmentWGSL: typeof (object && object.specularFragmentWGSL) === "string" ? object.specularFragmentWGSL : "",
      customUniforms: object && object.customUniforms && typeof object.customUniforms === "object" ? Object.assign({}, object.customUniforms) : null,
      shaderBackend: typeof (object && object.shaderBackend) === "string" ? object.shaderBackend.trim().toLowerCase() : "",
      shaderLayout: object && object.shaderLayout && typeof object.shaderLayout === "object" ? sceneCloneData(object.shaderLayout) : null,
      shaderSource: typeof (object && object.shaderSource) === "string" ? object.shaderSource.trim() : "",
      shaderSourceFiles: object && object.shaderSourceFiles && typeof object.shaderSourceFiles === "object" ? sceneCloneData(object.shaderSourceFiles) : null,
      detail: sceneNormalizeDetail(object && object.detail),
      normalMap: object && typeof object.normalMap === "string" ? object.normalMap.trim() : "",
      roughnessMap: object && typeof object.roughnessMap === "string" ? object.roughnessMap.trim() : "",
      metalnessMap: object && typeof object.metalnessMap === "string" ? object.metalnessMap.trim() : "",
      occlusionMap: object && typeof object.occlusionMap === "string" ? object.occlusionMap.trim() : "",
      ormMap: object && typeof object.ormMap === "string" ? object.ormMap.trim() : "",
      heightMap: object && typeof object.heightMap === "string" ? object.heightMap.trim() : "",
      neuralBRDF: object && typeof object.neuralBRDF === "string" ? object.neuralBRDF.trim() : "",
      parallaxScale: Math.max(0, Math.min(0.15, sceneNumber(object && object.parallaxScale, 0))),
      emissiveMap: object && typeof object.emissiveMap === "string" ? object.emissiveMap.trim() : "",
      textureDescriptors: typeof normalizeSceneMaterialTextureDescriptors === "function"
        ? normalizeSceneMaterialTextureDescriptors(object && object.textureDescriptors, null)
        : (object && object.textureDescriptors ? sceneCloneData(object.textureDescriptors) : null),
    };
    profile.renderPass = normalizeSceneMaterialRenderPass(
      passDerived ? "" : (object && object.renderPass),
      profile.blendMode,
      profile.opacity,
      kind,
      maskOpaque,
    );
    // Carry routing provenance on the profile so downstream bundle
    // records, dedup keys, and selectors can distinguish derived
    // (computed) routes from authored ones after CSS resolution.
    profile._blendModeDerived = blendDerived;
    profile._renderPassDerived = passDerived;
    profile.key = sceneMaterialProfileKey(profile);
    profile.shaderData = sceneMaterialShaderData(profile);
    const registered = sceneRegisteredMaterialProfile(kind);
    // A registered factory may deliberately read state outside the material.
    // Keep its per-frame evaluation contract rather than memoizing that result.
    if (cacheable && !(registered && registered.shaderDataFactory)) {
      // Equal profiles can also share identity across actors. The draw bundle
      // then resolves each material key once, rather than comparing the same
      // string for every repeated primitive. Weak refs retain no dead atlases.
      if (typeof WeakRef === "function") {
        const sharedRef = sceneSharedMaterialProfiles.get(profile.key);
        const shared = sharedRef && sharedRef.deref();
        if (shared) profile = shared;
        else {
          if (sceneSharedMaterialProfiles.size >= 128) sceneSharedMaterialProfiles.delete(sceneSharedMaterialProfiles.keys().next().value);
          sceneSharedMaterialProfiles.set(profile.key, new WeakRef(profile));
        }
      }
      const entry = {
        registryVersion: sceneMaterialProfileRegistryVersion,
        rev: object._matRev,
        inputs: sceneObjectMaterialInputKeys.map(function(key) { return sceneCloneData(object[key]); }),
        profile,
      };
      sceneObjectMaterialProfiles.set(object, entry);
      if (typeof WeakRef === "function") sceneLastMaterialProfileEntryRef = new WeakRef(entry);
    } else if (cacheable) {
      sceneObjectMaterialProfiles.delete(object);
    }
    return profile;
  }

  function sceneMaterialProfileKey(profile) {
    const registryProfile = sceneRegisteredMaterialProfile(profile && profile.kind);
    const parts = [
      normalizeSceneMaterialKind(profile && profile.kind),
      String(profile && profile.color || ""),
      String(profile && profile.texture || ""),
      String(sceneBool(profile && profile.unlit, false)),
      clamp01(sceneNumber(profile && profile.opacity, 1)).toFixed(3),
      String(sceneBool(profile && profile.wireframe, true)),
      String(profile && profile.blendMode || "opaque"),
      String(profile && profile.renderPass || "opaque"),
      // Derived-vs-authored provenance changes routing behavior, so
      // otherwise-identical profiles must never share a cached material.
      String(profile && profile._blendModeDerived === true),
      String(profile && profile._renderPassDerived === true),
      sceneCSSVarReference(profile && profile.emissive) ? String(profile.emissive).trim() : String(sceneFiniteNonnegative(profile && profile.emissive, 0)),
      JSON.stringify(sceneCopyFiniteRGB(profile && profile.emissiveColor, undefined)),
      // These factors reach PBR uniforms directly. Keep their full numeric
      // precision in identity so nearby authored values cannot share a
      // profile or reuse stale uniforms.
      String(sceneNumber(profile && profile.normalScale, 1)),
      JSON.stringify(sceneNormalUVScale(profile && profile.normalUVScale, null)),
      String(clamp01(sceneNumber(profile && profile.occlusionStrength, 1))),
      String(profile && profile.occlusionTexCoord === 1) + String(profile && profile.emissiveTexCoord === 1),
      sceneCSSVarReference(profile && profile.roughness) ? String(profile.roughness).trim() : sceneNumber(profile && profile.roughness, 0.5).toFixed(3),
      sceneCSSVarReference(profile && profile.metalness) ? String(profile.metalness).trim() : sceneNumber(profile && profile.metalness, 0).toFixed(3),
      // Authored ior keys at full precision — no toFixed quantization — so
      // distinct valid iors never share a cached material. Raw invalid values
      // (null/false/"") go through sceneNormalizeMaterialIor onto the 1.5
      // shader default instead of colliding with an explicit 0 (F0 = 1).
      sceneCSSVarReference(profile && profile.ior) ? String(profile.ior).trim() : sceneNormalizeMaterialIor(profile && profile.ior),
      // Authored alpha cutoff keys at full precision — no toFixed
      // quantization — so distinct valid cutoffs never share a cached
      // material. A disabled cutoff (null) stringifies distinctly from an
      // explicit 0 threshold; CSS vars keep their trimmed form.
      sceneCSSVarReference(profile && profile.alphaCutoff) ? String(profile.alphaCutoff).trim() : String(sceneNormalizeMaterialAlphaCutoff(profile && profile.alphaCutoff)),
      // Specular factors key at full precision — intensity is never
      // quantized and the tint is serialized exactly — so distinct valid
      // values (per RGB component and per intensity, however close) never
      // share a cached material. Raw invalid values normalize onto the
      // defaults instead of colliding with explicit zero/black.
      sceneCSSVarReference(profile && profile.specularIntensity) ? String(profile.specularIntensity).trim() : sceneNormalizeMaterialSpecularIntensity(profile && profile.specularIntensity),
      sceneCSSVarReference(profile && profile.specularColor) ? String(profile.specularColor).trim() : JSON.stringify(sceneNormalizeMaterialSpecularColor(profile && profile.specularColor, null)),
      sceneCSSVarReference(profile && profile.clearcoat) ? String(profile.clearcoat).trim() : sceneNumber(profile && profile.clearcoat, 0).toFixed(3),
      String(clamp01(sceneNumber(profile && profile.clearcoatRoughness, 0))),
      String(profile && profile.clearcoatRoughnessMap || ""),
      String(profile && profile.clearcoatNormalMap || ""),
      String(sceneNumber(profile && profile.clearcoatNormalScale, 1)),
      sceneCSSVarReference(profile && profile.sheen) ? String(profile.sheen).trim() : sceneNumber(profile && profile.sheen, 0).toFixed(3),
      JSON.stringify(sceneCopyFiniteRGB(profile && profile.sheenColor, undefined)),
      sceneCSSVarReference(profile && profile.diffuseTransmission) ? String(profile.diffuseTransmission).trim() : String(clamp01(sceneNumber(profile && profile.diffuseTransmission, 0))),
      JSON.stringify(sceneCopyFiniteRGB(profile && profile.diffuseTransmissionColor, undefined)),
      String(profile && profile.diffuseTransmissionMap || ""),
      String(profile && profile.diffuseTransmissionColorMap || ""),
      String(profile && profile.sheenRoughness != null ? clamp01(sceneNumber(profile.sheenRoughness, 0.5)) : ""),
      String(profile && profile.sheenColorMap || ""),
      String(profile && profile.sheenRoughnessMap || ""),
      String(sceneNumber(profile && profile.subsurface, 0)),
      String(sceneNumber(profile && profile.thickness, 0)),
      String(profile && profile.thicknessMap || ""),
      JSON.stringify(profile && profile.specularAA || null),
      String(sceneNumber(profile && profile.attenuationDistance, 0)),
      JSON.stringify(profile && profile.attenuationColor || [1, 1, 1]),
      sceneCSSVarReference(profile && profile.transmission) ? String(profile.transmission).trim() : sceneNumber(profile && profile.transmission, 0).toFixed(3),
      String(profile && profile.transmissionMap || ""),
      String(Math.max(0, sceneNumber(profile && profile.dispersion, 0))),
      sceneCSSVarReference(profile && profile.iridescence) ? String(profile.iridescence).trim() : sceneNumber(profile && profile.iridescence, 0).toFixed(3),
      String(profile && profile.iridescenceIOR != null ? Math.max(1, sceneNumber(profile.iridescenceIOR, 1.3)) : 1.3),
      String(profile && profile.iridescenceThicknessMin != null ? Math.max(0, sceneNumber(profile.iridescenceThicknessMin, 100)) : 100),
      String(profile && profile.iridescenceThicknessMax != null ? Math.max(0, sceneNumber(profile.iridescenceThicknessMax, 400)) : 400),
      String(profile && profile.iridescenceThicknessMap || ""),
      sceneCSSVarReference(profile && profile.anisotropy) ? String(profile.anisotropy).trim() : sceneNumber(profile && profile.anisotropy, 0).toFixed(3),
      String(sceneNumber(profile && profile.anisotropyRotation, 0)),
      String(profile && profile.anisotropyMap || ""),
      String(sceneBool(profile && profile.lineDash, false)),
      sceneNumber(profile && profile.dashSize, 0).toFixed(3),
      sceneNumber(profile && profile.gapSize, 0).toFixed(3),
      String(profile && profile.customVertex || ""),
      String(profile && profile.customFragment || ""),
      String(profile && profile.customVertexWGSL || ""),
      String(profile && profile.customFragmentWGSL || ""),
      String(profile && profile.specularFragmentGLSL || ""),
      String(profile && profile.specularFragmentWGSL || ""),
      JSON.stringify(profile && profile.customUniforms || null),
      String(profile && profile.shaderBackend || ""),
      JSON.stringify(profile && profile.shaderLayout || null),
      String(profile && profile.shaderSource || ""),
      JSON.stringify(profile && profile.shaderSourceFiles || null),
      String(profile && profile.normalMap || ""),
      String(profile && profile.roughnessMap || ""),
      String(profile && profile.metalnessMap || ""),
      String(profile && profile.occlusionMap || ""),
      String(profile && profile.emissiveMap || ""),
      JSON.stringify(profile && profile.textureDescriptors || null),
      String(profile && profile.ormMap || ""),
      String(profile && profile.heightMap || ""),
      Number(profile && profile.parallaxScale || 0),
      String(profile && profile.neuralBRDF || ""),
      JSON.stringify([profile && profile.rimColor, profile && profile.rimPower, profile && profile.rimStrength]),
      String(profile && profile.clearcoatMap || ""),
      String(profile && profile.iridescenceMap || ""),
    ];
    if (profile && profile.detail) parts.push("detail:" + JSON.stringify(profile.detail));
    if (registryProfile) {
      parts.push("profile:" + registryProfile.version + ":" + String(registryProfile.key || ""));
    }
    return parts.map(sceneMaterialIdentityAtom).join("|");
  }

  // Material lookup keys must not concatenate an embedded atlas for every
  // actor, then make Map hash that megabyte string again. Intern long immutable
  // atoms by exact string equality. Monotonic tokens never alias another value
  // after eviction; unlike a short digest, a collision cannot merge materials.
  const sceneMaterialIdentityAtoms = new Map();
  let sceneMaterialIdentityUnits = 0;
  let sceneMaterialIdentitySequence = 0;
  const sceneMaterialIdentityMaxUnits = 16 * 1024 * 1024;

  function sceneMaterialIdentityAtom(value) {
    const text = String(value);
    if (text.length < 256 || text.length > sceneMaterialIdentityMaxUnits) return text.length + ":" + text;
    let token = sceneMaterialIdentityAtoms.get(text);
    if (token === undefined) {
      while (sceneMaterialIdentityAtoms.size >= 64 || sceneMaterialIdentityUnits + text.length > sceneMaterialIdentityMaxUnits) {
        const oldest = sceneMaterialIdentityAtoms.keys().next().value;
        sceneMaterialIdentityUnits -= oldest.length;
        sceneMaterialIdentityAtoms.delete(oldest);
      }
      token = "@" + (++sceneMaterialIdentitySequence);
      sceneMaterialIdentityAtoms.set(text, token);
      sceneMaterialIdentityUnits += text.length;
    }
    return token;
  }

  let sceneMaterialBundleSequence = 0;

  function sceneBundleMaterialIndex(bundle, materialLookup, profile) {
    if (!bundle || !Array.isArray(bundle.materials)) {
      return 0;
    }
    // A small numeric cursor on normalized profiles avoids a mixed object /
    // string Map probe for every repeated mesh. It retains no bundle, scene,
    // geometry or texture owner. Frozen caller profiles use the normal lookup.
    const token = materialLookup && (materialLookup._sceneMaterialToken ||
      (materialLookup._sceneMaterialToken = ++sceneMaterialBundleSequence));
    if (token && profile && profile._sceneBundleToken === token) return profile._sceneBundleIndex;
    const key = profile && profile.key ? profile.key : sceneMaterialProfileKey(profile);
    const keyed = materialLookup && materialLookup.get(key);
    const index = keyed !== undefined && keyed !== null ? keyed : bundle.materials.length;
    if (keyed === undefined || keyed === null) {
      bundle.materials.push(profile);
      if (materialLookup) materialLookup.set(key, index);
    }
    if (token && profile && typeof profile === "object" && Object.isExtensible(profile)) {
      if (!Object.prototype.hasOwnProperty.call(profile, "_sceneBundleToken")) {
        Object.defineProperties(profile, {
          _sceneBundleToken: { value: token, writable: true },
          _sceneBundleIndex: { value: index, writable: true },
        });
      } else {
        profile._sceneBundleToken = token;
        profile._sceneBundleIndex = index;
      }
    }
    return index;
  }

  function sceneMaterialOpacity(material) {
    if (!material || typeof material !== "object") {
      return 1;
    }
    return clamp01(sceneNumber(material.opacity, 1));
  }

  function sceneMaterialEmissive(material) {
    if (!material || typeof material !== "object") {
      return 0;
    }
    return sceneFiniteNonnegative(material.emissive, 0);
  }

  function sceneMaterialRenderPass(material) {
    if (!material || typeof material !== "object") {
      return "opaque";
    }
    // Derived (computed) material routes must be re-evaluated from the
    // effective fields whenever consulted — notably after real CSS
    // resolution replaced an authored var() alphaCutoff string with a
    // numeric value — instead of replaying the pre-resolution cached
    // strings. Authored (unmarked raw or explicitly non-derived) values
    // keep precedence through the normal path below.
    if (material._renderPassDerived === true || material._blendModeDerived === true) {
      const opacity = sceneMaterialOpacity(material);
      const maskOpaque = sceneMaterialMaskOpaqueRouting(material);
      const kind = String(material.kind || "");
      const blendMode = material._blendModeDerived === true
        ? normalizeSceneMaterialBlendMode("", kind, opacity, maskOpaque)
        : String(material.blendMode || "").toLowerCase();
      return normalizeSceneMaterialRenderPass(
        material._renderPassDerived === true ? "" : String(material.renderPass || ""),
        blendMode,
        opacity,
        kind,
        maskOpaque,
      );
    }
    const renderPass = String(material.renderPass || "").toLowerCase();
    if (renderPass === "opaque" || renderPass === "alpha" || renderPass === "additive") {
      return renderPass;
    }
    const blendMode = String(material.blendMode || "").toLowerCase();
    if (blendMode === "additive") {
      return "additive";
    }
    if (blendMode === "alpha") {
      return "alpha";
    }
    if (sceneMaterialMaskOpaqueRouting(material)) {
      return "opaque";
    }
    if (sceneMaterialOpacity(material) < 0.999) {
      return "alpha";
    }
    return "opaque";
  }

  function sceneMaterialShaderData(material) {
    if (material && Array.isArray(material.shaderData) && material.shaderData.length >= 3) {
      // Fast path: the material already carries a computed shaderData
      // array (typically stamped by sceneMaterialProfile on first call).
      // Previously this branch copied the array element-by-element via
      // sceneNumber — an extra 3-field allocation + 3 NaN-checks that
      // served no purpose since the values were already computed by
      // this very function. Returning the existing reference directly
      // saves an allocation per call; callers are strictly read-only
      // on the result (verified: sceneMeshMaterialArray,
      // appendSceneWorldObjectSlice, and the profile self-assignment
      // in sceneMaterialProfile all read data[0..2] and never mutate).
      return material.shaderData;
    }
    if (!material || typeof material !== "object") {
      return [0, 0, 1];
    }
    const kind = String(material.kind || "").toLowerCase();
    const profile = sceneRegisteredMaterialProfile(kind);
    if (profile) {
      if (profile.shaderDataFactory) {
        return sceneNormalizeMaterialShaderData(profile.shaderDataFactory(material), [0, sceneMaterialEmissive(material), 1]);
      }
      if (profile.shaderData) {
        return sceneNormalizeMaterialShaderData(profile.shaderData, [0, sceneMaterialEmissive(material), 1]);
      }
    }
    switch (kind) {
    case "ghost":
      return [1, sceneMaterialEmissive(material), 0.3];
    case "glass":
      return [2, sceneMaterialEmissive(material), 0.7];
    case "glow":
      return [3, sceneMaterialEmissive(material), 1];
    case "matte":
      return [4, sceneMaterialEmissive(material), 0.2];
    default:
      return [0, sceneMaterialEmissive(material), 1];
    }
  }

  function sceneFallbackMaterialData(vertexCount) {
    const values = new Float32Array(vertexCount * 3);
    for (let i = 0; i < vertexCount; i += 1) {
      values[i * 3 + 2] = 1;
    }
    return values;
  }

  // clamp01 is defined in 11-scene-math.js (shared across all modules).

  // Embedded glTF textures also appear in material identity strings. Scanning
  // those megabytes once per pass, per frame, can dominate the render thread.
  // Strings are immutable: retain a content digest, not a material object, so
  // CSS-resolved appearance and replacement textures still invalidate plans.
  // Both entry count and retained UTF-16 code units are bounded across mounts.
  var sceneLongStringHashes = new Map();
  var sceneLongStringHashUnits = 0;
  var sceneLongStringHashScannedUnits = 0;
  var sceneLongStringHashMaxUnits = 16 * 1024 * 1024;
  var sceneLongStringHashMaxEntries = 256;

  function sceneContentHashString(hash, value) {
    const text = String(value || "");
    if (text.length < 256) {
      for (let i = 0; i < text.length; i += 1) {
        hash = Math.imul(hash ^ text.charCodeAt(i), 16777619) >>> 0;
      }
      return hash;
    }
    let digest = sceneLongStringHashes.get(text);
    if (digest !== undefined) {
      // Animated uniform identities must not evict still-used embedded
      // texture hashes. Refresh recency within the same 16 MiB byte cap.
      sceneLongStringHashes.delete(text);
      sceneLongStringHashes.set(text, digest);
    }
    if (digest === undefined) {
      digest = 2166136261 >>> 0;
      for (let i = 0; i < text.length; i += 1) {
        digest = Math.imul(digest ^ text.charCodeAt(i), 16777619) >>> 0;
      }
      sceneLongStringHashScannedUnits += text.length;
      if (text.length <= sceneLongStringHashMaxUnits) {
        while (sceneLongStringHashes.size >= sceneLongStringHashMaxEntries ||
            sceneLongStringHashUnits + text.length > sceneLongStringHashMaxUnits) {
          const oldest = sceneLongStringHashes.keys().next().value;
          sceneLongStringHashUnits -= oldest.length;
          sceneLongStringHashes.delete(oldest);
        }
        sceneLongStringHashes.set(text, digest);
        sceneLongStringHashUnits += text.length;
      }
    }
    hash = Math.imul(hash ^ text.length, 16777619) >>> 0;
    return Math.imul(hash ^ digest, 16777619) >>> 0;
  }

  // Detail defaults live here so typed and prop-bag scenes share the contract.
  function sceneNormalizeDetailLayer(raw) {
    if (!raw || typeof raw !== "object") return null;
    return {
      albedo: typeof raw.albedo === "string" ? raw.albedo.trim() : "",
      normal: typeof raw.normal === "string" ? raw.normal.trim() : "",
      roughness: typeof raw.roughness === "string" ? raw.roughness.trim() : "",
      scale: Math.max(0.001, sceneNumber(raw.scale, 2)),
      normalScale: Math.max(0, sceneNumber(raw.normalScale, 1)),
      albedoMix: clamp01(sceneNumber(raw.albedoMix, 0.6)),
      roughnessMix: clamp01(sceneNumber(raw.roughnessMix, 0.5)),
    };
  }

  function sceneNormalizeDetail(raw) {
    if (!raw || typeof raw !== "object") return null;
    const slopeStart = Math.max(0, Math.min(90, sceneNumber(raw.slopeStart, 30)));
    const fadeStart = Math.max(0, sceneNumber(raw.fadeStart, 8));
    return {
      ground: sceneNormalizeDetailLayer(raw.ground), steep: sceneNormalizeDetailLayer(raw.steep),
      slopeStart: slopeStart, slopeEnd: Math.max(slopeStart + 0.001, Math.min(90, sceneNumber(raw.slopeEnd, 45))),
      fadeStart: fadeStart, fadeEnd: Math.max(fadeStart + 0.001, sceneNumber(raw.fadeEnd, 14)),
      triplanar: raw.triplanar == null ? null : sceneBool(raw.triplanar, true),
      stochastic: sceneBool(raw.stochastic, true),
    };
  }

  /** @param {*} mat */
  function sceneTransmissionVolume(mat) {
    var m = mat || {}, color = sceneCopyFiniteRGB(m.attenuationColor, [1, 1, 1]);
    var distance = Math.max(0, sceneNumber(m.attenuationDistance, 0));
    return [Math.max(0, sceneNumber(m.thickness, 0)), sceneNormalizeMaterialIor(m.ior, 1.5),
      distance > 0 ? 1 / distance : 0, 0, Math.min(1, color[0]), Math.min(1, color[1]), Math.min(1, color[2]), 0];
  }
