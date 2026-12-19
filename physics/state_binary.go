package physics

import (
	"encoding/binary"
	"errors"
	"slices"

	"m31labs.dev/gosx/det"
)

const (
	binarySnapshotMagic   = "GSXP"
	binarySnapshotVersion = uint32(2)
	// V3 appends a flags word to the V2 header. Keep writing V2 for
	// default worlds so existing replay bytes and digests stay stable.
	binarySnapshotV3     = uint32(3)
	binaryDynamicCCD     = uint32(1)
	binaryHeaderSizeV1   = 4 + 4 + 8 + 8 + 4*5  // 44 bytes
	binaryHeaderSize     = 4 + 4 + 8 + 8 + 4*6  // 48 bytes
	binaryBodyFixedSize  = 4 + 4 + 19*8 + 1 + 8 // 169 bytes + len(ID)
	binaryCharFixedSize  = 4 + 4 + 19*8 + 1 + 4 + 2*8 + 1 + 8
	binaryContactPtsHdr  = 4 + 4 + 1
	binaryContactPtSize  = 9 * 8 // LocalA(3)+LocalB(3)+Normal(1)+Tangent(2)
	binaryConstraintSize = 1 + 21*8 + 1
)

var (
	errBinaryNilWorld  = errors.New("physics: nil world")
	errBinaryCorrupt   = errors.New("physics: corrupt binary snapshot")
	errBinaryVersion   = errors.New("physics: unsupported binary snapshot version")
	errBinaryTruncated = errors.New("physics: truncated binary snapshot")
	errBinaryTrailing  = errors.New("physics: unexpected trailing bytes in binary snapshot")
)

const (
	binConstraintNone uint8 = iota
	binConstraintDistance
	binConstraintPoint
	binConstraintHinge
	binConstraintFixed
	binConstraintPrismatic
	binConstraintConeTwist
	binConstraintSpring
)

func constraintBinaryKind(c Constraint) uint8 {
	switch c.(type) {
	case *DistanceConstraint:
		return binConstraintDistance
	case *PointConstraint:
		return binConstraintPoint
	case *HingeConstraint:
		return binConstraintHinge
	case *FixedConstraint:
		return binConstraintFixed
	case *PrismaticConstraint:
		return binConstraintPrismatic
	case *ConeTwistConstraint:
		return binConstraintConeTwist
	case *SpringConstraint:
		return binConstraintSpring
	default:
		return binConstraintNone
	}
}

// BinarySize returns the exact byte length AppendBinary will write for the
// current world state. Pre-sizing a buffer to BinarySize() keeps AppendBinary
// allocation-free.
func (w *World) BinarySize() int {
	if w == nil {
		return 0
	}
	size := binaryHeaderSize
	if w.dynamicCCD {
		size += 4
	}
	for _, body := range w.bodies {
		if body != nil {
			size += binaryBodyFixedSize + len(body.ID)
		}
	}
	for _, c := range w.characters {
		if c != nil {
			size += binaryCharFixedSize + len(c.ID)
		}
	}
	size += len(w.triggerPairs) * 8
	if len(w.contactCache) > 0 {
		//gosx:allow map-range computes byte size by summing independent entry lengths
		for _, cm := range w.contactCache {
			if cm != nil && cm.Count > 0 {
				size += binaryContactPtsHdr + cm.Count*binaryContactPtSize
			}
		}
	}
	size += len(w.constraints) * binaryConstraintSize
	size += len(w.ignoredPairs) * 8
	return size
}

// MarshalBinary encodes the full deterministic simulation state (bodies,
// velocities, sleeping, characters, triggers, warm-start contacts, and
// constraints) into a compact little-endian binary snapshot.
func (w *World) MarshalBinary() ([]byte, error) {
	if w == nil {
		return nil, errBinaryNilWorld
	}
	buf := make([]byte, 0, w.BinarySize())
	return w.AppendBinary(buf)
}

