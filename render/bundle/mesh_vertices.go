package bundle

import (
	"math"
	"slices"
	"strconv"

	"m31labs.dev/gosx/engine"
)

// This file draws the authored geometry of RenderInstancedMesh.Vertices. It
// goes through the same vertex layout as the built-in shapes, so instancing,
// shadows, culling and picking work the same way.

// meshVerticesResources is one uploaded geometry. Slots with equal data share it.
type meshVerticesResources struct {
	primitiveResources
	hash      uint64
	radius    float32
	center    [3]float64
	usedFrame uint64
	evicted   bool
}

// meshVerticesKey names the slot, not the data, so a mesh whose geometry changes
// keeps its cull buffers.
func meshVerticesKey(slot int) string { return strconv.Itoa(slot) + ":vertices" }

// prepareMeshVertices fills the geometry part of a slot that has authored
// vertices. Damaged data leaves the key empty, and the slot draws nothing.
func (r *Renderer) prepareMeshVertices(slot int, vertices *engine.RenderMeshVertices, st *meshFrameState) error {
	if st.haveKey && st.vertices == vertices && (st.key == "" || st.meshVertices != nil && !st.meshVertices.evicted) {
		if st.meshVertices != nil {
			st.meshVertices.usedFrame = r.frame
		}
		return nil
	}
	if key := meshVerticesKey(slot); st.key != key {
		st.key, st.cull, st.haveSkinHash = key, nil, false
	}
	st.vertices, st.haveKey, st.prim, st.meshVertices = vertices, true, nil, nil
	if !vertices.Valid() {
		st.key = ""
		return nil
	}
	res, err := r.ensureMeshVertices(vertices)
	if err != nil {
		st.haveKey = false
		return err
	}
	st.meshVertices, st.prim = res, &res.primitiveResources
	st.radius, st.center = res.radius, res.center
	return nil
}

func (r *Renderer) ensureMeshVertices(vertices *engine.RenderMeshVertices) (*meshVerticesResources, error) {
	hash := meshVerticesHash(vertices)
	if res := r.meshVerticesCache[hash]; res != nil {
		res.usedFrame = r.frame
		return res, nil
	}
	geo := meshVerticesGeometry(vertices)
	prim, err := r.uploadPrimitive("vertices", geo)
	if err != nil {
		return nil, err
	}
	res := &meshVerticesResources{primitiveResources: *prim, hash: hash, usedFrame: r.frame}
	res.radius, res.center = meshVerticesBounds(geo.positions)
	if r.meshVerticesCache == nil {
		r.meshVerticesCache = make(map[uint64]*meshVerticesResources)
	}
	r.meshVerticesCache[hash] = res
	return res, nil
}

// evictMeshVertices frees geometry that no slot used in this frame.
func (r *Renderer) evictMeshVertices() {
	for hash, res := range r.meshVerticesCache {
		if res.usedFrame != r.frame {
			destroyPrimitiveResources(&res.primitiveResources)
			res.evicted = true
			delete(r.meshVerticesCache, hash)
		}
	}
}

// meshVerticesGeometry expands valid data to a flat triangle list. Normals or
// UVs that do not cover every vertex count as missing.
func meshVerticesGeometry(v *engine.RenderMeshVertices) *primitiveGeometry {
	source := len(v.Positions) / 3
	count := source - source%3
	at := func(i int) int { return i }
	if len(v.Indices) > 0 {
		count = len(v.Indices)
		at = func(i int) int { return int(v.Indices[i]) }
	}
	geo := &primitiveGeometry{
		positions: make([]float32, count*3), colors: make([]float32, count*3),
		normals: make([]float32, count*3), uvs: make([]float32, count*2), vertexCount: count,
	}
	hasNormals, hasUVs := len(v.Normals) >= source*3, len(v.UVs) >= source*2
	hasColors := len(v.Colors) >= source*4
	if hasColors {
		geo.tints = make([]float32, count*4)
	}
	for i := range count {
		from := at(i)
		for axis := range 3 {
			geo.positions[i*3+axis] = float32(v.Positions[from*3+axis])
			geo.colors[i*3+axis] = 1
			if hasNormals {
				geo.normals[i*3+axis] = float32(v.Normals[from*3+axis])
			}
		}
		if hasColors {
			for lane, value := range v.Colors[from*4 : from*4+4] {
				geo.tints[i*4+lane] = max(float32(value), 0)
			}
		}
		if hasUVs {
			geo.uvs[i*2], geo.uvs[i*2+1] = float32(v.UVs[from*2]), float32(v.UVs[from*2+1])
		}
	}
	if !hasNormals {
		for i := 0; i < len(geo.positions); i += 9 {
			p := geo.positions[i : i+9]
			normal := triangleNormal([3]float32(p[0:3]), [3]float32(p[3:6]), [3]float32(p[6:9]))
			for corner := range 3 {
				copy(geo.normals[i+corner*3:], normal[:])
			}
		}
	}
	return geo
}

