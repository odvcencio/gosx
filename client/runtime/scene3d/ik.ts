  // ik.ts — inverse kinematics for the animation graph chunk: analytic
  // two-bone chains (legs, arms) with pole vectors, foot placement against
  // game-supplied ground with pelvis drop, and look-at / aim chains.
  //
  // The solver works on the evaluator's posed skeleton (animation-graph.ts):
  // world matrices are current, rotations change in local space, and only
  // the moved subtree's world matrices are recomputed. A world-space rotation
  // R applied to node n with parent world rotation P becomes the local change
  // L' = P^-1 R P L. That identity assumes uniform scale on the parent chain,
  // which is exact for uniform scale; non-uniform parent scale is handled by
  // transforming the world rotation axis through the parent's linear matrix.

  const IK_EPS = 1e-6;
  // Foot and pelvis offsets ease toward their targets with this time
  // constant (seconds), so stepping onto a ledge does not pop.
  const IK_SMOOTH_SECONDS = 0.06;

  // Math.hypot is several times slower than a square root in V8.
  function ikLen3(x: number, y: number, z: number) { return Math.sqrt(x * x + y * y + z * z); }

  function ikCapsuleDistanceSq(px: number, py: number, pz: number) {
    const sx = ikCapsule[3] - ikCapsule[0], sy = ikCapsule[4] - ikCapsule[1], sz = ikCapsule[5] - ikCapsule[2];
    const lenSq = sx * sx + sy * sy + sz * sz;
    const t = lenSq > IK_EPS * IK_EPS ? Math.max(0, Math.min(1, ((px - ikCapsule[0]) * sx + (py - ikCapsule[1]) * sy + (pz - ikCapsule[2]) * sz) / lenSq)) : 0;
    ikCapsule[7] = px - (ikCapsule[0] + sx * t);
    ikCapsule[8] = py - (ikCapsule[1] + sy * t);
    ikCapsule[9] = pz - (ikCapsule[2] + sz * t);
    return ikCapsule[7] * ikCapsule[7] + ikCapsule[8] * ikCapsule[8] + ikCapsule[9] * ikCapsule[9];
  }

  const ikV = new Float64Array(16);
  const ikQ = new Float64Array(8);
  const ikP = new Float64Array(4);
  const ikTarget = new Float64Array(3);
  const ikCapsule = new Float64Array(10);
  const ikA = new Float64Array(16);
  const ikH = new Float64Array(4);
  const ikO = new Float64Array(4);

  function ikRotateVec(out: Float64Array, qx: number, qy: number, qz: number, qw: number, x: number, y: number, z: number) {
    const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
    out[0] = x + qw * tx + (qy * tz - qz * ty);
    out[1] = y + qw * ty + (qz * tx - qx * tz);
    out[2] = z + qw * tz + (qx * ty - qy * tx);
  }

  function ikWorldVectorToLocal(mat: ArrayLike<number>, base: number, x: number, y: number, z: number, out: Float64Array, o: number): boolean {
    const a00 = mat[base], a10 = mat[base + 1], a20 = mat[base + 2];
    const a01 = mat[base + 4], a11 = mat[base + 5], a21 = mat[base + 6];
    const a02 = mat[base + 8], a12 = mat[base + 9], a22 = mat[base + 10];
    const det = a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
    const scaleProduct = ikLen3(a00, a10, a20) * ikLen3(a01, a11, a21) * ikLen3(a02, a12, a22);
    if (!(scaleProduct > 0) || !Number.isFinite(scaleProduct) || !Number.isFinite(det) || Math.abs(det) <= IK_EPS * scaleProduct) return false;
    out[o] = ((a11 * a22 - a12 * a21) * x + (a02 * a21 - a01 * a22) * y + (a01 * a12 - a02 * a11) * z) / det;
    out[o + 1] = ((a12 * a20 - a10 * a22) * x + (a00 * a22 - a02 * a20) * y + (a02 * a10 - a00 * a12) * z) / det;
    out[o + 2] = ((a10 * a21 - a11 * a20) * x + (a01 * a20 - a00 * a21) * y + (a00 * a11 - a01 * a10) * z) / det;
    return true;
  }

  // World position of a node (translation column of its world matrix).
  function ikPos(m: any, node: number, out: Float64Array, o: number) {
    const w = m.world, b = node * 16;
    out[o] = w[b + 12]; out[o + 1] = w[b + 13]; out[o + 2] = w[b + 14];
  }

  // Rotation part of a 4x4 world matrix, scale removed, as a quaternion.
  function ikWorldRot(mat: ArrayLike<number>, base: number, out: Float64Array, o: number) {
    const sx = ikLen3(mat[base], mat[base + 1], mat[base + 2]) || 1;
    const sy = ikLen3(mat[base + 4], mat[base + 5], mat[base + 6]) || 1;
    const sz = ikLen3(mat[base + 8], mat[base + 9], mat[base + 10]) || 1;
    const m00 = mat[base] / sx, m10 = mat[base + 1] / sx, m20 = mat[base + 2] / sx;
    const m01 = mat[base + 4] / sy, m11 = mat[base + 5] / sy, m21 = mat[base + 6] / sy;
    const m02 = mat[base + 8] / sz, m12 = mat[base + 9] / sz, m22 = mat[base + 10] / sz;
    const trace = m00 + m11 + m22;
    let x, y, z, w;
    if (trace > 0) {
      const s = 0.5 / Math.sqrt(trace + 1);
      w = 0.25 / s; x = (m21 - m12) * s; y = (m02 - m20) * s; z = (m10 - m01) * s;
    } else if (m00 > m11 && m00 > m22) {
      const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
      w = (m21 - m12) / s; x = 0.25 * s; y = (m01 + m10) / s; z = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
      w = (m02 - m20) / s; x = (m01 + m10) / s; y = 0.25 * s; z = (m12 + m21) / s;
    } else {
      const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
      w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = 0.25 * s;
    }
    const len = Math.sqrt(x * x + y * y + z * z + w * w) || 1;
    out[o] = x / len; out[o + 1] = y / len; out[o + 2] = z / len; out[o + 3] = w / len;
  }

  // Rotation taking direction (ax, ay, az) toward (bx, by, bz) by weight
  // times the angle between them (exact, not nlerp, so limits and partial
  // weights hold for large angles), written to out[o..o+4).
  function ikFromTo(out: Float64Array, o: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, weight: number) {
    const la = ikLen3(ax, ay, az), lb = ikLen3(bx, by, bz);
    if (la < IK_EPS || lb < IK_EPS || !(weight > 0)) { out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1; return; }
    ax /= la; ay /= la; az /= la; bx /= lb; by /= lb; bz /= lb;
    let x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx;
    const d = ax * bx + ay * by + az * bz;
    let s = ikLen3(x, y, z);
    if (s < 1e-9) {
      if (d > 0) { out[o] = 0; out[o + 1] = 0; out[o + 2] = 0; out[o + 3] = 1; return; }
      // Opposite directions: any axis perpendicular to a.
      x = 0; y = -az; z = ay;
      if (ikLen3(y, z, 0) < IK_EPS) { x = az; y = 0; z = -ax; }
      s = ikLen3(x, y, z);
    }
    const half = 0.5 * weight * Math.atan2(ikLen3(ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx), d);
    const k = Math.sin(half) / s;
    out[o] = x * k; out[o + 1] = y * k; out[o + 2] = z * k; out[o + 3] = Math.cos(half);
  }

  // Map a world rotation axis to the parent's local basis. The inverse linear
  // map gives P^-1 for uniform scale and handles non-uniform parent scale.
  function ikRotateNode(m: any, node: number, R: Float64Array, ro: number) {
    const p = m.parent[node];
    const matrix = p >= 0 && m.reached[p] ? m.world : m.root;
    let x = R[ro], y = R[ro + 1], z = R[ro + 2], w = R[ro + 3];
    const sinHalf = ikLen3(x, y, z);
    if (!(sinHalf > IK_EPS) || !Number.isFinite(w)) return;
    x /= sinHalf; y /= sinHalf; z /= sinHalf;
    if (matrix) {
      const base = p >= 0 && m.reached[p] ? p * 16 : 0;
      if (!ikWorldVectorToLocal(matrix, base, x, y, z, ikV, 0)) return;
      const length = ikLen3(ikV[0], ikV[1], ikV[2]);
      if (!(length > IK_EPS)) return;
      x = ikV[0] / length; y = ikV[1] / length; z = ikV[2] / length;
    }
    const half = Math.atan2(sinHalf, w);
    const local = Math.sin(half);
    ikQ[4] = x * local; ikQ[5] = y * local; ikQ[6] = z * local; ikQ[7] = Math.cos(half);
    // L' = tmp * L
    agQuatMul(m.r, node * 4, ikQ, 4, m.r, node * 4);
    agNormalizeQuat(m.r, node * 4);
    m.flags[node] |= 2;
  }

  function ikRefresh(m: any, node: number) {
    const from = m.pos[node];
    if (from >= 0) agWorldRange(m, from, m.end[from], m.root);
  }

  // Solve a two-bone chain a -> b -> c toward target (tx, ty, tz). The end
  // position blends from its animated position by weight. The bend plane
  // contains the pole when given, else the animated mid joint. Out-of-reach
  // targets stretch the chain straight toward the target.
  function ikTwoBone(m: any, a: number, b: number, c: number, tx: number, ty: number, tz: number, pole: Float64Array | null, weight: number, clearance = 0, fadePole = false) {
    const v = ikV;
    ikPos(m, a, v, 0); ikPos(m, b, v, 3); ikPos(m, c, v, 6);
    // Zero-reach entries only run when the animated endpoint needs clearance.
    if (weight === 0 && (clearance <= 0 || ikCapsuleDistanceSq(v[6], v[7], v[8]) >= clearance * clearance)) return;
    const ax = v[0], ay = v[1], az = v[2];
    const l1 = ikLen3(v[3] - ax, v[4] - ay, v[5] - az), l2 = ikLen3(v[6] - v[3], v[7] - v[4], v[8] - v[5]);
    if (l1 < IK_EPS || l2 < IK_EPS) return;
    tx = v[6] + (tx - v[6]) * weight; ty = v[7] + (ty - v[7]) * weight; tz = v[8] + (tz - v[8]) * weight;
    let ux = tx - ax, uy = ty - ay, uz = tz - az;
    let d = ikLen3(ux, uy, uz);
    if (d < IK_EPS) return;
    ux /= d; uy /= d; uz /= d;
    const minD = Math.abs(l1 - l2) + 1e-4;
    d = Math.min(Math.max(d, minD), l1 + l2 - 1e-4);
    // Apply capsule clearance to the blended end position, not the raw target:
    // the chain only moves toward that interpolated endpoint by the requested weight.
    if (clearance > 0) {
      const radiusSq = clearance * clearance;
      const distSq = ikCapsuleDistanceSq(ax + ux * d, ay + uy * d, az + uz * d);
      if (distSq < radiusSq) {
        let projected = false;
        if (distSq > IK_EPS * IK_EPS) {
          const scale = clearance / Math.sqrt(distSq) - 1;
          const px = ux * d + ikCapsule[7] * scale, py = uy * d + ikCapsule[8] * scale, pz = uz * d + ikCapsule[9] * scale;
          const pd = ikLen3(px, py, pz);
          if (pd >= minD && pd <= l1 + l2 - 1e-4) {
            d = pd; ux = px / pd; uy = py / pd; uz = pz / pd;
            projected = true;
          } else if (pd > l1 + l2 - 1e-4) {
            // Near full reach, slide along the reach sphere instead of retracting sharply.
            const nx = ikCapsule[7], ny = ikCapsule[8], nz = ikCapsule[9];
            const nd = nx * ux + ny * uy + nz * uz;
            let tx = nx - nd * ux, ty = ny - nd * uy, tz = nz - nd * uz;
            const tl = ikLen3(tx, ty, tz);
            if (tl > IK_EPS) {
              tx /= tl; ty /= tl; tz /= tl;
              let outside = 1;
              if (ikCapsuleDistanceSq(ax + (ux * Math.sqrt(1 - outside * outside) + tx * outside) * d,
                ay + (uy * Math.sqrt(1 - outside * outside) + ty * outside) * d,
                az + (uz * Math.sqrt(1 - outside * outside) + tz * outside) * d) >= radiusSq) {
                let inside = 0;
                for (let i = 0; i < 12; i++) {
                  const mid = (inside + outside) * 0.5, cos = Math.sqrt(1 - mid * mid);
                  if (ikCapsuleDistanceSq(ax + (ux * cos + tx * mid) * d,
                    ay + (uy * cos + ty * mid) * d,
                    az + (uz * cos + tz * mid) * d) >= radiusSq) outside = mid;
                  else inside = mid;
                }
                const cos = Math.sqrt(1 - outside * outside);
                ux = ux * cos + tx * outside; uy = uy * cos + ty * outside; uz = uz * cos + tz * outside;
                projected = true;
              }
            }
          }
        }
        if (!projected && ikCapsuleDistanceSq(ax + ux * minD, ay + uy * minD, az + uz * minD) >= radiusSq) {
          let outside = minD, inside = d;
          for (let i = 0; i < 10; i++) {
            const mid = (outside + inside) * 0.5;
            if (ikCapsuleDistanceSq(ax + ux * mid, ay + uy * mid, az + uz * mid) >= radiusSq) outside = mid;
            else inside = mid;
          }
          d = outside;
        }
      }
    }
    // Bend direction: with a pole, the part of (pole - a) perpendicular to
    // u. Without one, keep the animated bend: the part of (b - a)
    // perpendicular to the animated a -> c line, reprojected onto the new
    // line, so a knee that bends forward in the clip still bends forward.
    let vx, vy, vz;
    if (pole) {
      vx = pole[0] - ax; vy = pole[1] - ay; vz = pole[2] - az;
    } else {
      let cx0 = v[6] - ax, cy0 = v[7] - ay, cz0 = v[8] - az;
      const lc = ikLen3(cx0, cy0, cz0) || 1;
      cx0 /= lc; cy0 /= lc; cz0 /= lc;
      const bx0 = v[3] - ax, by0 = v[4] - ay, bz0 = v[5] - az;
      const k0 = bx0 * cx0 + by0 * cy0 + bz0 * cz0;
      vx = bx0 - cx0 * k0; vy = by0 - cy0 * k0; vz = bz0 - cz0 * k0;
    }
    let dot = vx * ux + vy * uy + vz * uz;
    vx -= ux * dot; vy -= uy * dot; vz -= uz * dot;
    let lv = ikLen3(vx, vy, vz);
    if (lv < IK_EPS) {
      // Straight animated chain or pole on the target line: bend toward the
      // animated knee, then toward any perpendicular.
      vx = v[3] - ax; vy = v[4] - ay; vz = v[5] - az;
      dot = vx * ux + vy * uy + vz * uz;
      vx -= ux * dot; vy -= uy * dot; vz -= uz * dot;
      lv = ikLen3(vx, vy, vz);
      if (lv < IK_EPS) { vx = -uy; vy = ux; vz = 0; lv = ikLen3(vx, vy, 0); if (lv < IK_EPS) { vx = 0; vy = -uz; vz = uy; lv = ikLen3(vy, vz, 0) || 1; } }
    }
    vx /= lv; vy /= lv; vz /= lv;
    if (fadePole && pole && weight < 1) {
      // Late overrides fade the bend from its animated direction to avoid a knee pop.
      let ox = v[3] - ax, oy = v[4] - ay, oz = v[5] - az;
      const od = ox * ux + oy * uy + oz * uz;
      ox -= ux * od; oy -= uy * od; oz -= uz * od;
      const ol = ikLen3(ox, oy, oz);
      if (ol > IK_EPS) {
        ox /= ol; oy /= ol; oz /= ol;
        const tx0 = uy * oz - uz * oy, ty0 = uz * ox - ux * oz, tz0 = ux * oy - uy * ox;
        const angle = Math.atan2(tx0 * vx + ty0 * vy + tz0 * vz, ox * vx + oy * vy + oz * vz) * weight;
        const ca = Math.cos(angle), sa = Math.sin(angle);
        vx = ox * ca + tx0 * sa; vy = oy * ca + ty0 * sa; vz = oz * ca + tz0 * sa;
      }
    }
    const cos = Math.max(-1, Math.min(1, (l1 * l1 + d * d - l2 * l2) / (2 * l1 * d)));
    const sin = Math.sqrt(1 - cos * cos);
    const bx = ax + l1 * (cos * ux + sin * vx), by = ay + l1 * (cos * uy + sin * vy), bz = az + l1 * (cos * uz + sin * vz);
    const cx = ax + d * ux, cy = ay + d * uy, cz = az + d * uz;
    ikFromTo(ikQ, 0, v[3] - ax, v[4] - ay, v[5] - az, bx - ax, by - ay, bz - az, 1);
    ikRotateNode(m, a, ikQ, 0);
    ikRefresh(m, a);
    ikPos(m, b, v, 3); ikPos(m, c, v, 6);
    ikFromTo(ikQ, 0, v[6] - v[3], v[7] - v[4], v[8] - v[5], cx - v[3], cy - v[4], cz - v[5], 1);
    ikRotateNode(m, b, ikQ, 0);
    ikRefresh(m, b);
  }

  // Turn an end bone's palm toward the world direction (nx, ny, nz) by weight
  // (the Go reference is motion/animgraph AimEnd). H and P are the end bone's
  // and its parent's world rotations. The end bone's new local rotation goes
  // to out[0..4); the return value is the twist the mid bone takes about
  // c.axis. The aim is cut to the chain's swing and twist limits measured
  // from rest, then blended in by weight; twist beyond c.twist goes to
  // the mid bone, up to c.forearm.
  function ikAimEnd(out: Float64Array, c: any, H: Float64Array, P: Float64Array, nx: number, ny: number, nz: number, weight: number) {
    const q = ikA, { palmL: l, axis: t, rest, restInv, swing, twist, forearm } = c;
    agQuatDelta(out, 0, P, 0, H, 0);
    if (!(weight > 0) || ikLen3(nx, ny, nz) < IK_EPS) return 0;
    ikRotateVec(ikV, H[0], H[1], H[2], H[3], l[0], l[1], l[2]);
    ikFromTo(q, 0, ikV[0], ikV[1], ikV[2], nx, ny, nz, 1);
    // The wanted turn from rest is P^-1 D H restL^-1, twist * swing about c.axis.
    agQuatMul(q, 0, q, 0, H, 0);
    agQuatDelta(q, 0, P, 0, q, 0);
    agQuatMul(q, 0, q, 0, restInv, 0);
    agNormalizeQuat(q, 0);
    const sign = q[3] < 0 ? -1 : 1, turn = 2 * Math.atan2(sign * (q[0] * t[0] + q[1] * t[1] + q[2] * t[2]), sign * q[3]);
    ikAxisQ(q, 4, t, turn);
    agQuatDelta(q, 0, q, 4, q, 0);
    const sv = ikLen3(q[0], q[1], q[2]), side = q[3] < 0 ? -1 : 1;
    if (2 * Math.atan2(sv, side * q[3]) > swing) {
      const k = sv > 1e-12 ? side * Math.sin(swing / 2) / sv : 0;
      q[0] *= k; q[1] *= k; q[2] *= k; q[3] = Math.cos(swing / 2);
    }
    const kept = Math.max(-twist, Math.min(twist, turn));
    ikAxisQ(q, 4, t, kept);
    agQuatMul(q, 0, q, 0, rest, 0);
    agQuatMul(q, 8, q, 4, q, 0);
    agNormalizeQuat(q, 8);
    // Weight blends from the animated rotation to the aimed, clamped one, so
    // weight 0 is the animated pose even when it lies outside the limits.
    const w = Math.min(weight, 1);
    q[12] = out[0]; q[13] = out[1]; q[14] = out[2]; q[15] = out[3];
    agSlerpKeys(out, q, 12, 8, w);
    return w * Math.max(-forearm, Math.min(forearm, turn - kept));
  }

  // out[o..o+4) = rotation of angle a about the unit axis t.
  function ikAxisQ(out: Float64Array, o: number, t: Float64Array, a: number) {
    const s = Math.sin(a / 2);
    out[o] = t[0] * s; out[o + 1] = t[1] * s; out[o + 2] = t[2] * s; out[o + 3] = Math.cos(a / 2);
  }

  // Aim the palm of chain c after its reach: turn the end bone and move the
  // twist it cannot take into the mid bone. Both turns are about an axis
  // through the wrist, so the solved end position stays where the reach put it.
  function ikAimChain(m: any, c: any, aim: Float64Array) {
    const o = ikO;
    ikWorldRot(m.world, c.c * 16, ikH, 0);
    ikWorldRot(m.world, c.b * 16, ikP, 0);
    const mid = ikAimEnd(o, c.palm, ikH, ikP, aim[0], aim[1], aim[2], aim[3]);
    for (let k = 0; k < 4; k++) m.r[c.c * 4 + k] = o[k];
    m.flags[c.c] |= 2;
    if (mid) {
      ikAxisQ(o, 0, c.palm.axis, mid);
      agQuatMul(m.r, c.b * 4, m.r, c.b * 4, o, 0);
      agNormalizeQuat(m.r, c.b * 4);
      m.flags[c.b] |= 2;
    }
    ikRefresh(m, c.b);
  }

  // Rotate a look-at chain so the pivot's forward axis points at target.
  // Each bone takes its weight's share of the rotation still remaining; the
  // last bone finishes it. The aim direction is clamped to maxAngle from the
  // animated forward direction.
  function ikLookAt(m: any, chain: any, tx: number, ty: number, tz: number, weight: number) {
    const v = ikV, q = ikQ, pivot = chain.pivot, al = chain.axisLocal;
    ikWorldRot(m.world, pivot * 16, ikP, 0);
    ikRotateVec(v, ikP[0], ikP[1], ikP[2], ikP[3], al[0], al[1], al[2]);
    ikPos(m, pivot, v, 3);
    let dx = tx - v[3], dy = ty - v[4], dz = tz - v[5];
    const ld = ikLen3(dx, dy, dz);
    if (ld < IK_EPS) return;
    dx /= ld; dy /= ld; dz /= ld;
    const fx = v[0], fy = v[1], fz = v[2];
    const angle = Math.acos(Math.max(-1, Math.min(1, fx * dx + fy * dy + fz * dz)));
    if (angle > chain.maxAngle) {
      ikFromTo(q, 0, fx, fy, fz, dx, dy, dz, chain.maxAngle / angle);
      ikRotateVec(v, q[0], q[1], q[2], q[3], fx, fy, fz);
      dx = v[0]; dy = v[1]; dz = v[2];
    }
    // Apply input weight to the requested turn once, before distributing the
    // remaining turn across the bones in the chain.
    ikFromTo(q, 0, fx, fy, fz, dx, dy, dz, weight);
    ikRotateVec(v, q[0], q[1], q[2], q[3], fx, fy, fz);
    dx = v[0]; dy = v[1]; dz = v[2];
    const bones = chain.bones, weights = chain.weights;
    let remaining = 0;
    for (let i = 0; i < bones.length; i++) remaining += weights.length ? weights[i] : 1;
    for (let i = 0; i < bones.length; i++) {
      const share = weights.length ? weights[i] : 1;
      const f = i === bones.length - 1 || remaining <= IK_EPS ? 1 : share / remaining;
      remaining -= share;
      ikWorldRot(m.world, pivot * 16, ikP, 0);
      ikRotateVec(v, ikP[0], ikP[1], ikP[2], ikP[3], al[0], al[1], al[2]);
      ikFromTo(q, 0, v[0], v[1], v[2], dx, dy, dz, f);
      ikRotateNode(m, bones[i], q, 0);
      // Only the path down to the pivot matters for the next bone; the full
      // subtree refreshes once after the loop.
      ikRefreshPath(m, chain.path, chain.pathStart[i]);
    }
    ikRefresh(m, bones[0]);
  }

  // Recompute world matrices along a top-down node path from index start.
  function ikRefreshPath(m: any, path: Int32Array, start: number) {
    const local = m.localScratch;
    for (let k = start; k < path.length; k++) {
      const node = path[k], p = m.parent[node];
      agTRS(local, 0, m.t, node * 3, m.r, node * 4, m.s, node * 3);
      if (p >= 0 && m.reached[p]) agMul(m.world, node * 16, m.world, p * 16, local, 0);
      else if (m.root) agMul(m.world, node * 16, m.root, 0, local, 0);
      else m.world.set(local, node * 16);
    }
  }

  function ikSmooth(current: number, target: number, dt: number) {
    if (!(dt > 0)) return current;
    return current + (target - current) * (1 - Math.exp(-dt / IK_SMOOTH_SECONDS));
  }

  function ikSolveTarget(m: any, holder: any, c: any, e: any, late: boolean) {
    const t = ikTarget;
    if (e.flags & 8) {
      // A bone of another model: resolved from its pose this frame.
      if (!agBoneTarget(holder, e, t)) return;
    } else {
      t[0] = e.target[0]; t[1] = e.target[1]; t[2] = e.target[2];
    }
    c.feedback[6] = t[0]; c.feedback[7] = t[1]; c.feedback[8] = t[2];
    ikTwoBone(m, c.a, c.b, c.c, t[0], t[1], t[2], e.flags & 2 ? e.pole : null, e.weight, (e.flags & 64) ? ikCapsule[6] : 0, late);
    if (c.palm && (e.flags & 16) && e.aim[3] > 0) ikAimChain(m, c, e.aim);
  }

  // agSolveIK runs after layering and root-motion handling, on current world
  // matrices. Order: pelvis drop, foot chains, other two-bone chains, look-at
  // chains. Smoothing advances only on a new frame (holder.serial).
  function agSolveIK(m: any, holder: any, rig: any) {
    if (!rig) return;
    const data = holder.data;
    const fresh = rig.lastSerial !== holder.serial;
    // The first frame snaps offsets to their targets; later frames ease.
    const first = rig.lastSerial < 0;
    rig.lastSerial = holder.serial;
    const dt = fresh ? data.dt : 0;
    const chains = rig.ik, looks = rig.lookAt;
    for (let i = 0; i < chains.length; i++) chains[i].input = null;
    for (let i = 0; i < looks.length; i++) looks[i].input = null;
    for (let k = 0; k < data.ikCount; k++) {
      const e = data.ik[k], c = chains[e.chain];
      if (c && c.valid && (e.weight > 0 || (e.flags & 64))) c.input = e;
    }
    for (let k = 0; k < data.lookCount; k++) {
      const e = data.look[k], c = looks[e.chain];
      if (c && c.valid && e.weight > 0) c.input = e;
    }
    // Animated end positions, before any IK: the probe points for ground
    // raycasts, and the default bend reference.
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      if (!c.valid) continue;
      ikPos(m, c.c, c.feedback, 0);
      for (let k = 0; k < 3; k++) c.feedback[3 + k] = c.feedback[6 + k] = c.feedback[k];
    }
    // Foot offsets: the animation assumes flat ground at the model origin;
    // each planted foot moves by (ground height - origin height), weighted.
    // The pelvis follows the lowest target offset (not the eased foot
    // offsets), so each value eases exactly once.
    const originY = m.root ? m.root[13] : 0;
    let drop = 0;
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      if (!c.valid || !c.foot) continue;
      const e = c.input;
      const target = e && (e.flags & 4) ? (e.height - originY) * e.weight : 0;
      if (first) c.offset = target;
      else if (fresh) c.offset = ikSmooth(c.offset, target, dt);
      if (target < drop) drop = target;
    }
    if (rig.hips >= 0 && rig.maxDrop > 0) {
      const want = Math.max(drop, -rig.maxDrop);
      if (first) rig.pelvis = want;
      else if (fresh) rig.pelvis = ikSmooth(rig.pelvis, want, dt);
      if (Math.abs(rig.pelvis) > 1e-7) {
        // World offset (0, pelvis, 0) into the hips' parent space.
        const p = m.parent[rig.hips];
        const pm = p >= 0 && m.reached[p] ? m.world : m.root;
        const base = p >= 0 && m.reached[p] ? p * 16 : 0;
        if (pm) {
          if (ikWorldVectorToLocal(pm, base, 0, rig.pelvis, 0, ikV, 0)) {
            m.t[rig.hips * 3] += ikV[0];
            m.t[rig.hips * 3 + 1] += ikV[1];
            m.t[rig.hips * 3 + 2] += ikV[2];
          }
        } else {
          m.t[rig.hips * 3 + 1] += rig.pelvis;
        }
        m.flags[rig.hips] |= 1;
        // Moving the hips by d in world space moves its whole subtree by the
        // same world translation, so shift translation columns instead of
        // recomputing every matrix.
        const from = m.pos[rig.hips], to = from >= 0 ? m.end[from] : from, w = m.world;
        for (let k = from; k < to; k++) w[m.order[k] * 16 + 13] += rig.pelvis;
      }
    }
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      if (!c.valid || !c.foot || !c.input || !(c.input.flags & 4)) continue;
      const e = c.input, fb = c.feedback;
      ikTwoBone(m, c.a, c.b, c.c, fb[0], fb[1] + c.offset, fb[2], e.flags & 2 ? e.pole : null, 1);
      if (c.align) {
        ikFromTo(ikQ, 0, 0, 1, 0, e.normal[0], e.normal[1], e.normal[2], e.weight);
        ikRotateNode(m, c.c, ikQ, 0);
        ikRefresh(m, c.c);
      }
    }
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i], e = c.input;
      if (!c.valid || !e || !(e.flags & 9) || (data.overrideCount > 0 && (e.flags & 32)) || (c.foot && (e.flags & 4))) continue;
      ikSolveTarget(m, holder, c, e, false);
    }
    for (let i = 0; i < looks.length; i++) {
      const c = looks[i];
      if (!c.valid) continue;
      if (c.input) ikLookAt(m, c, c.input.target[0], c.input.target[1], c.input.target[2], c.input.weight);
    }
  }

  function agSolveLateIK(m: any, holder: any, rig: any) {
    if (!rig) return;
    const chains = rig.ik;
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i], e = c.input;
      if (!c.valid || !e || !(e.flags & 32) || !(e.flags & 9)) continue;
      ikSolveTarget(m, holder, c, e, true);
    }
  }

  function agReadSolvedPose(m: any, rig: any) {
    if (!rig) return;
    const chains = rig.ik, looks = rig.lookAt, v = ikV;
    for (let i = 0; i < looks.length; i++) {
      const c = looks[i];
      if (!c.valid) continue;
      ikWorldRot(m.world, c.pivot * 16, ikP, 0);
      ikRotateVec(v, ikP[0], ikP[1], ikP[2], ikP[3], c.axisLocal[0], c.axisLocal[1], c.axisLocal[2]);
      ikPos(m, c.pivot, c.feedback, 0);
      c.feedback[3] = v[0]; c.feedback[4] = v[1]; c.feedback[5] = v[2];
    }
    for (let i = 0; i < chains.length; i++) {
      const c = chains[i];
      if (c.valid) ikPos(m, c.c, c.feedback, 3);
    }
  }
