package animgraph

import (
	"encoding/binary"
	"fmt"
	"math"
)

const (
	inertializerSnapshotVersion    = uint16(1)
	inertializerSnapshotHeaderSize = 4 + 2 + 4 + 8 + 8 + 1
	inertializerSnapshotBoneSize   = 3*8 + 3*8 + 3*8 + 8 + 8
)

var inertializerSnapshotMagic = [4]byte{'I', 'N', 'R', 'Z'}

// InertializerSnapshot is an independent copy of an Inertializer's mutable
// state, suitable for deterministic replay or persistence.
type InertializerSnapshot struct {
	BoneCount   int
	Elapsed     float64
	Duration    float64
	Active      bool
	PosOffset   [][3]float64
	PosVelocity [][3]float64
	RotAxis     [][3]float64
	RotAngle    []float64
	RotVelocity []float64
}

// Snapshot returns a deep copy of the inertializer state.
func (in *Inertializer) Snapshot() InertializerSnapshot {
	if in == nil {
		return InertializerSnapshot{}
	}
	return InertializerSnapshot{
		BoneCount:   in.boneCount,
		Elapsed:     in.elapsed,
		Duration:    in.duration,
		Active:      in.active,
		PosOffset:   append([][3]float64(nil), in.posOff...),
		PosVelocity: append([][3]float64(nil), in.posVel...),
		RotAxis:     append([][3]float64(nil), in.rotAx...),
		RotAngle:    append([]float64(nil), in.rotAng...),
		RotVelocity: append([]float64(nil), in.rotVel...),
	}
}

// Restore replaces the inertializer state with a validated snapshot. The
// receiver must have been allocated for the snapshot's bone count.
func (in *Inertializer) Restore(s InertializerSnapshot) error {
	if in == nil {
		return fmt.Errorf("animgraph: restore inertializer snapshot into nil receiver")
	}
	if err := s.validate(); err != nil {
		return err
	}
	if in.boneCount != s.BoneCount {
		return fmt.Errorf("animgraph: inertializer bone count mismatch: receiver has %d, snapshot has %d", in.boneCount, s.BoneCount)
	}
	if len(in.posOff) != in.boneCount || len(in.posVel) != in.boneCount || len(in.rotAx) != in.boneCount || len(in.rotAng) != in.boneCount || len(in.rotVel) != in.boneCount {
		return fmt.Errorf("animgraph: inertializer has inconsistent internal bone arrays")
	}

	in.elapsed = s.Elapsed
	in.duration = s.Duration
	in.active = s.Active
	copy(in.posOff, s.PosOffset)
	copy(in.posVel, s.PosVelocity)
	copy(in.rotAx, s.RotAxis)
	copy(in.rotAng, s.RotAngle)
	copy(in.rotVel, s.RotVelocity)
	return nil
}

func (s InertializerSnapshot) validate() error {
	if s.BoneCount < 0 {
		return fmt.Errorf("animgraph: negative inertializer snapshot bone count %d", s.BoneCount)
	}
	if len(s.PosOffset) != s.BoneCount || len(s.PosVelocity) != s.BoneCount || len(s.RotAxis) != s.BoneCount || len(s.RotAngle) != s.BoneCount || len(s.RotVelocity) != s.BoneCount {
		return fmt.Errorf("animgraph: inertializer snapshot arrays do not match bone count %d", s.BoneCount)
	}
	if _, err := inertializerSnapshotSize(s.BoneCount); err != nil {
		return err
	}
	return nil
}

func inertializerSnapshotSize(boneCount int) (int, error) {
	maxInt := int(^uint(0) >> 1)
	if boneCount < 0 || boneCount > (maxInt-inertializerSnapshotHeaderSize)/inertializerSnapshotBoneSize || uint64(boneCount) > uint64(^uint32(0)) {
		return 0, fmt.Errorf("animgraph: inertializer snapshot bone count %d is too large", boneCount)
	}
	return inertializerSnapshotHeaderSize + boneCount*inertializerSnapshotBoneSize, nil
}