// noTint is the opacity in the color stream of a mesh whose vertices do not tint
// the material. vs_main of litWGSL tests its sign.
const noTint = -1

// vertexColorStream packs the colors of a mesh for litWGSL, four floats per vertex.
// Without linear, the renderer multiplies material colors as they are authored, in
// sRGB, so the linear vertex colors are encoded to match.
func vertexColorStream(geo *primitiveGeometry, linear bool) []float32 {
	if geo.tints == nil {
		return withoutTint(geo.colors)
	}
	if linear {
		return geo.tints
	}
	out := slices.Clone(geo.tints)
	for i, value := range out {
		if i%4 != 3 {
			out[i] = float32(encodeSRGB(float64(value)))
		}
	}
	return out
}

// withoutTint adds the lane that says that these colors tint nothing.
func withoutTint(colors []float32) []float32 {
	out := make([]float32, 0, len(colors)/3*4)
	for i := 0; i+2 < len(colors); i += 3 {
		out = append(out, colors[i], colors[i+1], colors[i+2], noTint)
	}
	return out
}

// meshVerticesBounds returns the cull radius around the local origin, which is
// where the cull shader puts the sphere, and the middle of the bounding box.
func meshVerticesBounds(positions []float32) (radius float32, center [3]float64) {
	lo, hi, most := [3]float64{}, [3]float64{}, 0.0
	for i := 0; i+2 < len(positions); i += 3 {
		sum := 0.0
		for axis := range 3 {
			p := float64(positions[i+axis])
			if i == 0 {
				lo[axis], hi[axis] = p, p
			}
			lo[axis], hi[axis] = math.Min(lo[axis], p), math.Max(hi[axis], p)
			sum += float64(p * p)
		}
		most = math.Max(most, sum)
	}
	for axis := range center {
		center[axis] = lo[axis]/2 + hi[axis]/2
	}
	return float32(math.Sqrt(most) * primitiveCullRadiusMargin), center
}

// meshVerticesHash fingerprints the data, so equal meshes share one upload and a
// caller that rebuilds the bundle every frame uploads once.
func meshVerticesHash(v *engine.RenderMeshVertices) uint64 {
	const prime = uint64(1099511628211)
	hash := uint64(14695981039346656037)
	mix := func(value uint64) {
		hash = (hash ^ value) * prime
		hash ^= hash >> 32
	}
	for _, stream := range [][]float64{v.Positions, v.Normals, v.UVs, v.Colors} {
		mix(uint64(len(stream)))
		for _, value := range stream {
			mix(math.Float64bits(value))
		}
	}
	mix(uint64(len(v.Indices)))
	for _, index := range v.Indices {
		mix(uint64(index))
	}
	return hash
}

// pickMeshGeometry returns the triangles and the bounding radius of a mesh for
// one click, or nil when the mesh draws nothing.
func pickMeshGeometry(mesh *engine.RenderInstancedMesh) (*primitiveGeometry, float32) {
	if mesh.Vertices != nil {
		if !mesh.Vertices.Valid() {
			return nil, 0
		}
		geo := meshVerticesGeometry(mesh.Vertices)
		radius, _ := meshVerticesBounds(geo.positions)
		return geo, radius
	}
	params := normalizePrimitiveParams(primitiveParamsForInstancedMesh(*mesh))
	return primitiveForParams(params), primitiveCullRadius(params)
}