// AppendBinary appends the binary snapshot of the world state to dst and
// returns the extended slice. It allocates nothing when cap(dst)-len(dst) is
// at least BinarySize().
func (w *World) AppendBinary(dst []byte) ([]byte, error) {
	if w == nil {
		return dst, errBinaryNilWorld
	}

	var nBodies uint32
	for _, b := range w.bodies {
		if b != nil {
			nBodies++
		}
	}
	var nChars uint32
	for _, c := range w.characters {
		if c != nil {
			nChars++
		}
	}
	nTriggers := uint32(len(w.triggerPairs))

	w.binaryContactKeys = w.binaryContactKeys[:0]
	if len(w.contactCache) > 0 {
		//gosx:allow map-range keys are sorted immediately below for deterministic encoding
		for k, cm := range w.contactCache {
			if cm != nil && cm.Count > 0 {
				w.binaryContactKeys = append(w.binaryContactKeys, k)
			}
		}
		slices.SortFunc(w.binaryContactKeys, compareContactCacheKeys)
	}
	nContacts := uint32(len(w.binaryContactKeys))
	nConstraints := uint32(len(w.constraints))
	w.binaryIgnoredKeys = w.binaryIgnoredKeys[:0]
	if len(w.ignoredPairs) > 0 {
		//gosx:allow map-range keys are sorted immediately below for deterministic encoding
		for k := range w.ignoredPairs {
			w.binaryIgnoredKeys = append(w.binaryIgnoredKeys, k)
		}
		slices.SortFunc(w.binaryIgnoredKeys, compareBodyPairKeys)
	}
	nIgnored := uint32(len(w.binaryIgnoredKeys))

	dst = append(dst, binarySnapshotMagic...)
	version := binarySnapshotVersion
	if w.dynamicCCD {
		version = binarySnapshotV3
	}
	dst = binary.LittleEndian.AppendUint32(dst, version)
	dst = binary.LittleEndian.AppendUint64(dst, w.steps)
	dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(w.accumulator))
	dst = binary.LittleEndian.AppendUint32(dst, nBodies)
	dst = binary.LittleEndian.AppendUint32(dst, nChars)
	dst = binary.LittleEndian.AppendUint32(dst, nTriggers)
	dst = binary.LittleEndian.AppendUint32(dst, nContacts)
	dst = binary.LittleEndian.AppendUint32(dst, nConstraints)
	dst = binary.LittleEndian.AppendUint32(dst, nIgnored)
	if w.dynamicCCD {
		dst = binary.LittleEndian.AppendUint32(dst, binaryDynamicCCD)
	}

	for _, body := range w.bodies {
		if body == nil {
			continue
		}
		dst = binary.LittleEndian.AppendUint32(dst, uint32(body.index))
		dst = binary.LittleEndian.AppendUint32(dst, uint32(len(body.ID)))
		dst = append(dst, body.ID...)
		dst = appendVec3Bits(dst, body.Position)
		dst = appendQuatBits(dst, body.Rotation)
		dst = appendVec3Bits(dst, body.Velocity)
		dst = appendVec3Bits(dst, body.AngularVelocity)
		dst = appendVec3Bits(dst, body.force)
		dst = appendVec3Bits(dst, body.torque)
		if body.sleeping {
			dst = append(dst, 1)
		} else {
			dst = append(dst, 0)
		}
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(body.sleepTimer))
	}

	for _, ch := range w.characters {
		if ch == nil {
			continue
		}
		dst = binary.LittleEndian.AppendUint32(dst, uint32(ch.index))
		dst = binary.LittleEndian.AppendUint32(dst, uint32(len(ch.ID)))
		dst = append(dst, ch.ID...)
		dst = appendVec3Bits(dst, ch.body.Position)
		dst = appendVec3Bits(dst, ch.velocity)
		if ch.grounded {
			dst = append(dst, 1)
		} else {
			dst = append(dst, 0)
		}
		dst = appendVec3Bits(dst, ch.groundNormal)
		groundIdx := int32(0)
		if ch.ground != nil {
			groundIdx = int32(ch.ground.index)
		}
		dst = binary.LittleEndian.AppendUint32(dst, uint32(groundIdx))
		dst = appendVec3Bits(dst, ch.groundAnchor)
		dst = appendQuatBits(dst, ch.groundRotation)
		dst = appendVec3Bits(dst, ch.inherited)
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(ch.airTime))
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(ch.jumpTimer))
		if ch.jumped {
			dst = append(dst, 1)
		} else {
			dst = append(dst, 0)
		}
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(ch.TotalHeight()))
	}

	for _, pair := range w.triggerPairs {
		dst = binary.LittleEndian.AppendUint32(dst, uint32(pair.triggerIndex))
		dst = binary.LittleEndian.AppendUint32(dst, uint32(pair.otherIndex))
	}

	for _, k := range w.binaryContactKeys {
		cm := w.contactCache[k]
		dst = binary.LittleEndian.AppendUint32(dst, uint32(k.a))
		dst = binary.LittleEndian.AppendUint32(dst, uint32(k.b))
		count := cm.Count
		if count > len(cm.Points) {
			count = len(cm.Points)
		}
		dst = append(dst, uint8(count))
		for i := 0; i < count; i++ {
			p := cm.Points[i]
			dst = appendVec3Bits(dst, p.LocalA)
			dst = appendVec3Bits(dst, p.LocalB)
			dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(p.NormalImpulse))
			dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(p.TangentImpulse[0]))
			dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(p.TangentImpulse[1]))
		}
	}

	for _, c := range w.constraints {
		kind := constraintBinaryKind(c)
		var st ConstraintState
		if codec, ok := c.(constraintStateCodec); ok {
			st = codec.captureState()
		}
		dst = append(dst, kind)
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(st.Scalar))
		dst = appendVec3Bits(dst, st.VecA)
		dst = appendVec3Bits(dst, st.VecB)
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(st.Angular2[0]))
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(st.Angular2[1]))
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(st.Motor))
		dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(st.Limit))
		var flags uint8
		if st.RefReady {
			flags |= 1 << 0
		}
		if st.PoseReady {
			flags |= 1 << 1
		}
		dst = append(dst, flags)
		dst = appendVec3Bits(dst, st.RefA)
		dst = appendVec3Bits(dst, st.RefB)
		dst = appendQuatBits(dst, st.RelativeRotation)
	}

	for _, pair := range w.binaryIgnoredKeys {
		dst = binary.LittleEndian.AppendUint32(dst, uint32(pair.a))
		dst = binary.LittleEndian.AppendUint32(dst, uint32(pair.b))
	}

	return dst, nil
}

