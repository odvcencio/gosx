package physics

import (
	"encoding/binary"
	"math"
	"sort"
)

// GPUColliderKind identifies the analytical collider primitive stored in a
// GPUColliderRecord. The numeric values match the Elio/GoSX GPU collider
// buffer contract.
type GPUColliderKind uint32

const (
	GPUColliderPlane   GPUColliderKind = 0
	GPUColliderSphere  GPUColliderKind = 1
	GPUColliderCapsule GPUColliderKind = 2
	GPUColliderBox     GPUColliderKind = 3
)

const (
	// GPUColliderRecordBytes is the exact packed byte size of one
	// GPUColliderRecord (3 × vec4<f32> = 12 × float32 = 48 bytes).
	GPUColliderRecordBytes = 48

	// DefaultGPUColliderStiffness is the default contact penalty stiffness (kc)
	// written into GPUColliderRecord.C[0] when GPUColliderExportOptions.Stiffness
	// is zero.
	DefaultGPUColliderStiffness float32 = 1000.0

	// DefaultGPUColliderFriction is the default Coulomb friction coefficient
	// (mu_f) written into GPUColliderRecord.C[1] when neither the collider's
	// body nor GPUColliderExportOptions supplies a positive value.
	DefaultGPUColliderFriction float32 = 0.5

	// DefaultGPUColliderContactRadius is the default contact thickness (rc)
	// written into GPUColliderRecord.C[2] when
	// GPUColliderExportOptions.ContactRadius is zero.
	DefaultGPUColliderContactRadius float32 = 0.01
)

// GPUColliderRecord is the 48-byte (3 × vec4<f32>) analytical collider record
// consumed by GPU deformable collision kernels (matching render/compute's
// ColliderBufferKey and GPUColliderStride = 48):
//
//   - A: xyz = center (sphere/box) / capsule p0 / plane normal, w = float32(kind)
//   - B: xyz = capsule p1 / box halfExtents / plane point,      w = radius
//   - C: x = stiffness (kc), y = friction (mu_f), z = contactRadius (rc), w = bodyID/flags
type GPUColliderRecord struct {
	A [4]float32
	B [4]float32
	C [4]float32
}

// GPUColliderExportOptions controls which colliders World.ExportGPUColliders
// exports and the default contact material parameters packed into each record.
type GPUColliderExportOptions struct {
	// Mask filters colliders by collision layer (same rule as QueryFilter.Mask).
	// Zero means LayerAll.
	Mask uint32
	// IncludeTriggers exports trigger colliders when true. By default triggers
	// are skipped.
	IncludeTriggers bool
	// ExcludeStatic skips static colliders (world colliders and static bodies).
	ExcludeStatic bool
	// ExcludeKinematic skips non-character kinematic body colliders.
	ExcludeKinematic bool
	// ExcludeDynamic skips dynamic body colliders.
	ExcludeDynamic bool
	// ExcludeCharacters skips character controller capsules.
	ExcludeCharacters bool
	// Stiffness overrides C.x (kc). Zero uses DefaultGPUColliderStiffness.
	Stiffness float32
	// DefaultFriction overrides C.y (mu_f) when a body does not specify a
	// positive friction. Zero uses DefaultGPUColliderFriction.
	DefaultFriction float32
	// ContactRadius overrides C.z (rc). Zero uses DefaultGPUColliderContactRadius.
	ContactRadius float32
	// MaxColliders caps the number of exported records. Zero means unbounded.
	MaxColliders int
}

type gpuColliderCandidate struct {
	sortID        string
	bodyIndex     int
	colliderIndex int
	record        GPUColliderRecord
}

