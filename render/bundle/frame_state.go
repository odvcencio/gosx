package bundle

import (
	"bytes"
	"encoding/binary"
	"math"
	"strconv"
	"unsafe"

	"m31labs.dev/gosx/engine"
)

// meshFrameState caches every value Frame needs for one InstancedMesh draw
// slot. The Renderer keeps one entry per slot and reuses it across frames.
// A slot whose geometry parameters do not change keeps its cache key, its
// primitive buffers, its material, and its cull buffers. A static scene
// therefore formats no strings and allocates nothing per frame.
//
// Frame fills the slice once through prepareMeshStates, then the cull pass,
// the shadow passes, and the main pass all read from it. That replaces the
// four to five key rebuilds per mesh per frame the renderer used to do.
type meshFrameState struct {
	// params holds the normalized primitive parameters. Comparing it against
	// the incoming parameters tells prepareMeshStates whether the cached key
	// and the cached resources still apply.
	params  primitiveParams
	key     string
	haveKey bool

	prim *primitiveResources
	cull *cullResources
	mat  *materialResources

	fp     materialFingerprint
	haveFP bool

	// skinHash fingerprints the encoded joint indices, weights, and bind
	// pose last uploaded for this slot. ensureSkinBuffers caches purely
	// by slot key, so a changed skin in the same slot must evict the
	// cached buffers or the new mesh keeps the old skinning.
	skinHash     uint64
	haveSkinHash bool

	// radius is the unscaled bounding-sphere radius of the primitive. The cull
	// shader multiplies it by each instance's conservative Frobenius bound.
	radius        float32
	pickBase      uint32
	instanceCount int
	vertexCount   int
	skinned       bool
	castShadow    bool
	// staticShadow is true when the mesh casts into the static shadow layer
	// instead of the cascades. See static_shadow.go.
	staticShadow bool
	// drawable is true when the slot has instances, transforms, and geometry.
	drawable bool
}

// prepareMeshStates refreshes the per-slot cache for every InstancedMesh in
// the bundle. It creates primitive buffers, material bind groups, and cull
// buffers on first sight and reuses them afterwards. Call it before the first
// render pass: ensureMaterial writes a uniform buffer, and a queue write
// inside an open pass is illegal.
func (r *Renderer) prepareMeshStates(b engine.RenderBundle) error {
	meshes := b.InstancedMeshes
	if cap(r.meshStates) < len(meshes) {
		grown := make([]meshFrameState, len(meshes))
		copy(grown, r.meshStates)
		r.meshStates = grown
	}
	r.meshStates = r.meshStates[:len(meshes)]
	r.materialFPs.reset(len(b.Materials))
	for i := range meshes {
		im := &meshes[i]
		st := &r.meshStates[i]
		st.instanceCount = im.InstanceCount
		st.skinned = isSkinnedMesh(*im)
		st.castShadow = im.CastShadow
		st.staticShadow = im.StaticShadow
		st.drawable = false
		st.pickBase = r.pickBaseForMesh(i)
		if im.InstanceCount <= 0 || len(im.Transforms) == 0 {
			continue
		}
		params := normalizePrimitiveParams(primitiveParamsForInstancedMesh(*im))
		if !st.haveKey || st.params != params {
			st.params = params
			st.key = instancedMeshKeyForParams(i, params)
			st.radius = primitiveCullRadius(params)
			st.prim = nil
			st.cull = nil
			st.haveKey = true
		}
		if st.key == "" {
			continue
		}
		if st.prim == nil {
			prim, err := r.ensurePrimitive(params)
			if err != nil {
				return err
			}
			st.prim = prim
		}
		if st.prim == nil || st.prim.vertexCount == 0 {
			continue
		}
		st.vertexCount = st.prim.vertexCount
		if isSkinnedMesh(*im) {
			hash := skinDataHash(*im, st.vertexCount)
			if !st.haveSkinHash || st.skinHash != hash {
				if old, ok := r.skinCache[st.key]; ok && old != nil {
					if old.joints != nil {
						old.joints.Destroy()
					}
					if old.weights != nil {
						old.weights.Destroy()
					}
					if old.bindPose != nil {
						old.bindPose.Destroy()
					}
					delete(r.skinCache, st.key)
				}
				st.skinHash = hash
				st.haveSkinHash = true
			}
		}
		fp := r.materialFPs.lookup(b.Materials, im.MaterialIndex)
		if !st.haveFP || st.mat == nil || st.fp != fp {
			mat, err := r.ensureMaterial(fp)
			if err != nil {
				return err
			}
			st.fp = fp
			st.mat = mat
			st.haveFP = true
		}
		if st.cull == nil || st.cull.capacity < im.InstanceCount ||
			(st.castShadow && st.cull.casters[0] == nil) {
			cull, err := r.ensureCullResources(st.key, im.InstanceCount, st.castShadow)
			if err != nil {
				return err
			}
			st.cull = cull
		}
		st.drawable = true
	}
	return nil
}