// UnmarshalBinary restores a binary snapshot produced by MarshalBinary or
// AppendBinary directly into the world without heap allocations.
func (w *World) UnmarshalBinary(data []byte) error {
	if w == nil {
		return errBinaryNilWorld
	}
	if len(data) < binaryHeaderSizeV1 {
		return errBinaryTruncated
	}
	if string(data[:4]) != binarySnapshotMagic {
		return errBinaryCorrupt
	}
	version := binary.LittleEndian.Uint32(data[4:8])
	pos := binaryHeaderSizeV1
	nIgnored := 0
	switch version {
	case 1:
	case binarySnapshotVersion, binarySnapshotV3:
		if len(data) < binaryHeaderSize {
			return errBinaryTruncated
		}
		nIgnored = int(binary.LittleEndian.Uint32(data[44:48]))
		pos = binaryHeaderSize
		if version == binarySnapshotV3 {
			if len(data) < pos+4 {
				return errBinaryTruncated
			}
			if binary.LittleEndian.Uint32(data[pos:pos+4]) != binaryDynamicCCD {
				return errBinaryCorrupt
			}
			pos += 4
		}
	default:
		return errBinaryVersion
	}

	steps := binary.LittleEndian.Uint64(data[8:16])
	accumulator := det.Float64frombits(binary.LittleEndian.Uint64(data[16:24]))
	nBodies := int(binary.LittleEndian.Uint32(data[24:28]))
	nChars := int(binary.LittleEndian.Uint32(data[28:32]))
	nTriggers := int(binary.LittleEndian.Uint32(data[32:36]))
	nContacts := int(binary.LittleEndian.Uint32(data[36:40]))
	nConstraints := int(binary.LittleEndian.Uint32(data[40:44]))

	if nBodies < 0 || nChars < 0 || nTriggers < 0 || nContacts < 0 || nConstraints < 0 || nIgnored < 0 {
		return errBinaryCorrupt
	}

	// Pre-validate body section length + rest minimum before mutating world.
	scanPos := pos
	for i := 0; i < nBodies; i++ {
		if scanPos+binaryBodyFixedSize > len(data) {
			return errBinaryTruncated
		}
		idLen := int(binary.LittleEndian.Uint32(data[scanPos+4 : scanPos+8]))
		if idLen < 0 || scanPos+binaryBodyFixedSize+idLen > len(data) {
			return errBinaryTruncated
		}
		scanPos += binaryBodyFixedSize + idLen
	}
	for i := 0; i < nChars; i++ {
		if scanPos+binaryCharFixedSize > len(data) {
			return errBinaryTruncated
		}
		idLen := int(binary.LittleEndian.Uint32(data[scanPos+4 : scanPos+8]))
		if idLen < 0 || scanPos+binaryCharFixedSize+idLen > len(data) {
			return errBinaryTruncated
		}
		scanPos += binaryCharFixedSize + idLen
	}
	if scanPos+nTriggers*8 > len(data) {
		return errBinaryTruncated
	}
	scanPos += nTriggers * 8
	for i := 0; i < nContacts; i++ {
		if scanPos+binaryContactPtsHdr > len(data) {
			return errBinaryTruncated
		}
		ptCount := int(data[scanPos+8])
		if ptCount > 4 {
			return errBinaryCorrupt
		}
		scanPos += binaryContactPtsHdr + ptCount*binaryContactPtSize
		if scanPos > len(data) {
			return errBinaryTruncated
		}
	}
	if scanPos+nConstraints*binaryConstraintSize > len(data) {
		return errBinaryTruncated
	}
	scanPos += nConstraints * binaryConstraintSize
	if scanPos+nIgnored*8 > len(data) {
		return errBinaryTruncated
	}
	scanPos += nIgnored * 8
	if scanPos != len(data) {
		return errBinaryTrailing
	}

	w.dynamicCCD = version == binarySnapshotV3
	w.steps = steps
	w.accumulator = accumulator
	w.broadphaseStep = 0
	w.queryBuilt = 0

	for i := 0; i < nBodies; i++ {
		idx := int(int32(binary.LittleEndian.Uint32(data[pos : pos+4])))
		idLen := int(binary.LittleEndian.Uint32(data[pos+4 : pos+8]))
		pos += 8
		idBytes := data[pos : pos+idLen]
		pos += idLen

		bodyPos := readVec3Bits(data[pos : pos+24])
		pos += 24
		bodyRot := readQuatBits(data[pos : pos+32])
		pos += 32
		bodyVel := readVec3Bits(data[pos : pos+24])
		pos += 24
		bodyAngVel := readVec3Bits(data[pos : pos+24])
		pos += 24
		force := readVec3Bits(data[pos : pos+24])
		pos += 24
		torque := readVec3Bits(data[pos : pos+24])
		pos += 24
		sleeping := data[pos] != 0
		pos++
		sleepTimer := det.Float64frombits(binary.LittleEndian.Uint64(data[pos : pos+8]))
		pos += 8

		body := w.findBodyByIndexOrID(idx, idBytes)
		if body == nil {
			continue
		}
		body.Position = bodyPos
		body.Rotation = restoredRotation(bodyRot)
		body.Velocity = bodyVel
		body.AngularVelocity = bodyAngVel
		body.force = force
		body.torque = torque
		if body.CanSleep {
			body.sleeping = sleeping
			body.sleepTimer = sleepTimer
		} else {
			body.sleeping = false
			body.sleepTimer = 0
		}
		body.refreshWorldInertia()
	}

	for i := 0; i < nChars; i++ {
		idx := int(int32(binary.LittleEndian.Uint32(data[pos : pos+4])))
		idLen := int(binary.LittleEndian.Uint32(data[pos+4 : pos+8]))
		pos += 8
		idBytes := data[pos : pos+idLen]
		pos += idLen

		chPos := readVec3Bits(data[pos : pos+24])
		pos += 24
		chVel := readVec3Bits(data[pos : pos+24])
		pos += 24
		grounded := data[pos] != 0
		pos++
		groundNormal := readVec3Bits(data[pos : pos+24])
		pos += 24
		groundIdx := int(int32(binary.LittleEndian.Uint32(data[pos : pos+4])))
		pos += 4
		groundAnchor := readVec3Bits(data[pos : pos+24])
		pos += 24
		groundRot := readQuatBits(data[pos : pos+32])
		pos += 32
		inherited := readVec3Bits(data[pos : pos+24])
		pos += 24
		airTime := det.Float64frombits(binary.LittleEndian.Uint64(data[pos : pos+8]))
		pos += 8
		jumpTimer := det.Float64frombits(binary.LittleEndian.Uint64(data[pos : pos+8]))
		pos += 8
		jumped := data[pos] != 0
		pos++
		totalHeight := det.Float64frombits(binary.LittleEndian.Uint64(data[pos : pos+8]))
		pos += 8

		ch := w.findCharacterByIndexOrID(idx, idBytes)
		if ch == nil {
			continue
		}
		ground := w.findColliderByIndex(groundIdx)
		ch.applyState(CharacterState{
			Index:          idx,
			Position:       chPos,
			Velocity:       chVel,
			Grounded:       grounded,
			GroundNormal:   groundNormal,
			GroundCollider: groundIdx,
			GroundAnchor:   groundAnchor,
			GroundRotation: groundRot,
			Inherited:      inherited,
			AirTime:        airTime,
			JumpTimer:      jumpTimer,
			Jumped:         jumped,
			TotalHeight:    totalHeight,
		}, ground)
	}

	clear(w.triggerPairs)
	w.triggerPairs = w.triggerPairs[:0]
	for i := 0; i < nTriggers; i++ {
		trigIdx := int(int32(binary.LittleEndian.Uint32(data[pos : pos+4])))
		otherIdx := int(int32(binary.LittleEndian.Uint32(data[pos+4 : pos+8])))
		pos += 8
		trig := w.findColliderByIndex(trigIdx)
		other := w.findColliderByIndex(otherIdx)
		if trig == nil || other == nil {
			continue
		}
		w.triggerPairs = append(w.triggerPairs, makeTriggerPair(trig, other))
	}
	slices.SortFunc(w.triggerPairs, compareTriggerPairs)
	clear(w.triggerEvents)
	w.triggerEvents = w.triggerEvents[:0]

	if len(w.contactCache) > 0 {
		//gosx:allow map-range return pooled entries to cachePool on rollback
		for k, cm := range w.contactCache {
			delete(w.contactCache, k)
			if cm != nil {
				w.cachePool = append(w.cachePool, cm)
			}
		}
	}
	if nContacts > 0 && w.contactCache == nil {
		w.contactCache = make(map[contactCacheKey]*cachedManifold, nContacts)
	}
	for i := 0; i < nContacts; i++ {
		a := int(int32(binary.LittleEndian.Uint32(data[pos : pos+4])))
		b := int(int32(binary.LittleEndian.Uint32(data[pos+4 : pos+8])))
		ptCount := int(data[pos+8])
		pos += 9
		if b < a {
			a, b = b, a
		}
		cm := w.takeCacheEntry()
		cm.Count = ptCount
		for p := 0; p < ptCount; p++ {
			cm.Points[p] = cachedContactPoint{
				LocalA:        readVec3Bits(data[pos : pos+24]),
				LocalB:        readVec3Bits(data[pos+24 : pos+48]),
				NormalImpulse: det.Float64frombits(binary.LittleEndian.Uint64(data[pos+48 : pos+56])),
				TangentImpulse: [2]float64{
					det.Float64frombits(binary.LittleEndian.Uint64(data[pos+56 : pos+64])),
					det.Float64frombits(binary.LittleEndian.Uint64(data[pos+64 : pos+72])),
				},
			}
			pos += binaryContactPtSize
		}
		cm.touchedStep = w.steps
		w.contactCache[contactCacheKey{a: a, b: b}] = cm
	}

	for i := 0; i < nConstraints; i++ {
		_ = data[pos] // kind byte
		pos++
		st := ConstraintState{
			Scalar: det.Float64frombits(binary.LittleEndian.Uint64(data[pos : pos+8])),
			VecA:   readVec3Bits(data[pos+8 : pos+32]),
			VecB:   readVec3Bits(data[pos+32 : pos+56]),
			Angular2: [2]float64{
				det.Float64frombits(binary.LittleEndian.Uint64(data[pos+56 : pos+64])),
				det.Float64frombits(binary.LittleEndian.Uint64(data[pos+64 : pos+72])),
			},
			Motor: det.Float64frombits(binary.LittleEndian.Uint64(data[pos+72 : pos+80])),
			Limit: det.Float64frombits(binary.LittleEndian.Uint64(data[pos+80 : pos+88])),
		}
		flags := data[pos+88]
		st.RefReady = flags&(1<<0) != 0
		st.PoseReady = flags&(1<<1) != 0
		st.RefA = readVec3Bits(data[pos+89 : pos+113])
		st.RefB = readVec3Bits(data[pos+113 : pos+137])
		st.RelativeRotation = readQuatBits(data[pos+137 : pos+169])
		pos += binaryConstraintSize - 1
		if i < len(w.constraints) {
			if codec, ok := w.constraints[i].(constraintStateCodec); ok {
				codec.restoreState(st)
			}
		}
	}
	for i := nConstraints; i < len(w.constraints); i++ {
		if codec, ok := w.constraints[i].(constraintStateCodec); ok {
			codec.resetWarmStart()
		}
	}

	clear(w.ignoredPairs)
	if nIgnored > 0 && w.ignoredPairs == nil {
		w.ignoredPairs = make(map[bodyPairKey]struct{}, nIgnored)
	}
	for i := 0; i < nIgnored; i++ {
		a := int(int32(binary.LittleEndian.Uint32(data[pos : pos+4])))
		b := int(int32(binary.LittleEndian.Uint32(data[pos+4 : pos+8])))
		pos += 8
		w.ignoredPairs[orderedBodyPairKey(a, b)] = struct{}{}
	}

	return nil
}