// ExportGPUColliders appends active analytical colliders (planes, spheres,
// capsules, boxes) from static, kinematic, dynamic bodies, and character
// controller capsules into dst in deterministic ID order.
//
// Ordering is strictly deterministic across runs: unnamed world colliders sort
// first by collider registration index, followed by body/character colliders
// sorted lexicographically by Body.ID (tie-broken by body registration index,
// then collider registration index).
func (w *World) ExportGPUColliders(dst []GPUColliderRecord, opts GPUColliderExportOptions) []GPUColliderRecord {
	if w == nil {
		return dst
	}

	mask := opts.Mask
	if mask == 0 {
		mask = LayerAll
	}
	stiffness := opts.Stiffness
	if stiffness <= 0 {
		stiffness = DefaultGPUColliderStiffness
	}
	defaultFriction := opts.DefaultFriction
	if defaultFriction <= 0 {
		defaultFriction = DefaultGPUColliderFriction
	}
	contactRadius := opts.ContactRadius
	if contactRadius <= 0 {
		contactRadius = DefaultGPUColliderContactRadius
	}

	// Map character colliders so ExcludeKinematic and ExcludeCharacters can be
	// controlled independently and so any character capsule is guaranteed to be
	// exported once even if queried via w.characters.
	charByCollider := make(map[*Collider]*Character, len(w.characters))
	for _, ch := range w.characters {
		if ch != nil && ch.collider != nil {
			charByCollider[ch.collider] = ch
		}
	}

	candidates := make([]gpuColliderCandidate, 0, len(w.colliders))
	seen := make(map[*Collider]struct{}, len(w.colliders))

	addCollider := func(col *Collider, ch *Character) {
		if col == nil || col.invalid != nil {
			return
		}
		if _, dup := seen[col]; dup {
			return
		}
		seen[col] = struct{}{}

		if col.IsTrigger && !opts.IncludeTriggers {
			return
		}
		if col.layer&mask == 0 {
			return
		}

		isChar := ch != nil
		if isChar {
			if opts.ExcludeCharacters {
				return
			}
		} else if col.Body == nil || col.Body.IsStatic() {
			if opts.ExcludeStatic {
				return
			}
		} else if col.Body.IsKinematic {
			if opts.ExcludeKinematic {
				return
			}
		} else if col.Body.IsDynamic() {
			if opts.ExcludeDynamic {
				return
			}
		}

		friction := defaultFriction
		if col.Body != nil && col.Body.Friction > 0 {
			friction = float32(col.Body.Friction)
		}

		bodyIndex := 0
		sortID := ""
		if col.Body != nil {
			bodyIndex = col.Body.index
			sortID = col.Body.ID
		}
		if isChar && sortID == "" {
			sortID = ch.ID
		}

		rec, ok := encodeGPUCollider(col, stiffness, friction, contactRadius, bodyIndex)
		if !ok {
			return
		}

		candidates = append(candidates, gpuColliderCandidate{
			sortID:        sortID,
			bodyIndex:     bodyIndex,
			colliderIndex: col.index,
			record:        rec,
		})
	}

	for _, col := range w.colliders {
		addCollider(col, charByCollider[col])
	}
	for _, ch := range w.characters {
		if ch != nil && ch.collider != nil {
			addCollider(ch.collider, ch)
		}
	}

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].sortID != candidates[j].sortID {
			return candidates[i].sortID < candidates[j].sortID
		}
		if candidates[i].bodyIndex != candidates[j].bodyIndex {
			return candidates[i].bodyIndex < candidates[j].bodyIndex
		}
		return candidates[i].colliderIndex < candidates[j].colliderIndex
	})

	limit := len(candidates)
	if opts.MaxColliders > 0 && limit > opts.MaxColliders {
		limit = opts.MaxColliders
	}
	for i := 0; i < limit; i++ {
		dst = append(dst, candidates[i].record)
	}
	return dst
}

func encodeGPUCollider(c *Collider, stiffness, friction, contactRadius float32, bodyID int) (GPUColliderRecord, bool) {
	var rec GPUColliderRecord
	rec.C = [4]float32{stiffness, friction, contactRadius, float32(bodyID)}

	switch c.Shape {
	case ShapePlane:
		normal, dist := c.Plane()
		point := normal.Mul(dist)
		rec.A = [4]float32{float32(normal.X), float32(normal.Y), float32(normal.Z), float32(GPUColliderPlane)}
		rec.B = [4]float32{float32(point.X), float32(point.Y), float32(point.Z), 0}
		return rec, true
	case ShapeSphere:
		center := c.WorldCenter()
		radius := math.Abs(c.Radius)
		rec.A = [4]float32{float32(center.X), float32(center.Y), float32(center.Z), float32(GPUColliderSphere)}
		rec.B = [4]float32{0, 0, 0, float32(radius)}
		return rec, true
	case ShapeCapsule:
		p0, p1 := c.CapsuleAxisEndpoints()
		radius := math.Abs(c.Radius)
		rec.A = [4]float32{float32(p0.X), float32(p0.Y), float32(p0.Z), float32(GPUColliderCapsule)}
		rec.B = [4]float32{float32(p1.X), float32(p1.Y), float32(p1.Z), float32(radius)}
		return rec, true
	case ShapeBox:
		center := c.WorldCenter()
		half := c.halfExtents()
		rec.A = [4]float32{float32(center.X), float32(center.Y), float32(center.Z), float32(GPUColliderBox)}
		rec.B = [4]float32{float32(half.X), float32(half.Y), float32(half.Z), 0}
		return rec, true
	default:
		return GPUColliderRecord{}, false
	}
}

// MarshalGPUCollidersBytes packs records into a tightly packed little-endian
// byte buffer of len(records) * 48 bytes (3 × vec4<f32> per record), suitable
// for direct Queue.WriteBuffer upload to a GPU storage buffer.
func MarshalGPUCollidersBytes(records []GPUColliderRecord) []byte {
	if len(records) == 0 {
		return nil
	}
	out := make([]byte, len(records)*GPUColliderRecordBytes)
	for i, r := range records {
		base := i * GPUColliderRecordBytes
		putVec4LE(out[base+0:base+16], r.A)
		putVec4LE(out[base+16:base+32], r.B)
		putVec4LE(out[base+32:base+48], r.C)
	}
	return out
}

func putVec4LE(dst []byte, v [4]float32) {
	binary.LittleEndian.PutUint32(dst[0:4], math.Float32bits(v[0]))
	binary.LittleEndian.PutUint32(dst[4:8], math.Float32bits(v[1]))
	binary.LittleEndian.PutUint32(dst[8:12], math.Float32bits(v[2]))
	binary.LittleEndian.PutUint32(dst[12:16], math.Float32bits(v[3]))
}