// skinDataHash fingerprints the exact bytes ensureSkinBuffers would upload
// for this mesh, so any change to joints, weights, or bind pose changes it.
func skinDataHash(im engine.RenderInstancedMesh, vertexCount int) uint64 {
	const fnvOffset64 = uint64(14695981039346656037)
	const fnvPrime64 = uint64(1099511628211)
	h := fnvOffset64
	mixU32 := func(u uint32) {
		h = (h ^ uint64(byte(u))) * fnvPrime64
		h = (h ^ uint64(byte(u>>8))) * fnvPrime64
		h = (h ^ uint64(byte(u>>16))) * fnvPrime64
		h = (h ^ uint64(byte(u>>24))) * fnvPrime64
	}
	mixZeros := func(u32Count int) {
		for i := 0; i < u32Count; i++ {
			mixU32(0)
		}
	}
	jointWords := vertexCount * 4
	neededJoints := min(len(im.JointIndices), jointWords)
	for i := 0; i < neededJoints; i++ {
		mixU32(im.JointIndices[i])
	}
	mixZeros(jointWords - neededJoints)

	if len(im.Weights) == 0 {
		one := math.Float32bits(1)
		for i := 0; i < vertexCount; i++ {
			mixU32(one)
			mixU32(0)
			mixU32(0)
			mixU32(0)
		}
	} else {
		neededWeights := min(len(im.Weights), jointWords)
		for i := 0; i < neededWeights; i++ {
			mixU32(math.Float32bits(float32(im.Weights[i])))
		}
		mixZeros(jointWords - neededWeights)
	}

	poseWords := vertexCount * 16
	if len(im.BindPose) > 0 {
		neededPose := min(len(im.BindPose), poseWords)
		for i := 0; i < neededPose; i++ {
			mixU32(math.Float32bits(float32(im.BindPose[i])))
		}
		mixZeros(poseWords - neededPose)
	} else {
		one := math.Float32bits(1)
		for i := 0; i < vertexCount; i++ {
			for j := 0; j < 16; j++ {
				if j == 0 || j == 5 || j == 10 || j == 15 {
					mixU32(one)
				} else {
					mixU32(0)
				}
			}
		}
	}
	return h
}

// instancedMeshKeyForParams composes the cull/skin cache key for one draw slot
// from its already-normalized primitive parameters. It avoids fmt.Sprintf so
// the key costs one string concat instead of a reflection-driven format.
func instancedMeshKeyForParams(idx int, params primitiveParams) string {
	key := primitiveCacheKey(params)
	if key == "" {
		return ""
	}
	return strconv.Itoa(idx) + ":" + key
}

// holds reports whether inputBuf already has these instances. It compares every
// transform with a copy of what was uploaded, 128 bytes per instance. That is
// exact, it stops at the first difference, and in a still scene with 10,000
// instances a frame takes a third less time than with bytesHash64.
func (c *cullResources) holds(transforms []float64, instanceCount int, pickBase uint32) bool {
	return c.haveUpload && c.uploadedCount == instanceCount && c.uploadedPickBase == pickBase &&
		bytes.Equal(float64Bytes(c.uploaded), float64Bytes(liveTransforms(transforms, instanceCount)))
}

// remember records what was just written into inputBuf.
func (c *cullResources) remember(transforms []float64, instanceCount int, pickBase uint32) {
	c.uploaded = append(c.uploaded[:0], liveTransforms(transforms, instanceCount)...)
	c.uploadedCount = instanceCount
	c.uploadedPickBase = pickBase
	c.haveUpload = true
}

// liveTransforms cuts transforms to the ones that instanceRecordInto reads.
func liveTransforms(transforms []float64, instanceCount int) []float64 {
	return transforms[:min(instanceCount*16, len(transforms))]
}

// float64Bytes views s as bytes, without a copy, for bytes.Equal and
// bytesHash64.
func float64Bytes(s []float64) []byte {
	return unsafe.Slice((*byte)(unsafe.Pointer(unsafe.SliceData(s))), len(s)*8)
}

// instanceScratch returns a Renderer-owned byte buffer of at least size bytes.
// Frame encodes instance records into it and hands it straight to WriteBuffer,
// which copies. The buffer grows one way, so steady-state frames allocate
// nothing.
func (r *Renderer) instanceScratch(size int) []byte {
	if cap(r.instanceEncodeScratch) < size {
		r.instanceEncodeScratch = make([]byte, size+size/4)
	}
	return r.instanceEncodeScratch[:size]
}

// instanceRecordInto packs one instance record per transform into dst. The
// first 64 bytes of each record are the column-major model matrix consumed by
// the render and culling pipelines; the trailing vec4<u32> carries the stable
// pick ID. dst must hold instanceCount*instanceRecordStride bytes.
func instanceRecordInto(dst []byte, transforms []float64, instanceCount int, pickBase uint32) {
	for inst := 0; inst < instanceCount; inst++ {
		record := dst[inst*instanceRecordStride : (inst+1)*instanceRecordStride]
		src := inst * 16
		if src+16 <= len(transforms) {
			for j, v := range transforms[src : src+16] {
				binary.LittleEndian.PutUint32(record[j*4:], math.Float32bits(float32(v)))
			}
		} else {
			for j := 0; j < 16; j++ {
				value := float64(0)
				if idx := src + j; idx < len(transforms) {
					value = transforms[idx]
				}
				binary.LittleEndian.PutUint32(record[j*4:], math.Float32bits(float32(value)))
			}
		}
		if pickBase != 0 {
			binary.LittleEndian.PutUint32(record[64:68], pickBase+uint32(inst))
		} else {
			binary.LittleEndian.PutUint32(record[64:68], 0)
		}
		binary.LittleEndian.PutUint32(record[68:72], 0)
		binary.LittleEndian.PutUint32(record[72:76], 0)
		binary.LittleEndian.PutUint32(record[76:80], 0)
	}
}

// putFloat32s writes src as little-endian float32 words into dst. dst must
// hold len(src)*4 bytes.
func putFloat32s(dst []byte, src []float32) {
	for i, f := range src {
		binary.LittleEndian.PutUint32(dst[i*4:], math.Float32bits(f))
	}
}