func (w *World) findBodyByIndexOrID(index int, idBytes []byte) *RigidBody {
	lo, hi := 0, len(w.bodies)
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		b := w.bodies[mid]
		if b == nil || b.index < index {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < len(w.bodies) && w.bodies[lo] != nil && w.bodies[lo].index == index {
		return w.bodies[lo]
	}
	if len(idBytes) > 0 {
		for _, b := range w.bodies {
			if b != nil && b.ID == string(idBytes) {
				return b
			}
		}
	}
	return nil
}

func (w *World) findCharacterByIndexOrID(index int, idBytes []byte) *Character {
	lo, hi := 0, len(w.characters)
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		c := w.characters[mid]
		if c == nil || c.index < index {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < len(w.characters) && w.characters[lo] != nil && w.characters[lo].index == index {
		return w.characters[lo]
	}
	if len(idBytes) > 0 {
		for _, c := range w.characters {
			if c != nil && c.ID == string(idBytes) {
				return c
			}
		}
	}
	return nil
}

func (w *World) findColliderByIndex(index int) *Collider {
	if index <= 0 {
		return nil
	}
	lo, hi := 0, len(w.colliders)
	for lo < hi {
		mid := int(uint(lo+hi) >> 1)
		c := w.colliders[mid]
		if c == nil || c.index < index {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < len(w.colliders) && w.colliders[lo] != nil && w.colliders[lo].index == index {
		return w.colliders[lo]
	}
	return nil
}

func compareContactCacheKeys(a, b contactCacheKey) int {
	if a.a != b.a {
		return a.a - b.a
	}
	return a.b - b.b
}

func compareBodyPairKeys(a, b bodyPairKey) int {
	if a.a != b.a {
		return a.a - b.a
	}
	return a.b - b.b
}

func appendVec3Bits(dst []byte, v Vec3) []byte {
	dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(v.X))
	dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(v.Y))
	return binary.LittleEndian.AppendUint64(dst, det.Float64bits(v.Z))
}

func appendQuatBits(dst []byte, q Quat) []byte {
	dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(q.X))
	dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(q.Y))
	dst = binary.LittleEndian.AppendUint64(dst, det.Float64bits(q.Z))
	return binary.LittleEndian.AppendUint64(dst, det.Float64bits(q.W))
}

func readVec3Bits(b []byte) Vec3 {
	return Vec3{
		X: det.Float64frombits(binary.LittleEndian.Uint64(b[0:8])),
		Y: det.Float64frombits(binary.LittleEndian.Uint64(b[8:16])),
		Z: det.Float64frombits(binary.LittleEndian.Uint64(b[16:24])),
	}
}

func readQuatBits(b []byte) Quat {
	return Quat{
		X: det.Float64frombits(binary.LittleEndian.Uint64(b[0:8])),
		Y: det.Float64frombits(binary.LittleEndian.Uint64(b[8:16])),
		Z: det.Float64frombits(binary.LittleEndian.Uint64(b[16:24])),
		W: det.Float64frombits(binary.LittleEndian.Uint64(b[24:32])),
	}
}
