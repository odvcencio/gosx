  // Crowd batch records. Ships in bootstrap-feature-scene3d-crowd.js, which model
  // hydration loads before it creates the first crowd agent.

  // ---- Crowd batch records ------------------------------------------------
  //
  // A hydrated InstancedGLB crowd holds one render object per agent per
  // primitive. Walking those objects, building a 30-field record for each and
  // hashing each record's matrix made the cost of every frame grow with the
  // agent count. sceneCrowdBatchPartition takes the agents out of the
  // per-object walk and sorts them into groups: one batch id, one shared
  // primitive and one set of draw flags. sceneAppendCrowdBatchRecords then
  // emits ONE meshObjects record per group.
  //
  // A group outlives the bundle. For each slot it remembers the identities that
  // decide what the renderer must upload: the agent's pose record, matrix,
  // motion record and pose revision (_crowdSkin.rev). A frame that finds every
  // slot unchanged leaves group.revision alone, so the renderer keeps its
  // packed streams and the planner sees the same record. Any difference bumps
  // group.revision once; the renderer repacks a batch when its packed revision
  // differs from the record's.
  //
  // Writers that change an agent's pose rows in place must bump
  // _crowdSkin.rev. Motion writers set _crowdMotion.dirty, which the renderer
  // clears after it uploads the record. Any writer that changes, in place, a
  // field the partition reads (matrix, motion record, pose rows, tint) also
  // calls sceneCrowdBatchTouch(object); see "Partition reuse". An agent's
  // visibility, selection and draw flags change by replacing it in its table.
  //
  // Two record fields carry batch-level knowledge to the renderer.
  // crowdDirtyRanges is a flat list of [start, end) slot pairs naming the
  // agents whose motion record changed in the revision the record carries.
  // The renderer may copy only those slots, but only if it last packed
  // revision crowdDirtyBase; any other renderer, or null, means "everything
  // may have changed". crowdParentMatrix is a matrix applied once to the
  // whole batch (see the parent section below); null means no batch
  // transform.
  const sceneCrowdBatchGroups = new Map();
  const sceneCrowdBatchStaleBundles = 8;
  const sceneCrowdBatchIdentity = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  let sceneCrowdBatchSequence = 0;
  let sceneCrowdBatchEpoch = 0;
  let sceneCrowdBatchActive = [];

  // ---- Partition reuse ----------------------------------------------------
  //
  // Walking every agent each bundle to learn that almost none changed cost
  // about 3 ms per frame with 40,000 agents. A bundle reuses its scene's last
  // walk when all of these hold, and then re-walks only the groups whose agents
  // changed in place:
  //   - the object list holds the same objects in the same order (one identity
  //     test per entry), except that an entry that held a non-agent may now
  //     hold a different non-agent (a patched object); the reuse then follows
  //     the new object without visiting an agent. Transforms that keep identity
  //     pass (quality groups, cached hierarchy views); a named material wraps
  //     each object that uses it anew every bundle, so a scene with one walks
  //     in full, as before;
  //   - no other walk entered the groups since (groups are shared by key);
  //   - every in-place change since went through sceneCrowdBatchTouch.
  // A touch on an agent that holds no slot (hidden, or on its own record) is
  // untracked and makes the next bundle walk in full. A group holding an agent
  // whose pose record the hierarchy derives each bundle (skin.derived) is
  // re-walked every bundle.
  const sceneCrowdBatchLast = new WeakMap();

  // sceneObjectModelMatrix returns parentMatrix itself, with no per-agent
  // arithmetic, exactly when an agent is a plain hydrated crowd member. Batch
  // only those agents: the renderer reads the same matrix.
  function sceneCrowdMatrixPlain(object, parent) {
    return parent instanceof Float32Array && parent.length === 16 &&
      parent[3] === 0 && parent[7] === 0 && parent[11] === 0 && parent[15] === 1 &&
      object.x === 0 && object.y === 0 && object.z === 0 &&
      object.rotationX === 0 && object.rotationY === 0 && object.rotationZ === 0 &&
      !object.spinX && !object.spinY && !object.spinZ &&
      !object.shiftX && !object.shiftY && !object.shiftZ &&
      sceneNumber(object.scaleX, 1) === 1 && sceneNumber(object.scaleY, 1) === 1 &&
      sceneNumber(object.scaleZ, 1) === 1;
  }

  // The batch record carries one appearance. InstancedGLB agents of a batch
  // share theirs, so this only keeps a hand-built agent that differs from its
  // batch off the shared record.
  const sceneCrowdBatchAppearanceKeys = ["material", "materialKind", "color", "texture", "opacity", "emissive",
    "roughness", "metalness", "ior", "alphaCutoff", "specularIntensity", "specularColor", "blendMode", "renderPass"];

  function sceneCrowdBatchSameAppearance(first, object) {
    for (let i = 0; i < sceneCrowdBatchAppearanceKeys.length; i += 1) {
      const a = first[sceneCrowdBatchAppearanceKeys[i]], b = object[sceneCrowdBatchAppearanceKeys[i]];
      if (a === b) continue;
      // Each agent is normalized on its own, so a color array is a fresh copy.
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      const length = a.length;
      for (let j = 0; j < length; j += 1) {
        if (j in a && a[j] !== b[j]) return false;
      }
    }
    return true;
  }

  function sceneCrowdBatchGroupMatches(group, object, skin, vertices, mode) {
    return group.vertices === vertices && group.batchID === skin.batchID && group.mode === mode &&
      group.parentNode === (skin.parent || "") &&
      group.cast === (object.castShadow === true) && group.recv === (object.receiveShadow === true) &&
      group.plan === (object.planarReflection !== false) &&
      group.dbl === (object.doubleSided === true) && group.depthWrite === object.depthWrite;
  }

  function sceneCrowdBatchGroup(object, skin, vertices, mode) {
    const cast = object.castShadow === true, recv = object.receiveShadow === true, dbl = object.doubleSided === true, plan = object.planarReflection !== false;
    const key = skin.batchID + "|" + mode + (cast ? "c" : "-") + (recv ? "r" : "-") + (dbl ? "d" : "-") + (plan ? "p" : "-") +
      ":" + String(object.depthWrite) + "@" + (skin.parent || "");
    let list = sceneCrowdBatchGroups.get(key);
    if (!list) {
      list = [];
      sceneCrowdBatchGroups.set(key, list);
    }
    for (let i = 0; i < list.length; i += 1) {
      if (list[i].vertices === vertices) return list[i];
    }
    const group = {
      key, id: "crowd-batch-" + (++sceneCrowdBatchSequence), alive: true,
      batchID: skin.batchID, vertices, mode, cast, recv, dbl, plan, depthWrite: object.depthWrite,
      parentNode: skin.parent || "", parentMatrix: null, parentSeen: false, time: 0,
      localBounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 },
      epoch: 0, n: 0, count: 0, revision: 0, shape: 0, changed: false, reshaped: false,
      dirty: [], dirtyEpoch: 0, dirtyFull: true,
      objects: [], skins: [], matrices: [], motions: [], revs: [],
      transforms: null, poses: null,
      // Per-agent tints (linear RGBA, 4 floats per slot) or null when no agent has one.
      // tintRefs holds each slot's skin.tint to spot a recolour; colorGen advances on a repack.
      tintRefs: [], colors: null, colorsDirty: false, colorGen: 0,
      bounds: { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0 },
      record: null,
    };
    list.push(group);
    return group;
  }

  function sceneCrowdBatchRefreshBounds(group) {
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    const count = group.count;
    if (group.mode === 1) {
      for (let i = 0; i < count; i += 1) {
        const b = group.motions[i].bounds;
        if (b.minX < minX) minX = b.minX;
        if (b.minY < minY) minY = b.minY;
        if (b.minZ < minZ) minZ = b.minZ;
        if (b.maxX > maxX) maxX = b.maxX;
        if (b.maxY > maxY) maxY = b.maxY;
        if (b.maxZ > maxZ) maxZ = b.maxZ;
      }
    } else {
      for (let i = 0; i < count; i += 1) {
        const b = group.skins[i].bounds, m = group.matrices[i];
        if (!b || !m) continue;
        const x = (b.minX + b.maxX) * .5, y = (b.minY + b.maxY) * .5, z = (b.minZ + b.maxZ) * .5;
        const ex = (b.maxX - b.minX) * .5, ey = (b.maxY - b.minY) * .5, ez = (b.maxZ - b.minZ) * .5;
        const wx = m[0] * x + m[4] * y + m[8] * z + m[12];
        const wy = m[1] * x + m[5] * y + m[9] * z + m[13];
        const wz = m[2] * x + m[6] * y + m[10] * z + m[14];
        const rx = Math.abs(m[0]) * ex + Math.abs(m[4]) * ey + Math.abs(m[8]) * ez;
        const ry = Math.abs(m[1]) * ex + Math.abs(m[5]) * ey + Math.abs(m[9]) * ez;
        const rz = Math.abs(m[2]) * ex + Math.abs(m[6]) * ey + Math.abs(m[10]) * ez;
        if (wx - rx < minX) minX = wx - rx;
        if (wy - ry < minY) minY = wy - ry;
        if (wz - rz < minZ) minZ = wz - rz;
        if (wx + rx > maxX) maxX = wx + rx;
        if (wy + ry > maxY) maxY = wy + ry;
        if (wz + rz > maxZ) maxZ = wz + rz;
      }
    }
    const out = group.localBounds;
    if (Number.isFinite(minX + minY + minZ + maxX + maxY + maxZ) && minX <= maxX && minY <= maxY && minZ <= maxZ) {
      out.minX = minX; out.minY = minY; out.minZ = minZ; out.maxX = maxX; out.maxY = maxY; out.maxZ = maxZ;
    } else {
      out.minX = out.minY = out.minZ = out.maxX = out.maxY = out.maxZ = 0;
    }
  }

  // Pose-mode batches hand the renderer ready-made transform (16 floats per
  // agent) and pose-row (3 floats per agent) streams, which it uploads as
  // they are. Motion-mode batches pack their per-agent motion records in the
  // renderer, which owns their dirty flags.
  function sceneCrowdBatchPack(group) {
    const count = group.count;
    if (!group.transforms || group.transforms.length !== count * 16) {
      group.transforms = new Float32Array(count * 16);
      group.poses = new Float32Array(count * 3);
    }
    for (let i = 0; i < count; i += 1) {
      group.transforms.set(group.matrices[i], i * 16);
      group.poses.set(group.skins[i].rows, i * 3);
    }
  }

  // Packs each agent's tint (4 floats per slot, linear RGBA) into group.colors, or
  // clears it when no agent has one. colorGen tells the renderers to upload again.
  function sceneCrowdBatchPackColors(group) {
    const count = group.n;
    let any = false;
    for (let i = 0; i < count; i += 1) {
      if (group.tintRefs[i]) { any = true; break; }
    }
    if (!any) {
      if (group.colors !== null) { group.colors = null; group.colorGen += 1; }
      return;
    }
    if (!group.colors || group.colors.length !== count * 4) group.colors = new Float32Array(count * 4);
    const out = group.colors;
    for (let i = 0; i < count; i += 1) {
      const tint = group.tintRefs[i];
      if (tint) out.set(tint, i * 4);
      else { out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = out[i * 4 + 3] = 1; }
    }
    group.colorGen += 1;
  }

  // An agent that left its crowd batch still draws on the crowd shader, as a batch
  // of its own; its tint comes from its own skin record.
  function scenePrepareCrowdColors(batch) {
    const objects = batch.objects;
    let any = false;
    for (let i = 0; i < batch.count; i++) {
      const skin = objects[i]._crowdSkin;
      if (skin && skin.tint) { any = true; break; }
    }
    if (!any) { batch.colors = null; return; }
    const need = batch.count * 4;
    let colors = batch.colors;
    let changed = false;
    if (!colors || colors.length !== need) { colors = batch.colors = new Float32Array(need); changed = true; }
    for (let i = 0; i < batch.count; i++) {
      const skin = objects[i]._crowdSkin, tint = skin && skin.tint;
      for (let k = 0; k < 4; k++) {
        const value = tint ? tint[k] : 1;
        if (colors[i * 4 + k] !== value) { colors[i * 4 + k] = value; changed = true; }
      }
    }
    if (changed) batch._colorGeneration = (batch._colorGeneration | 0) + 1;
  }

  // Pose commits preserve tint identity so animation never invalidates colors.
  function sceneCommitCrowdPoseUpdates(updates) {
    for (const update of updates) {
      const skin = update.object._crowdSkin;
      skin.rows.set(update.rows);
      skin.rev += 1;
      sceneCrowdBatchTouch(update.object);
      const tint = update.tint, held = skin.tint;
      if (tint !== held && !(tint && held && tint[0] === held[0] && tint[1] === held[1] && tint[2] === held[2] && tint[3] === held[3])) skin.tint = tint;
    }
  }

  // var, not let: tests run this section on its own and again with the whole file in one context.
  var sceneCrowdBatchUntracked = 0;

  // sceneCrowdBatchTouch marks the group of an agent whose matrix, motion
  // record, pose rows or tint a writer has just changed in place (see
  // "Partition reuse"). A touch on an agent that holds no slot is untracked.
  function sceneCrowdBatchTouch(object) {
    const skin = object && object._crowdSkin;
    if (!skin) return;
    const group = skin.group;
    if (group && group.alive === true && group.objects[skin.slot] === object) group.touched = true;
    else sceneCrowdBatchUntracked += 1;
  }

  // ---- Batch parent ------------------------------------------------------
  //
  // A group whose agents were declared with a parentNode draws with that
  // node's world matrix applied once on top of every agent's own transform, so
  // a crowd on a ship costs one matrix per frame while the ship moves. The node
  // is any non-crowd object whose id is the node id or starts with "<id>/": the
  // hydrated parts of a Model, a Vessel's hull and rigging, a plain object.
  // The matrix is the object's own model matrix, so a pose computed in JS (the
  // vessel writes its pose into parentMatrix every frame) is followed without
  // any message. While no such object exists the group draws in world space.
  // Only InstancedGLB agents carry a parent, and they share one appearance and
  // a plain matrix, so a parented agent has no reason to leave its batch. The
  // one exception is selection (see the partition): it keeps the agent in the
  // batch and drops its outline. A hand-built agent that differs from its batch
  // still draws on its own record, in world space.
  // group.localBounds holds the agents' union in the parent's space and
  // group.bounds the world-space box the renderer culls and sorts with.
  //
  // A crowd batch id may itself sit under the node's id ("ship/riders" on node
  // "ship"), so its own agents match the node's prefix. The search skips every
  // crowd agent and everything under the searching batch's own id, and an
  // object with exactly the node's id wins over a part.
  // Returns true when the world matrix or its presence changed.
  function sceneCrowdBatchSetParent(group, matrix) {
    if (!matrix || matrix.length < 16) {
      if (group.parentMatrix === null) return false;
      group.parentMatrix = null;
      return true;
    }
    let changed = false;
    let target = group.parentMatrix;
    if (target === null) {
      target = group.parentMatrix = new Float32Array(16);
      changed = true;
    }
    for (let i = 0; i < 16; i += 1) {
      const value = matrix[i];
      if (target[i] !== value) {
        target[i] = value;
        changed = true;
      }
    }
    return changed;
  }

  // Copies the agents' union into group.bounds, through the parent when there is one.
  function sceneCrowdBatchWorldBounds(group) {
    const out = group.bounds, local = group.localBounds;
    const world = group.parentMatrix ? sceneTransformMeshBounds(local, group.parentMatrix) : local;
    const b = world || local;
    out.minX = b.minX; out.minY = b.minY; out.minZ = b.minZ;
    out.maxX = b.maxX; out.maxY = b.maxY; out.maxZ = b.maxZ;
  }

  // sceneCrowdBatchMark records that the agent in `slot` changed this bundle.
  // Slots arrive in ascending order within a bundle, so a run of neighbours
  // extends the last range. Past 64 ranges the last one stretches to cover the
  // gap; copying a clean slot again is harmless.
  function sceneCrowdBatchMark(group, slot, epoch) {
    const ranges = group.dirty;
    if (group.dirtyEpoch !== epoch) {
      group.dirtyEpoch = epoch;
      ranges.length = 0;
    }
    const n = ranges.length;
    if (n !== 0 && (ranges[n - 1] === slot || n >= 128)) ranges[n - 1] = slot + 1;
    else ranges.push(slot, slot + 1);
  }

  // sceneCrowdBatchResize keeps a group's first n slots.
  function sceneCrowdBatchResize(group, n) {
    group.objects.length = group.skins.length = group.motions.length = group.matrices.length =
      group.revs.length = group.tintRefs.length = n;
  }

  function sceneCrowdBatchEnter(group, epoch, active) {
    group.epoch = epoch;
    group.n = 0;
    group.changed = false;
    group.reshaped = false;
    group.derived = false;
    active.push(group);
  }

  // sceneCrowdBatchWalk sorts the agents of list into the groups entered at
  // epoch (appending each newly entered group to active) and returns the
  // objects that are not batched agents, or null when list holds no agent.
  function sceneCrowdBatchWalk(list, epoch, active) {
    let rest = null;
    let cur = null;
    for (let i = 0; i < list.length; i += 1) {
      const object = list[i];
      const skin = object && object._crowdSkin;
      // Common case: the same agent object in the slot it held last frame.
      // Only fields that change in place (visibility, selection, the
      // matrix, the motion record, the pose revision) are re-read; the draw
      // flags and geometry were checked when the agent took its slot.
      const known = skin && skin.group;
      if (known && known.alive === true) {
        if (known.epoch !== epoch) sceneCrowdBatchEnter(known, epoch, active);
        const slot = known.n;
        const knownMotion = object._crowdMotion || null;
        if (slot < known.count && known.objects[slot] === object && known.motions[slot] === knownMotion &&
            known.matrices[slot] === object.parentMatrix && object.visible !== false &&
            (object.selected !== true || Boolean(skin.parent)) && !object._modelHidden) {
          if (!rest) rest = list.slice(0, i);
          if (known.tintRefs[slot] !== (skin.tint || null)) {
            known.tintRefs[slot] = skin.tint || null;
            known.colorsDirty = true;
          }
          if (known.revs[slot] !== skin.rev) {
            known.revs[slot] = skin.rev;
            known.changed = true;
            sceneCrowdBatchMark(known, slot, epoch);
          } else if (knownMotion !== null && knownMotion.dirty === true) {
            known.changed = true;
            sceneCrowdBatchMark(known, slot, epoch);
          }
          if (skin.derived === true) known.derived = true;
          known.n = slot + 1;
          continue;
        }
      }
      const vertices = skin && object.vertices;
      // A selected agent normally leaves its batch to draw an outline on its own
      // record. A parented agent stays: that record would sit in world space,
      // away from the node the agent rides, so it draws without the outline.
      if (!skin || typeof skin.batchID !== "string" || !vertices ||
          object.selected === true && !skin.parent || object.skin || object.lodGroup) {
        if (rest) rest.push(object);
        continue;
      }
      if (!rest) rest = list.slice(0, i);
      // An invisible agent never produced a record.
      if (object.visible === false || object._modelHidden) continue;
      const motion = object._crowdMotion || null;
      const mode = motion ? 1 : 0;
      let group = cur;
      if (!group || !sceneCrowdBatchGroupMatches(group, object, skin, vertices, mode)) {
        group = skin.group;
        if (!group || group.alive !== true || !sceneCrowdBatchGroupMatches(group, object, skin, vertices, mode)) {
          group = sceneCrowdBatchGroup(object, skin, vertices, mode);
        }
        if (group.epoch !== epoch) sceneCrowdBatchEnter(group, epoch, active);
        cur = group;
      }
      skin.group = group;
      const parent = object.parentMatrix;
      const slot = group.n;
      if (slot < group.count && group.skins[slot] === skin && group.motions[slot] === motion &&
          group.matrices[slot] === parent) {
        if (group.revs[slot] !== skin.rev) {
          group.revs[slot] = skin.rev;
          group.changed = true;
          sceneCrowdBatchMark(group, slot, epoch);
        } else if (motion !== null && motion.dirty === true) {
          group.changed = true;
          sceneCrowdBatchMark(group, slot, epoch);
        }
      } else {
        if (mode === 0 && !sceneCrowdMatrixPlain(object, parent) ||
            slot > 0 && !sceneCrowdBatchSameAppearance(group.objects[0], object)) {
          rest.push(object);
          continue;
        }
        group.skins[slot] = skin;
        group.motions[slot] = motion;
        group.matrices[slot] = parent;
        group.revs[slot] = skin.rev;
        group.changed = true;
        group.reshaped = true;
      }
      if (group.tintRefs[slot] !== (skin.tint || null)) {
        group.tintRefs[slot] = skin.tint || null;
        group.colorsDirty = true;
      }
      group.objects[slot] = object;
      skin.slot = slot;
      if (skin.derived === true) group.derived = true;
      group.n = slot + 1;
    }
    return rest;
  }

  // sceneCrowdBatchReuse enters the groups of last, the scene's previous walk,
  // at epoch and re-walks the agents of each group that was touched or holds a
  // derived agent. It returns { rest } with the previous walk's other objects,
  // or null when the list must be walked in full: a condition of "Partition
  // reuse" fails, or a re-walked agent left its slot or group. The re-walked
  // groups are then emptied, so the full walk, at a new epoch, rebuilds them.
  function sceneCrowdBatchReuse(last, list, table, epoch, active) {
    const held = last.list, groups = last.groups;
    if (last.untracked !== sceneCrowdBatchUntracked || held.length !== list.length) return null;
    // A scene write replaces a record with a new one, so every object that a
    // write touched shows up here as a different identity; the revision stamp
    // of the table adds nothing the walk below does not check. A frame that
    // patches a few ordinary objects (a moving player, a flag) therefore
    // keeps the crowd's walk: only an entry that held a non-agent and still
    // holds a non-agent may change. Anything else, an agent that left or
    // arrived, walks in full.
    let swapped = false;
    const mask = last.restMask;
    for (let i = 0; i < list.length; i += 1) {
      const object = list[i];
      if (held[i] === object) continue;
      if (!mask || mask[i] !== 1 || object && object._crowdSkin) return null;
      swapped = true;
    }
    const again = [];
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i];
      if (group.alive !== true || group.epoch !== last.epoch) return null;
      group.again = group.touched === true || group.derived === true;
      if (group.again) again.push(group);
    }
    for (let i = 0; i < groups.length; i += 1) {
      sceneCrowdBatchEnter(groups[i], epoch, active);
      if (!groups[i].again) groups[i].n = groups[i].count;
    }
    if (again.length) {
      const agents = [];
      for (let i = 0; i < again.length; i += 1) {
        for (let slot = 0; slot < again[i].count; slot += 1) agents.push(again[i].objects[slot]);
      }
      const strays = sceneCrowdBatchWalk(agents, epoch, active);
      let kept = !(strays && strays.length) && active.length === groups.length;
      for (let i = 0; kept && i < again.length; i += 1) kept = again[i].n === again[i].count;
      if (!kept) {
        for (let i = 0; i < again.length; i += 1) {
          again[i].count = 0;
          sceneCrowdBatchResize(again[i], 0);
        }
        active.length = 0;
        return null;
      }
    }
    last.epoch = epoch;
    last.revision = table.revision;
    if (swapped) {
      // Follow the new objects: the previous walk's rest, in list order.
      const rest = [];
      for (let i = 0; i < list.length; i += 1) if (mask[i] === 1) rest.push(list[i]);
      for (let i = 0; i < list.length; i += 1) held[i] = list[i];
      last.rest = rest;
    }
    return { rest: last.rest ? last.rest.slice() : null };
  }

  // sceneCrowdBatchRestMask flags the entries of list that the walk left in
  // rest, which is a subsequence of list in the same order.
  function sceneCrowdBatchRestMask(list, rest) {
    if (!rest) return null;
    const mask = new Uint8Array(list.length);
    let next = 0;
    for (let i = 0; i < list.length && next < rest.length; i += 1) {
      if (list[i] === rest[next]) {
        mask[i] = 1;
        next += 1;
      }
    }
    return next === rest.length ? mask : null;
  }

  // sceneCrowdBatchPartition returns the objects that are NOT batched crowd
  // agents. When the scene has no crowd agent it returns its input unchanged.
  // table is the scene state's object table; without one every bundle walks.
  function sceneCrowdBatchPartition(bundle, objects, timeSeconds, hierarchy, table) {
    const list = Array.isArray(objects) ? objects : [];
    const tracked = table && typeof table.revision === "number" ? table : null;
    const last = tracked ? sceneCrowdBatchLast.get(tracked) : null;
    let epoch = ++sceneCrowdBatchEpoch;
    const active = sceneCrowdBatchActive = [];
    const reused = last ? sceneCrowdBatchReuse(last, list, tracked, epoch, active) : null;
    // A failed reuse may have entered groups at this epoch; walk at a new one.
    if (last && !reused) epoch = ++sceneCrowdBatchEpoch;
    const rest = reused ? reused.rest : sceneCrowdBatchWalk(list, epoch, active);
    for (let i = 0; i < active.length; i += 1) {
      const group = active[i];
      group.touched = false;
      group.time = timeSeconds;
      // A parented group follows its node every bundle, even when no agent changed.
      let parentMoved = false;
      if (group.parentNode !== "") {
        const retained = hierarchy && hierarchy.get(group.parentNode);
        const node = retained ? null : sceneCrowdBatchParentObject(rest, group.parentNode, group.batchID);
        parentMoved = sceneCrowdBatchSetParent(group, retained || (node ? sceneObjectModelMatrix(node, timeSeconds) : null));
        group.cut = node && node.cutawayCrowd || null; // vessel cutaway: Float32Array(8) clip planes (see vessel-cutaway)
      }
      if (group.n !== group.count) {
        group.changed = true;
        group.reshaped = true;
        group.count = group.n;
        sceneCrowdBatchResize(group, group.n);
        group.colorsDirty = true;
      }
      if (group.colorsDirty || group.reshaped) {
        group.colorsDirty = false;
        sceneCrowdBatchPackColors(group);
      }
      if (parentMoved && !group.changed) sceneCrowdBatchWorldBounds(group);
      if (group.changed && group.count > 0) {
        group.revision += 1;
        // Slot ranges describe this revision only when no agent joined, left
        // or moved slot and the batch draws from motion records.
        group.dirtyFull = group.reshaped || group.mode !== 1 || group.dirtyEpoch !== epoch;
        sceneCrowdBatchRefreshBounds(group);
        sceneCrowdBatchWorldBounds(group);
        if (group.mode === 0) sceneCrowdBatchPack(group);
      }
      if (group.reshaped) group.shape += 1;
      group.changed = false;
      group.reshaped = false;
    }
    // Copies: the caller owns the arrays it was given and gets back.
    if (tracked && !reused && active.length) {
      sceneCrowdBatchLast.set(tracked, { revision: tracked.revision, untracked: sceneCrowdBatchUntracked, epoch,
        list: list.slice(), rest: rest ? rest.slice() : null, restMask: sceneCrowdBatchRestMask(list, rest), groups: active.slice() });
    } else if (tracked && !reused) sceneCrowdBatchLast.delete(tracked);
    for (const [key, groups] of sceneCrowdBatchGroups) {
      for (let i = groups.length - 1; i >= 0; i -= 1) {
        if (epoch - groups[i].epoch > sceneCrowdBatchStaleBundles) {
          const stale = groups[i];
          stale.alive = false;
          sceneCrowdBatchResize(stale, 0);
          groups.splice(i, 1);
        }
      }
      if (!groups.length) sceneCrowdBatchGroups.delete(key);
    }
    return rest || list;
  }

  // Pointer picking sees the batch as its agents: one transient record per
  // agent, built only when a ray test asks for them.
  // A motion agent's matrix is its latest motion key, interpolated at the
  // bundle time. object.parentMatrix still holds the pose it was declared with.
  function sceneCrowdBatchMotionMatrix(record, time) {
    const tPrev = record[9], tNext = record[19];
    const t = Math.min(1, Math.max(0, tNext > tPrev ? (time - tPrev) / (tNext - tPrev) : 1));
    const lerp = (a, b) => record[a] + (record[b] - record[a]) * t;
    const angle = (a, b) => {
      let d = record[b] - record[a];
      d -= 6.283185307179586 * Math.floor((d + Math.PI) / 6.283185307179586);
      return record[a] + d * t;
    };
    const rx = angle(3, 13), ry = angle(4, 14), rz = angle(5, 15);
    const sx = lerp(6, 16), sy = lerp(7, 17), sz = lerp(8, 18);
    const cx = Math.cos(rx), cy = Math.cos(ry), cz = Math.cos(rz), ex = Math.sin(rx), ey = Math.sin(ry), ez = Math.sin(rz);
    return new Float32Array([
      cy * cz * sx, cy * ez * sx, -ey * sx, 0,
      (ex * ey * cz - cx * ez) * sy, (ex * ey * ez + cx * cz) * sy, ex * cy * sy, 0,
      (cx * ey * cz + ex * ez) * sz, (cx * ey * ez - ex * cz) * sz, cx * cy * sz, 0,
      lerp(0, 10), lerp(1, 11), lerp(2, 12), 1,
    ]);
  }

  // Pointer picking sees the batch as its agents: one transient record per
  // agent, built only when a ray test asks for them. Agents sit in the parent's
  // space, so a parented group tests them through the parent's world matrix.
  function sceneCrowdBatchPickRecords(group) {
    const records = [];
    const parent = group.parentMatrix;
    for (let i = 0; i < group.count; i += 1) {
      const object = group.objects[i];
      const motion = group.motions[i];
      let matrix = motion ? sceneCrowdBatchMotionMatrix(motion.record, group.time) :
        (group.matrices[i] instanceof Float32Array ? group.matrices[i] : sceneObjectModelMatrix(object, 0));
      let bounds = motion ? motion.bounds : sceneTransformMeshBounds(group.skins[i].bounds, matrix);
      if (parent) {
        matrix = sceneMat4Multiply(parent, matrix);
        bounds = sceneTransformMeshBounds(bounds, parent);
      }
      records.push({
        id: object.id, kind: object.kind,
        pickable: typeof object.pickable === "boolean" ? object.pickable : undefined,
        bounds, vertices: group.vertices, directVertices: true, modelMatrix: matrix,
        vertexOffset: 0, vertexCount: group.vertices.count, viewCulled: false,
      });
    }
    return records;
  }

  function sceneAppendCrowdBatchRecords(bundle, materialLookup, camera, width, height, lights, environment, timeSeconds) {
    const active = sceneCrowdBatchActive;
    sceneCrowdBatchActive = [];
    for (let index = 0; index < active.length; index += 1) {
      const group = active[index];
      const count = group.count;
      if (!count) continue;
      const first = group.objects[0];
      const material = sceneObjectMaterialProfile(first);
      if (sceneMeshObjectEffectivelyInvisible(first, material)) continue;
      const renderPass = sceneWorldObjectRenderPass(first, material);
      if (renderPass !== "opaque") {
        // Blended agents sort back to front, one record each.
        for (let i = 0; i < count; i += 1) {
          appendSceneObjectToBundle(bundle, materialLookup, camera, width, height, group.objects[i], lights, environment, timeSeconds);
        }
        continue;
      }
      const materialIndex = sceneBundleMaterialIndex(bundle, materialLookup, material);
      const depth = sceneBoundsDepthMetrics(group.bounds, camera, group);
      const vertices = group.vertices;
      const motion = group.mode === 1;
      let record = group.record;
      if (!record) {
        record = group.record = {
          id: group.id, kind: first.kind, retainedGeometry: true, directVertices: true, static: false,
          skin: null, viewCulled: false, resourceOwner: group, geometryRevision: 0,
          vertexOffset: 0, bounds: group.bounds, vertices,
          _crowdBatch: true,
          // crowdParentMatrix: batch-level parent transform, null for none.
          // crowdDirtyRanges: changed slot ranges, null for "all slots".
          crowdParentMatrix: null, crowdDirtyRanges: null, crowdDirtyBase: -1,
          crowdPickRecords: function() { return sceneCrowdBatchPickRecords(group); },
        };
      }
      record.materialIndex = materialIndex;
      record.renderPass = "opaque";
      record._renderPassDerived = first._renderPassDerived === true;
      record.pickable = typeof first.pickable === "boolean" ? first.pickable : undefined;
      record.castShadow = group.cast;
      record.receiveShadow = group.recv;
      record.planarReflection = group.plan;
      record.doubleSided = group.dbl;
      record.depthWrite = group.depthWrite;
      record.depthNear = depth.near;
      record.depthFar = depth.far;
      record.depthCenter = depth.center;
      record.vertexCount = vertices.count;
      record.modelMatrix = group.matrices[0] instanceof Float32Array ? group.matrices[0] : sceneCrowdBatchIdentity;
      record.instanceMatrices = group.matrices;
      record.instanceCount = count;
      record.crowdMembers = group.objects;
      record.crowdRevision = group.revision;
      record.crowdShape = group.shape;
      record.crowdTransforms = group.transforms;
      record.crowdPoses = group.poses;
      // Per-agent tints: linear RGBA per slot, null when none. crowdColorGen changes when they do.
      record.crowdColors = group.colors;
      record.crowdColorGen = group.colorGen;
      record.crowdMotion = motion;
      record.crowdParentMatrix = group.parentMatrix;
      record.crowdCut = group.cut || null;
      record.crowdDirtyRanges = group.dirtyFull ? null : group.dirty;
      record.crowdDirtyBase = group.revision - 1;
      record.crowdAtlas = motion ? first._crowdMotion.atlas : first._crowdSkin.atlas;
      record.crowdClipTable = motion ? first._crowdMotion.clipTable : null;
      sceneStampRetainedMeshCSSInput(record, group);
      bundle.meshObjects.push(record);
      bundle.retainedMeshObjectCount += count;
      bundle.retainedMeshVertexCount += vertices.count * count;
      bundle.retainedGeometryTelemetry.eligible += count;
      bundle.retainedGeometryTelemetry.retained += count;
    }
  }
