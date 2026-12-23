  // Scene lighting — CPU-side light contribution calculations (retained for canvas fallback).

  function sceneLightingActive(lights, environment) {
    return Boolean(
      (Array.isArray(lights) && lights.length > 0) ||
      sceneNumber(environment && environment.ambientIntensity, 0) > 0 ||
      sceneNumber(environment && environment.skyIntensity, 0) > 0 ||
      sceneNumber(environment && environment.groundIntensity, 0) > 0
    );
  }

  // Loop-invariant preparation for repeated line-segment lighting of one
  // object: material color/emissive, exposure, environment colors and each
  // light's color/intensity/position/direction are parsed and normalized
  // once here instead of per vertex. Per-point work in
  // sceneLitColorRGBAPrepared repeats the original sceneLitColorRGBA /
  // sceneEnvironmentLightContribution / sceneLightContribution operations
  // in the same order with the same fallbacks, so results are identical;
  // only point-dependent values (normal, world position, point/spot
  // distance and attenuation) are recomputed per point. Nothing about the
  // prepared state is retained across draws or objects.
  function scenePrepareLitColorRGBA(material, lights, environment) {
    const base = sceneColorRGBA(material && material.color, [0.55, 0.88, 1, 1]);
    const prepared = {
      active: false,
      baseR: base[0], baseG: base[1], baseB: base[2], baseA: base[3],
      emissive: 0,
      exposure: 1,
      ambient: null,
      sky: null, skyIntensity: 0,
      ground: null, groundIntensity: 0,
      lights: [],
    };
    if (!sceneLightingActive(lights, environment)) {
      return prepared;
    }
    prepared.active = true;
    prepared.emissive = clamp01(sceneMaterialEmissive(material));
    prepared.exposure = sceneNumber(environment && environment.exposure, 1);
    const ambientIntensity = sceneNumber(environment && environment.ambientIntensity, 0);
    const skyIntensity = sceneNumber(environment && environment.skyIntensity, 0);
    const groundIntensity = sceneNumber(environment && environment.groundIntensity, 0);
    if (ambientIntensity > 0) {
      prepared.ambient = sceneScalePoint(
        sceneColorPoint(environment && environment.ambientColor, { x: 1, y: 1, z: 1 }),
        ambientIntensity,
      );
    }
    if (skyIntensity > 0 || groundIntensity > 0) {
      prepared.sky = sceneColorPoint(environment && environment.skyColor, { x: 0.88, y: 0.94, z: 1 });
      prepared.ground = sceneColorPoint(environment && environment.groundColor, { x: 0.12, y: 0.16, z: 0.22 });
      prepared.skyIntensity = skyIntensity;
      prepared.groundIntensity = groundIntensity;
    }
    for (const light of Array.isArray(lights) ? lights : []) {
      const entry = { kind: light && light.kind, light: light, r: 0, g: 0, b: 0, intensity: 0, x: 0, y: 0, z: 0, dirX: 0, dirY: 0, dirZ: 0, outer: 0, coneDenominator: 0.001 };
      const color = sceneColorPoint(light && light.color, entry.kind === "hemisphere" ? { x: 0.88, y: 0.94, z: 1 } : { x: 1, y: 1, z: 1 });
      entry.r = color.x; entry.g = color.y; entry.b = color.z;
      entry.intensity = sceneNumber(light && light.intensity, 0);
      switch (entry.kind) {
        case "directional": {
          const direction = sceneNormalizePoint({
            x: -sceneNumber(light && light.directionX, 0),
            y: -sceneNumber(light && light.directionY, -1),
            z: -sceneNumber(light && light.directionZ, 0),
          });
          entry.dirX = direction.x; entry.dirY = direction.y; entry.dirZ = direction.z;
          break;
        }
        case "point":
        case "rect-area":
        case "spot": {
          entry.x = sceneNumber(light && light.x, 0);
          entry.y = sceneNumber(light && light.y, 0);
          entry.z = sceneNumber(light && light.z, 0);
          if (entry.kind !== "spot") break;
          const spotDir = sceneNormalizePoint({
            x: sceneNumber(light && light.directionX, 0),
            y: sceneNumber(light && light.directionY, -1),
            z: sceneNumber(light && light.directionZ, 0),
          });
          entry.dirX = spotDir.x; entry.dirY = spotDir.y; entry.dirZ = spotDir.z;
          const angle = sceneNumber(light && light.angle, Math.PI / 4);
          const penumbra = clamp01(sceneNumber(light && light.penumbra, 0));
          entry.outer = Math.cos(angle);
          entry.coneDenominator = Math.max(0.001, Math.cos(angle * (1 - penumbra)) - entry.outer);
          break;
        }
        case "hemisphere": {
          const ground = sceneColorPoint(light && light.groundColor, { x: 0.12, y: 0.16, z: 0.22 });
          entry.dirX = ground.x; entry.dirY = ground.y; entry.dirZ = ground.z;
          break;
        }
        default:
          break;
      }
      prepared.lights.push(entry);
    }
    return prepared;
  }

  function sceneLitColorRGBAPrepared(prepared, worldPoint, normal) {
    if (!prepared.active) {
      return [prepared.baseR, prepared.baseG, prepared.baseB, prepared.baseA];
    }
    const safeNormal = sceneSafeNormal(normal);
    const baseR = prepared.baseR;
    const baseG = prepared.baseG;
    const baseB = prepared.baseB;
    let lightingR = 0;
    let lightingG = 0;
    let lightingB = 0;
    if (prepared.ambient) {
      lightingR += baseR * prepared.ambient.x;
      lightingG += baseG * prepared.ambient.y;
      lightingB += baseB * prepared.ambient.z;
    }
    if (prepared.sky) {
      const hemi = clamp01((safeNormal.y * 0.5) + 0.5);
      const skyIntensity = prepared.skyIntensity * hemi;
      const groundIntensity = prepared.groundIntensity * (1 - hemi);
      lightingR += baseR * (prepared.sky.x * skyIntensity + prepared.ground.x * groundIntensity);
      lightingG += baseG * (prepared.sky.y * skyIntensity + prepared.ground.y * groundIntensity);
      lightingB += baseB * (prepared.sky.z * skyIntensity + prepared.ground.z * groundIntensity);
    }
    for (const entry of prepared.lights) {
      switch (entry.kind) {
        case "ambient":
        case "light-probe":
          lightingR += baseR * (entry.r * entry.intensity);
          lightingG += baseG * (entry.g * entry.intensity);
          lightingB += baseB * (entry.b * entry.intensity);
          break;
        case "directional": {
          const diffuse = clamp01(safeNormal.x * entry.dirX + safeNormal.y * entry.dirY + safeNormal.z * entry.dirZ);
          if (diffuse > 0) {
            const scale = entry.intensity * diffuse;
            lightingR += baseR * (entry.r * scale);
            lightingG += baseG * (entry.g * scale);
            lightingB += baseB * (entry.b * scale);
          }
          break;
        }
        case "point":
        case "rect-area":
        case "spot": {
          const offsetX = entry.x - sceneNumber(worldPoint && worldPoint.x, 0);
          const offsetY = entry.y - sceneNumber(worldPoint && worldPoint.y, 0);
          const offsetZ = entry.z - sceneNumber(worldPoint && worldPoint.z, 0);
          const distance = Math.max(0.0001, Math.sqrt(offsetX * offsetX + offsetY * offsetY + offsetZ * offsetZ));
          const lightDirX = offsetX * (1 / distance);
          const lightDirY = offsetY * (1 / distance);
          const lightDirZ = offsetZ * (1 / distance);
          let cone = 1;
          if (entry.kind === "spot") {
            cone = clamp01(((-lightDirX) * entry.dirX + (-lightDirY) * entry.dirY + (-lightDirZ) * entry.dirZ - entry.outer) / entry.coneDenominator);
            if (cone <= 0) break;
          }
          const diffuse = clamp01(safeNormal.x * lightDirX + safeNormal.y * lightDirY + safeNormal.z * lightDirZ);
          if (diffuse <= 0) break;
          const attenuation = scenePointLightAttenuation(entry.light, distance);
          if (attenuation <= 0) break;
          const scale = entry.intensity * diffuse * attenuation;
          let contributionR = baseR * (entry.r * scale);
          let contributionG = baseG * (entry.g * scale);
          let contributionB = baseB * (entry.b * scale);
          if (entry.kind === "spot") {
            contributionR *= cone;
            contributionG *= cone;
            contributionB *= cone;
          }
          lightingR += contributionR;
          lightingG += contributionG;
          lightingB += contributionB;
          break;
        }
        case "hemisphere": {
          const hemi = clamp01((safeNormal.y * 0.5) + 0.5);
          const lightR = (entry.r * hemi + entry.dirX * (1 - hemi)) * entry.intensity;
          const lightG = (entry.g * hemi + entry.dirY * (1 - hemi)) * entry.intensity;
          const lightB = (entry.b * hemi + entry.dirZ * (1 - hemi)) * entry.intensity;
          lightingR += baseR * lightR;
          lightingG += baseG * lightG;
          lightingB += baseB * lightB;
          break;
        }
        default:
          break;
      }
    }
    const litR = baseR * prepared.emissive + lightingR * prepared.exposure + baseR * 0.06;
    const litG = baseG * prepared.emissive + lightingG * prepared.exposure + baseG * 0.06;
    const litB = baseB * prepared.emissive + lightingB * prepared.exposure + baseB * 0.06;
    return [clamp01(litR), clamp01(litG), clamp01(litB), prepared.baseA];
  }

  function sceneObjectWorldNormal(object, point, timeSeconds) {
    const normal = sceneObjectLocalNormal(object, point);
    return sceneNormalizePoint(sceneObjectTransformNormal(object, normal, timeSeconds));
  }

  function sceneObjectLocalNormal(object, point) {
    const safePoint = point && typeof point === "object" ? point : { x: 0, y: 0, z: 0 };
    switch (object && object.kind) {
      case "lines":
        return sceneBoxNormal(object, safePoint);
      case "plane":
        return { x: 0, y: 1, z: 0 };
      case "sphere":
        return sceneNormalizePoint(safePoint);
      case "pyramid":
        return scenePyramidNormal(object, safePoint);
      default:
        return sceneBoxNormal(object, safePoint);
    }
  }

  function scenePyramidNormal(object, point) {
    const width = Math.max(sceneNumber(object && object.width, object && object.size) / 2, 0.0001);
    const height = Math.max(sceneNumber(object && object.height, object && object.size) / 2, 0.0001);
    const depth = Math.max(sceneNumber(object && object.depth, object && object.size) / 2, 0.0001);
    return sceneNormalizePoint({
      x: sceneNumber(point && point.x, 0) / width,
      y: (sceneNumber(point && point.y, 0) / height) + 0.35,
      z: sceneNumber(point && point.z, 0) / depth,
    });
  }

  function sceneBoxNormal(object, point) {
    const width = Math.max(sceneNumber(object && object.width, object && object.size) / 2, 0.0001);
    const height = Math.max(sceneNumber(object && object.height, object && object.size) / 2, 0.0001);
    const depth = Math.max(sceneNumber(object && object.depth, object && object.size) / 2, 0.0001);
    const x = sceneNumber(point && point.x, 0);
    const y = sceneNumber(point && point.y, 0);
    const z = sceneNumber(point && point.z, 0);
    const ax = Math.abs(x / width);
    const ay = Math.abs(y / height);
    const az = Math.abs(z / depth);
    if (ax >= ay && ax >= az) {
      return { x: Math.sign(x) || 1, y: 0, z: 0 };
    }
    if (ay >= az) {
      return { x: 0, y: Math.sign(y) || 1, z: 0 };
    }
    return { x: 0, y: 0, z: Math.sign(z) || 1 };
  }

  function scenePointLightAttenuation(light, distance) {
    const range = Math.max(0, sceneNumber(light && light.range, 0));
    // Canvas2D keeps its own softer falloff for a light without a Decay.
    const decay = light && light.decaySet ? Math.max(0, sceneNumber(light.decay, 1.35)) : 1.35;
    if (range > 0) {
      return distance < range ? Math.pow(1 - (distance / range), decay) : 0;
    }
    // Below 0.001 is scene.Zero: no falloff at all.
    return decay < 0.001 ? 1 : 1 / (1 + Math.pow(distance * 0.35, Math.max(decay, 1)));
  }