// MarshalBinary encodes a snapshot in a versioned, fixed-order little-endian
// format. Floating-point values are serialized by their exact IEEE-754 bits.
func (s InertializerSnapshot) MarshalBinary() ([]byte, error) {
	if err := s.validate(); err != nil {
		return nil, err
	}
	size, err := inertializerSnapshotSize(s.BoneCount)
	if err != nil {
		return nil, err
	}
	data := make([]byte, 0, size)
	data = append(data, inertializerSnapshotMagic[:]...)
	var version [2]byte
	binary.LittleEndian.PutUint16(version[:], inertializerSnapshotVersion)
	data = append(data, version[:]...)
	var boneCount [4]byte
	binary.LittleEndian.PutUint32(boneCount[:], uint32(s.BoneCount))
	data = append(data, boneCount[:]...)
	data = appendSnapshotFloat64(data, s.Elapsed)
	data = appendSnapshotFloat64(data, s.Duration)
	if s.Active {
		data = append(data, 1)
	} else {
		data = append(data, 0)
	}
	for b := 0; b < s.BoneCount; b++ {
		for k := 0; k < 3; k++ {
			data = appendSnapshotFloat64(data, s.PosOffset[b][k])
		}
		for k := 0; k < 3; k++ {
			data = appendSnapshotFloat64(data, s.PosVelocity[b][k])
		}
		for k := 0; k < 3; k++ {
			data = appendSnapshotFloat64(data, s.RotAxis[b][k])
		}
		data = appendSnapshotFloat64(data, s.RotAngle[b])
		data = appendSnapshotFloat64(data, s.RotVelocity[b])
	}
	return data, nil
}

func appendSnapshotFloat64(dst []byte, value float64) []byte {
	var encoded [8]byte
	binary.LittleEndian.PutUint64(encoded[:], math.Float64bits(value))
	return append(dst, encoded[:]...)
}

// UnmarshalBinary decodes a versioned snapshot. It leaves the receiver
// unchanged if the header, bone count, or payload is invalid.
func (s *InertializerSnapshot) UnmarshalBinary(data []byte) error {
	if s == nil {
		return fmt.Errorf("animgraph: unmarshal inertializer snapshot into nil receiver")
	}
	if len(data) < inertializerSnapshotHeaderSize {
		return fmt.Errorf("animgraph: inertializer snapshot is shorter than its header")
	}
	if string(data[:4]) != string(inertializerSnapshotMagic[:]) {
		return fmt.Errorf("animgraph: invalid inertializer snapshot magic")
	}
	version := binary.LittleEndian.Uint16(data[4:6])
	if version != inertializerSnapshotVersion {
		return fmt.Errorf("animgraph: unsupported inertializer snapshot version %d", version)
	}
	count := binary.LittleEndian.Uint32(data[6:10])
	maxInt := int(^uint(0) >> 1)
	if uint64(count) > uint64((maxInt-inertializerSnapshotHeaderSize)/inertializerSnapshotBoneSize) {
		return fmt.Errorf("animgraph: inertializer snapshot bone count %d is too large", count)
	}
	boneCount := int(count)
	expectedSize, err := inertializerSnapshotSize(boneCount)
	if err != nil {
		return err
	}
	if len(data) != expectedSize {
		return fmt.Errorf("animgraph: inertializer snapshot size mismatch: got %d bytes, want %d", len(data), expectedSize)
	}
	activeByte := data[26]
	if activeByte > 1 {
		return fmt.Errorf("animgraph: invalid inertializer snapshot active flag %d", activeByte)
	}

	decoded := InertializerSnapshot{
		BoneCount:   boneCount,
		Elapsed:     math.Float64frombits(binary.LittleEndian.Uint64(data[10:18])),
		Duration:    math.Float64frombits(binary.LittleEndian.Uint64(data[18:26])),
		Active:      activeByte == 1,
		PosOffset:   make([][3]float64, boneCount),
		PosVelocity: make([][3]float64, boneCount),
		RotAxis:     make([][3]float64, boneCount),
		RotAngle:    make([]float64, boneCount),
		RotVelocity: make([]float64, boneCount),
	}
	offset := inertializerSnapshotHeaderSize
	readFloat64 := func() float64 {
		value := math.Float64frombits(binary.LittleEndian.Uint64(data[offset : offset+8]))
		offset += 8
		return value
	}
	for b := 0; b < boneCount; b++ {
		for k := 0; k < 3; k++ {
			decoded.PosOffset[b][k] = readFloat64()
		}
		for k := 0; k < 3; k++ {
			decoded.PosVelocity[b][k] = readFloat64()
		}
		for k := 0; k < 3; k++ {
			decoded.RotAxis[b][k] = readFloat64()
		}
		decoded.RotAngle[b] = readFloat64()
		decoded.RotVelocity[b] = readFloat64()
	}
	*s = decoded
	return nil
}
