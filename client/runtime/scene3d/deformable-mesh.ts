  // Builds the cloth and tetrahedron buffers that the deformable solver reads.
  // Morton order keeps the refit spatially coherent without changing solver
  // topology, pin indices, or the Eos checkpoint's neighbor graph.
  function buildClothContactTopology(mesh: ClothMeshData): { data: Uint32Array; nodes: number; maxDegree: number } {
    const { triV, positions, numTris, triRowPtr } = mesh;
    const centers = new Float32Array(numTris * 3);
    const low = [Infinity, Infinity, Infinity];
    const high = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < numTris; i++) {
      for (let lane = 0; lane < 3; lane++) {
        const c = (positions[3 * triV[3 * i]! + lane]! + positions[3 * triV[3 * i + 1]! + lane]! +
          positions[3 * triV[3 * i + 2]! + lane]!) / 3;
        centers[3 * i + lane] = c;
        low[lane] = Math.min(low[lane]!, c);
        high[lane] = Math.max(high[lane]!, c);
      }
    }
    function spread(value: number): number {
      value = (value | value << 16) & 0x030000ff;
      value = (value | value << 8) & 0x0300f00f;
      value = (value | value << 4) & 0x030c30c3;
      return (value | value << 2) & 0x09249249;
    }
    const order = Array.from({ length: numTris }, (_, index) => {
      let code = 0;
      for (let lane = 0; lane < 3; lane++) {
        const t = (centers[3 * index + lane]! - low[lane]!) / Math.max(1e-8, high[lane]! - low[lane]!);
        code |= spread(Math.floor(1023 * t)) << lane;
      }
      return { index, code };
    });
    order.sort((a, b) => a.code - b.code || a.index - b.index);
    const nodes: number[] = [];
    function addNode(begin: number, end: number): void {
      const offset = nodes.length;
      const leaf = end - begin <= 4;
      nodes.push(begin, end, 0, leaf ? 1 : 0);
      if (!leaf) {
        const middle = begin + Math.floor((end - begin) / 2);
        addNode(begin, middle);
        addNode(middle, end);
      }
      nodes[offset + 2] = nodes.length / 4;
    }
    addNode(0, numTris);
    const data = new Uint32Array(nodes.length + 4 * numTris);
    data.set(nodes);
    for (let t = 0; t < numTris; t++) {
      const src = 3 * order[t]!.index;
      data.set(triV.subarray(src, src + 3), nodes.length + 4 * t);
    }
    let maxDegree = 0;
    for (let v = 0; v < mesh.numVerts; v++) {
      maxDegree = Math.max(maxDegree, triRowPtr[v + 1]! - triRowPtr[v]!);
    }
    return { data, nodes: nodes.length / 4, maxDegree };
  }

  // =========================================================================
  // Part 4: Cloth & Tetrahedral Geometry + CSR Precomputation
  // =========================================================================

  function computeDihedralAngle(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    dx: number, dy: number, dz: number,
  ): number {
    const ex = bx - ax, ey = by - ay, ez = bz - az;
    const e1x = cx - ax, e1y = cy - ay, e1z = cz - az;
    const e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
    const eLen = Math.hypot(ex, ey, ez);
    const n1x = ey * e1z - ez * e1y, n1y = ez * e1x - ex * e1z, n1z = ex * e1y - ey * e1x;
    const n2x = e2y * ez - e2z * ey, n2y = e2z * ex - e2x * ez, n2z = e2x * ey - e2y * ex;
    const n1Len = Math.hypot(n1x, n1y, n1z);
    const n2Len = Math.hypot(n2x, n2y, n2z);
    if (eLen <= 1e-12 || n1Len <= 1e-12 || n2Len <= 1e-12) return 0;
    const ehx = ex / eLen, ehy = ey / eLen, ehz = ez / eLen;
    const u1x = n1x / n1Len, u1y = n1y / n1Len, u1z = n1z / n1Len;
    const u2x = n2x / n2Len, u2y = n2y / n2Len, u2z = n2z / n2Len;
    const c = Math.max(-1, Math.min(1, u1x * u2x + u1y * u2y + u1z * u2z));
    const cxn = u1y * u2z - u1z * u2y;
    const cyn = u1z * u2x - u1x * u2z;
    const czn = u1x * u2y - u1y * u2x;
    const s = cxn * ehx + cyn * ehy + czn * ehz;
    return Math.atan2(s, c);
  }

  function build1RingCSR(numVerts: number, neighborSets: Array<Set<number>>): { rowPtr: Uint32Array; colIdx: Uint32Array } {
    const rowPtr = new Uint32Array(numVerts + 1);
    let total = 0;
    for (let i = 0; i < numVerts; i++) {
      rowPtr[i] = total;
      total += neighborSets[i].size;
    }
    rowPtr[numVerts] = total;
    const colIdx = new Uint32Array(total);
    let cursor = 0;
    for (let i = 0; i < numVerts; i++) {
      const sorted = Array.from(neighborSets[i]).sort((a, b) => a - b);
      for (let j = 0; j < sorted.length; j++) colIdx[cursor++] = sorted[j];
    }
    return { rowPtr, colIdx };
  }

  function computeSmoothNormals(numVerts: number, positions: Float32Array, triangles: Uint32Array): Float32Array {
    const normals = new Float32Array(numVerts * 3);
    const triCount = (triangles.length / 3) | 0;
    for (let t = 0; t < triCount; t++) {
      const i0 = triangles[t * 3] * 3;
      const i1 = triangles[t * 3 + 1] * 3;
      const i2 = triangles[t * 3 + 2] * 3;
      const e1x = positions[i1] - positions[i0];
      const e1y = positions[i1 + 1] - positions[i0 + 1];
      const e1z = positions[i1 + 2] - positions[i0 + 2];
      const e2x = positions[i2] - positions[i0];
      const e2y = positions[i2 + 1] - positions[i0 + 1];
      const e2z = positions[i2 + 2] - positions[i0 + 2];
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      normals[i0] += nx; normals[i0 + 1] += ny; normals[i0 + 2] += nz;
      normals[i1] += nx; normals[i1 + 1] += ny; normals[i1 + 2] += nz;
      normals[i2] += nx; normals[i2 + 1] += ny; normals[i2 + 2] += nz;
    }
    for (let i = 0; i < numVerts; i++) {
      const b = i * 3;
      const len = Math.hypot(normals[b], normals[b + 1], normals[b + 2]);
      if (len > 1e-8) {
        normals[b] /= len; normals[b + 1] /= len; normals[b + 2] /= len;
      } else {
        normals[b] = 0; normals[b + 1] = 1; normals[b + 2] = 0;
      }
    }
    return normals;
  }

  function buildClothMeshData(
    positionsIn: Float32Array | number[],
    trianglesIn: Uint32Array | number[],
    pinnedIndices?: Uint32Array | number[],
    opts?: { density?: number; thickness?: number },
  ): ClothMeshData {
    const positions = positionsIn instanceof Float32Array ? new Float32Array(positionsIn) : new Float32Array(positionsIn);
    const triV = trianglesIn instanceof Uint32Array ? new Uint32Array(trianglesIn) : new Uint32Array(trianglesIn);
    if (positions.length === 0 || positions.length % 3 !== 0) {
      throw new Error("deformable: cloth positions must have non-empty 3*N floats");
    }
    if (triV.length === 0 || triV.length % 3 !== 0) {
      throw new Error("deformable: cloth triangles must have non-empty 3*T indices");
    }
    const numVerts = (positions.length / 3) | 0;
    const numTris = (triV.length / 3) | 0;
    const density = clampNum(opts?.density, 200.0, 1e-4, 1e7);
    const thickness = clampNum(opts?.thickness, 0.002, 1e-5, 1.0);

    const neighborSets: Array<Set<number>> = new Array(numVerts);
    for (let i = 0; i < numVerts; i++) neighborSets[i] = new Set<number>();

    const triCounts = new Uint32Array(numVerts);
    const triDmInv = new Float32Array(numTris * 4);
    const triArea = new Float32Array(numTris);
    const vertArea = new Float32Array(numVerts);

    // Directed half-edges for interior hinge extraction.
    const halfEdges = new Map<string, { opp: number; area: number }>();

    for (let t = 0; t < numTris; t++) {
      const v0 = triV[t * 3];
      const v1 = triV[t * 3 + 1];
      const v2 = triV[t * 3 + 2];
      if (v0 >= numVerts || v1 >= numVerts || v2 >= numVerts) {
        throw new Error("deformable: triangle " + t + " index out of range [0," + numVerts + ")");
      }
      triCounts[v0]++; triCounts[v1]++; triCounts[v2]++;
      neighborSets[v0].add(v1); neighborSets[v0].add(v2);
      neighborSets[v1].add(v0); neighborSets[v1].add(v2);
      neighborSets[v2].add(v0); neighborSets[v2].add(v1);

      const x0x = positions[v0 * 3], x0y = positions[v0 * 3 + 1], x0z = positions[v0 * 3 + 2];
      const x1x = positions[v1 * 3], x1y = positions[v1 * 3 + 1], x1z = positions[v1 * 3 + 2];
      const x2x = positions[v2 * 3], x2y = positions[v2 * 3 + 1], x2z = positions[v2 * 3 + 2];
      const e1x = x1x - x0x, e1y = x1y - x0y, e1z = x1z - x0z;
      const e2x = x2x - x0x, e2y = x2y - x0y, e2z = x2z - x0z;
      const l1 = Math.hypot(e1x, e1y, e1z);
      const crx = e1y * e2z - e1z * e2y;
      const cry = e1z * e2x - e1x * e2z;
      const crz = e1x * e2y - e1y * e2x;
      const crLen = Math.hypot(crx, cry, crz);
      const area = 0.5 * crLen;
      triArea[t] = area;
      vertArea[v0] += area / 3;
      vertArea[v1] += area / 3;
      vertArea[v2] += area / 3;

      if (l1 > 1e-12 && crLen > 1e-12) {
        const uxx = e1x / l1, uxy = e1y / l1, uxz = e1z / l1;
        const n0x = crx / crLen, n0y = cry / crLen, n0z = crz / crLen;
        const uyx = n0y * uxz - n0z * uxy;
        const uyy = n0z * uxx - n0x * uxz;
        const uyz = n0x * uxy - n0y * uxx;
        const m00 = l1;
        const m01 = e2x * uxx + e2y * uxy + e2z * uxz;
        const m11 = e2x * uyx + e2y * uyy + e2z * uyz;
        const det = m00 * m11;
        if (Math.abs(det) > 1e-12) {
          const invDet = 1.0 / det;
          triDmInv[t * 4 + 0] = m11 * invDet;
          triDmInv[t * 4 + 1] = -m01 * invDet;
          triDmInv[t * 4 + 2] = 0;
          triDmInv[t * 4 + 3] = m00 * invDet;
        }
      }

      halfEdges.set(v0 + ":" + v1, { opp: v2, area });
      halfEdges.set(v1 + ":" + v2, { opp: v0, area });
      halfEdges.set(v2 + ":" + v0, { opp: v1, area });
    }

    // Build triangle incident CSR.
    const triRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) triRowPtr[i + 1] = triRowPtr[i] + triCounts[i];
    const triIncIdx = new Uint32Array(numTris * 3);
    const triLocalSlot = new Uint32Array(numTris * 3);
    const triCursor = new Uint32Array(triRowPtr.subarray(0, numVerts));
    for (let t = 0; t < numTris; t++) {
      for (let s = 0; s < 3; s++) {
        const v = triV[t * 3 + s];
        const dst = triCursor[v]++;
        triIncIdx[dst] = t;
        triLocalSlot[dst] = s;
      }
    }

    // Extract interior hinges deterministically (matches elio/kernelsets/deformable.go).
    const hinges: Array<{ v0: number; v1: number; v2: number; v3: number; weight: number; angle: number }> = [];
    halfEdges.forEach((w1, key) => {
      const sep = key.indexOf(":");
      const a = Number(key.slice(0, sep));
      const b = Number(key.slice(sep + 1));
      if (a >= b) return;
      const w2 = halfEdges.get(b + ":" + a);
      if (!w2) return;
      const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
      const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
      const cx = positions[w1.opp * 3], cy = positions[w1.opp * 3 + 1], cz = positions[w1.opp * 3 + 2];
      const dx = positions[w2.opp * 3], dy = positions[w2.opp * 3 + 1], dz = positions[w2.opp * 3 + 2];
      const ex = bx - ax, ey = by - ay, ez = bz - az;
      const eLen2 = ex * ex + ey * ey + ez * ez;
      const areaSum = w1.area + w2.area;
      const weight = areaSum > 1e-12 ? (3.0 * eLen2) / areaSum : 1.0;
      const angle = computeDihedralAngle(ax, ay, az, bx, by, bz, cx, cy, cz, dx, dy, dz);
      hinges.push({ v0: a, v1: b, v2: w1.opp, v3: w2.opp, weight, angle });
    });
    hinges.sort((p, q) => (p.v0 - q.v0) || (p.v1 - q.v1) || (p.v2 - q.v2) || (p.v3 - q.v3));

    const numHinges = hinges.length;
    const hingeV = new Uint32Array(numHinges * 4);
    const hingeWeight = new Float32Array(numHinges);
    const hingeState = new Float32Array(numHinges * 4);
    const hingeCounts = new Uint32Array(numVerts);
    for (let h = 0; h < numHinges; h++) {
      const hr = hinges[h];
      hingeV[h * 4 + 0] = hr.v0;
      hingeV[h * 4 + 1] = hr.v1;
      hingeV[h * 4 + 2] = hr.v2;
      hingeV[h * 4 + 3] = hr.v3;
      hingeWeight[h] = hr.weight;
      hingeState[h * 4 + 0] = hr.angle;
      hingeState[h * 4 + 2] = hr.angle;
      hingeCounts[hr.v0]++; hingeCounts[hr.v1]++; hingeCounts[hr.v2]++; hingeCounts[hr.v3]++;
    }
    const hingeRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) hingeRowPtr[i + 1] = hingeRowPtr[i] + hingeCounts[i];
    const hingeIncIdx = new Uint32Array(numHinges * 4);
    const hingeLocalSlot = new Uint32Array(numHinges * 4);
    const hingeCursor = new Uint32Array(hingeRowPtr.subarray(0, numVerts));
    for (let h = 0; h < numHinges; h++) {
      for (let s = 0; s < 4; s++) {
        const v = hingeV[h * 4 + s];
        const dst = hingeCursor[v]++;
        hingeIncIdx[dst] = h;
        hingeLocalSlot[dst] = s;
      }
    }

    const pinnedMask = new Uint8Array(numVerts);
    if (pinnedIndices) {
      for (let i = 0; i < pinnedIndices.length; i++) {
        const idx = pinnedIndices[i] | 0;
        if (idx >= 0 && idx < numVerts) pinnedMask[idx] = 1;
      }
    }
    const invMass = new Float32Array(numVerts);
    for (let i = 0; i < numVerts; i++) {
      if (pinnedMask[i]) {
        invMass[i] = 0;
      } else {
        const mass = Math.max(vertArea[i] * density * thickness, 1e-6);
        invMass[i] = 1.0 / mass;
      }
    }

    const csr = build1RingCSR(numVerts, neighborSets);
    const normals = computeSmoothNormals(numVerts, positions, triV);

    return {
      kind: "cloth",
      numVerts,
      numTris,
      numHinges,
      positions,
      normals,
      invMass,
      vertArea,
      csrRowPtr: csr.rowPtr,
      csrColIdx: csr.colIdx,
      triRowPtr,
      triIncIdx,
      triLocalSlot,
      triV,
      triDmInv,
      triArea,
      hingeRowPtr,
      hingeIncIdx,
      hingeLocalSlot,
      hingeV,
      hingeWeight,
      hingeState,
      pinnedMask,
    };
  }

  function buildTetMeshData(
    positionsIn: Float32Array | number[],
    tetsIn: Uint32Array | number[],
    pinnedIndices?: Uint32Array | number[],
    opts?: { density?: number; surfaceTriangles?: Uint32Array | number[] },
  ): TetMeshData {
    const positions = positionsIn instanceof Float32Array ? new Float32Array(positionsIn) : new Float32Array(positionsIn);
    const tetV = tetsIn instanceof Uint32Array ? new Uint32Array(tetsIn) : new Uint32Array(tetsIn);
    if (positions.length === 0 || positions.length % 3 !== 0) {
      throw new Error("deformable: tet positions must have non-empty 3*N floats");
    }
    if (tetV.length === 0 || tetV.length % 4 !== 0) {
      throw new Error("deformable: tets must have non-empty 4*M indices");
    }
    const numVerts = (positions.length / 3) | 0;
    const numTets = (tetV.length / 4) | 0;
    const density = clampNum(opts?.density, 1000.0, 1e-4, 1e7);

    const neighborSets: Array<Set<number>> = new Array(numVerts);
    for (let i = 0; i < numVerts; i++) neighborSets[i] = new Set<number>();

    const tetCounts = new Uint32Array(numVerts);
    const tetDmInv = new Float32Array(numTets * 9);
    const tetVol = new Float32Array(numTets);
    const vertVol = new Float32Array(numVerts);

    const faceMap = new Map<string, { count: number; a: number; b: number; c: number; opp: number }>();
    const recordFace = (a: number, b: number, c: number, opp: number) => {
      const sorted = [a, b, c].sort((u, v) => u - v);
      const key = sorted[0] + ":" + sorted[1] + ":" + sorted[2];
      const existing = faceMap.get(key);
      if (existing) existing.count++;
      else faceMap.set(key, { count: 1, a, b, c, opp });
    };

    for (let t = 0; t < numTets; t++) {
      const v0 = tetV[t * 4 + 0];
      const v1 = tetV[t * 4 + 1];
      const v2 = tetV[t * 4 + 2];
      const v3 = tetV[t * 4 + 3];
      if (v0 >= numVerts || v1 >= numVerts || v2 >= numVerts || v3 >= numVerts) {
        throw new Error("deformable: tet " + t + " index out of range [0," + numVerts + ")");
      }
      tetCounts[v0]++; tetCounts[v1]++; tetCounts[v2]++; tetCounts[v3]++;
      const vs = [v0, v1, v2, v3];
      for (let p = 0; p < 4; p++) {
        for (let q = p + 1; q < 4; q++) {
          neighborSets[vs[p]].add(vs[q]);
          neighborSets[vs[q]].add(vs[p]);
        }
      }

      const x0x = positions[v0 * 3], x0y = positions[v0 * 3 + 1], x0z = positions[v0 * 3 + 2];
      const c0x = positions[v1 * 3] - x0x, c0y = positions[v1 * 3 + 1] - x0y, c0z = positions[v1 * 3 + 2] - x0z;
      const c1x = positions[v2 * 3] - x0x, c1y = positions[v2 * 3 + 1] - x0y, c1z = positions[v2 * 3 + 2] - x0z;
      const c2x = positions[v3 * 3] - x0x, c2y = positions[v3 * 3 + 1] - x0y, c2z = positions[v3 * 3 + 2] - x0z;

      const r0x = c1y * c2z - c1z * c2y, r0y = c1z * c2x - c1x * c2z, r0z = c1x * c2y - c1y * c2x;
      const r1x = c2y * c0z - c2z * c0y, r1y = c2z * c0x - c2x * c0z, r1z = c2x * c0y - c2y * c0x;
      const r2x = c0y * c1z - c0z * c1y, r2y = c0z * c1x - c0x * c1z, r2z = c0x * c1y - c0y * c1x;
      const det = c0x * r0x + c0y * r0y + c0z * r0z;
      if (Math.abs(det) > 1e-12) {
        const invDet = 1.0 / det;
        const b = t * 9;
        tetDmInv[b + 0] = r0x * invDet; tetDmInv[b + 1] = r0y * invDet; tetDmInv[b + 2] = r0z * invDet;
        tetDmInv[b + 3] = r1x * invDet; tetDmInv[b + 4] = r1y * invDet; tetDmInv[b + 5] = r1z * invDet;
        tetDmInv[b + 6] = r2x * invDet; tetDmInv[b + 7] = r2y * invDet; tetDmInv[b + 8] = r2z * invDet;
        const vol = Math.abs(det) / 6.0;
        tetVol[t] = vol;
        vertVol[v0] += vol * 0.25;
        vertVol[v1] += vol * 0.25;
        vertVol[v2] += vol * 0.25;
        vertVol[v3] += vol * 0.25;
      }

      if (!opts?.surfaceTriangles) {
        recordFace(v0, v1, v2, v3);
        recordFace(v0, v1, v3, v2);
        recordFace(v0, v2, v3, v1);
        recordFace(v1, v2, v3, v0);
      }
    }

    const tetRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) tetRowPtr[i + 1] = tetRowPtr[i] + tetCounts[i];
    const tetIncIdx = new Uint32Array(numTets * 4);
    const tetLocalSlot = new Uint32Array(numTets * 4);
    const tetCursor = new Uint32Array(tetRowPtr.subarray(0, numVerts));
    for (let t = 0; t < numTets; t++) {
      for (let s = 0; s < 4; s++) {
        const v = tetV[t * 4 + s];
        const dst = tetCursor[v]++;
        tetIncIdx[dst] = t;
        tetLocalSlot[dst] = s;
      }
    }

    // Extract outward-oriented boundary triangles for smooth surface normal recomputation.
    let surfaceTriangles: Uint32Array;
    if (opts?.surfaceTriangles) {
      surfaceTriangles = opts.surfaceTriangles instanceof Uint32Array
        ? new Uint32Array(opts.surfaceTriangles)
        : new Uint32Array(opts.surfaceTriangles);
    } else {
      const bTris: number[] = [];
      faceMap.forEach((f) => {
        if (f.count !== 1) return;
        const ax = positions[f.a * 3], ay = positions[f.a * 3 + 1], az = positions[f.a * 3 + 2];
        const bx = positions[f.b * 3], by = positions[f.b * 3 + 1], bz = positions[f.b * 3 + 2];
        const cx = positions[f.c * 3], cy = positions[f.c * 3 + 1], cz = positions[f.c * 3 + 2];
        const ox = positions[f.opp * 3], oy = positions[f.opp * 3 + 1], oz = positions[f.opp * 3 + 2];
        const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
        const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
        const nx = e1y * e2z - e1z * e2y;
        const ny = e1z * e2x - e1x * e2z;
        const nz = e1x * e2y - e1y * e2x;
        const toOpp = nx * (ox - ax) + ny * (oy - ay) + nz * (oz - az);
        if (toOpp > 0) bTris.push(f.a, f.c, f.b);
        else bTris.push(f.a, f.b, f.c);
      });
      surfaceTriangles = new Uint32Array(bTris);
    }

    const numTris = (surfaceTriangles.length / 3) | 0;
    const triCounts = new Uint32Array(numVerts);
    for (let t = 0; t < numTris; t++) {
      triCounts[surfaceTriangles[t * 3]]++;
      triCounts[surfaceTriangles[t * 3 + 1]]++;
      triCounts[surfaceTriangles[t * 3 + 2]]++;
    }
    const triRowPtr = new Uint32Array(numVerts + 1);
    for (let i = 0; i < numVerts; i++) triRowPtr[i + 1] = triRowPtr[i] + triCounts[i];
    const triIncIdx = new Uint32Array(numTris * 3);
    const triCursor = new Uint32Array(triRowPtr.subarray(0, numVerts));
    for (let t = 0; t < numTris; t++) {
      for (let s = 0; s < 3; s++) {
        const v = surfaceTriangles[t * 3 + s];
        triIncIdx[triCursor[v]++] = t;
      }
    }

    const pinnedMask = new Uint8Array(numVerts);
    if (pinnedIndices) {
      for (let i = 0; i < pinnedIndices.length; i++) {
        const idx = pinnedIndices[i] | 0;
        if (idx >= 0 && idx < numVerts) pinnedMask[idx] = 1;
      }
    }
    const invMass = new Float32Array(numVerts);
    for (let i = 0; i < numVerts; i++) {
      if (pinnedMask[i]) {
        invMass[i] = 0;
      } else {
        const mass = Math.max(vertVol[i] * density, 1e-6);
        invMass[i] = 1.0 / mass;
      }
    }

    const csr = build1RingCSR(numVerts, neighborSets);
    const normals = computeSmoothNormals(numVerts, positions, surfaceTriangles);

    return {
      kind: "softbody",
      numVerts,
      numTets,
      numTris,
      positions,
      normals,
      invMass,
      vertVol,
      csrRowPtr: csr.rowPtr,
      csrColIdx: csr.colIdx,
      tetRowPtr,
      tetIncIdx,
      tetLocalSlot,
      tetV,
      tetDmInv,
      tetVol,
      triRowPtr,
      triIncIdx,
      triV: surfaceTriangles,
      surfaceTriangles,
      pinnedMask,
    };
  }
