//gosx:deterministic

package animgraph

import (
	"encoding/binary"
	"errors"
	"fmt"
	"hash/fnv"
	"math"

	"m31labs.dev/gosx/det"
)

const (
	motionDBMagic   = "GSMM"
	motionDBVersion = uint32(1)
)

const motionSearchBlockSize = 32

// MotionClipMeta describes one animation clip stored in a MotionDatabase.
type MotionClipMeta struct {
	Name       string
	Duration   float64
	StartFrame int
	FrameCount int
	Loop       bool
}

// MotionDBFrame holds one sampled pose and its extracted motion-matching
// trajectory + bone velocity features.
type MotionDBFrame struct {
	ClipIndex    int
	Time         float64
	RootDeltaPos [3]float64
	RootDeltaYaw float64
	TrajPos      [][2]float64
	TrajDir      [][2]float64
	BonePos      [][3]float64
	BoneVel      [][3]float64
	LocalT       [][3]float64
	LocalR       [][4]float64
}

// MotionDatabase stores baked animation frames and normalized feature vectors
// for deterministic motion matching at runtime.
type MotionDatabase struct {
	SampleRate         float64
	BoneNames          []string
	FeatureBones       []string
	TrajectoryHorizons []float64
	Clips              []MotionClipMeta
	Frames             []MotionDBFrame
	FeatureDim         int
	FeatureMean        []float64
	FeatureInvStd      []float64
	Features           []float64 // Flat normalized feature matrix: len(Frames) * FeatureDim

	searchBlockCount  int
	searchBlockDim    int
	searchBlockFrames int
	searchBlockMin    []float64
	searchBlockMax    []float64
	searchIndexValid  bool
	searchIndexFinite bool
}

// MotionMatchWeights controls the relative contribution of trajectory and pose
// features when scoring candidate frames.
type MotionMatchWeights struct {
	TrajectoryPos   float64
	TrajectoryDir   float64
	BonePos         float64
	BoneVel         float64
	ContinuityBonus float64
}

// DefaultMotionMatchWeights returns balanced weights for locomotion matching.
func DefaultMotionMatchWeights() MotionMatchWeights {
	return MotionMatchWeights{
		TrajectoryPos:   1.5,
		TrajectoryDir:   1.0,
		BonePos:         1.0,
		BoneVel:         0.75,
		ContinuityBonus: 0.05,
	}
}

// MotionQuery describes the desired future trajectory and current pose state.
type MotionQuery struct {
	TrajPos      [][2]float64
	TrajDir      [][2]float64
	BonePos      [][3]float64
	BoneVel      [][3]float64
	CurrentFrame int
}

// MotionMatchResult reports the winning frame and its cost breakdown.
type MotionMatchResult struct {
	FrameIndex     int
	ClipIndex      int
	ClipName       string
	Time           float64
	TotalCost      float64
	TrajectoryCost float64
	PoseCost       float64
	Switched       bool
}

// BuildDesiredTrajectory integrates a desired local ground velocity (vx, vz),
// current local facing direction (fx, fz), and angular yaw rate over horizons
// deterministically using det.Sincos.
func BuildDesiredTrajectory(horizons []float64, localVel [2]float64, yawRate float64) (pos [][2]float64, dir [][2]float64) {
	pos = make([][2]float64, len(horizons))
	dir = make([][2]float64, len(horizons))
	for i, h := range horizons {
		if h <= 0 {
			dir[i] = [2]float64{0, 1}
			continue
		}
		if math.Abs(yawRate) < 1e-6 {
			pos[i] = [2]float64{float64(localVel[0] * h), float64(localVel[1] * h)}
			dir[i] = [2]float64{0, 1}
			continue
		}
		theta := float64(yawRate * h)
		s, c := det.Sincos(theta)
		// Integrate constant body-frame velocity turned at constant yawRate.
		px := (float64(localVel[0]*s) + float64(localVel[1]*(1-c))) / yawRate
		pz := (float64(localVel[1]*s) - float64(localVel[0]*(1-c))) / yawRate
		pos[i] = [2]float64{px, pz}
		dir[i] = [2]float64{s, c}
	}
	return pos, dir
}

// ComputeFeatureStats computes FeatureMean, FeatureInvStd, and the normalized
// flat Features matrix in-place from db.Frames.
func (db *MotionDatabase) ComputeFeatureStats() error {
	if db == nil {
		return errors.New("animgraph: nil MotionDatabase")
	}
	nFrames := len(db.Frames)
	nHoriz := len(db.TrajectoryHorizons)
	nFeatBones := len(db.FeatureBones)
	// Per horizon: trajPos(2) + trajDir(2) = 4. Per feature bone: pos(3) + vel(3) = 6.
	dim := nHoriz*4 + nFeatBones*6
	db.FeatureDim = dim
	if dim == 0 || nFrames == 0 {
		db.FeatureMean = nil
		db.FeatureInvStd = nil
		db.Features = nil
		db.BuildSearchIndex()
		return nil
	}

	raw := make([]float64, nFrames*dim)
	mean := make([]float64, dim)
	for fi := range db.Frames {
		fr := &db.Frames[fi]
		if len(fr.TrajPos) != nHoriz || len(fr.TrajDir) != nHoriz || len(fr.BonePos) != nFeatBones || len(fr.BoneVel) != nFeatBones {
			return fmt.Errorf("animgraph: frame %d feature slice lengths do not match database schema", fi)
		}
		base := fi * dim
		off := 0
		for h := 0; h < nHoriz; h++ {
			raw[base+off] = fr.TrajPos[h][0]
			raw[base+off+1] = fr.TrajPos[h][1]
			raw[base+off+2] = fr.TrajDir[h][0]
			raw[base+off+3] = fr.TrajDir[h][1]
			off += 4
		}
		for b := 0; b < nFeatBones; b++ {
			raw[base+off] = fr.BonePos[b][0]
			raw[base+off+1] = fr.BonePos[b][1]
			raw[base+off+2] = fr.BonePos[b][2]
			raw[base+off+3] = fr.BoneVel[b][0]
			raw[base+off+4] = fr.BoneVel[b][1]
			raw[base+off+5] = fr.BoneVel[b][2]
			off += 6
		}
		for d := 0; d < dim; d++ {
			mean[d] += raw[base+d]
		}
	}
	invN := 1.0 / float64(nFrames)
	for d := 0; d < dim; d++ {
		mean[d] = float64(mean[d] * invN)
	}

	variance := make([]float64, dim)
	for fi := 0; fi < nFrames; fi++ {
		base := fi * dim
		for d := 0; d < dim; d++ {
			diff := raw[base+d] - mean[d]
			variance[d] += float64(diff * diff)
		}
	}
	invStd := make([]float64, dim)
	for d := 0; d < dim; d++ {
		std := math.Sqrt(float64(variance[d] * invN))
		if std < 1e-4 {
			invStd[d] = 1
		} else {
			invStd[d] = 1 / std
		}
	}

	norm := make([]float64, nFrames*dim)
	for fi := 0; fi < nFrames; fi++ {
		base := fi * dim
		for d := 0; d < dim; d++ {
			norm[base+d] = float64((raw[base+d] - mean[d]) * invStd[d])
		}
	}

	db.FeatureMean = mean
	db.FeatureInvStd = invStd
	db.Features = norm
	db.BuildSearchIndex()
	return nil
}

// BuildSearchIndex builds the block-bounded runtime search index over the
// normalized feature matrix. It is not serialized.
func (db *MotionDatabase) BuildSearchIndex() {
	if db == nil || len(db.Frames) == 0 || db.FeatureDim <= 0 || len(db.Features) != len(db.Frames)*db.FeatureDim {
		if db != nil {
			db.searchBlockCount = 0
			db.searchBlockDim = 0
			db.searchBlockFrames = 0
			db.searchBlockMin = nil
			db.searchBlockMax = nil
			db.searchIndexValid = false
			db.searchIndexFinite = false
		}
		return
	}
	nFrames := len(db.Frames)
	dim := db.FeatureDim
	nBlocks := (nFrames + motionSearchBlockSize - 1) / motionSearchBlockSize
	minBuf := make([]float64, nBlocks*dim)
	maxBuf := make([]float64, nBlocks*dim)
	allFinite := true
	for b := 0; b < nBlocks; b++ {
		start := b * motionSearchBlockSize
		end := start + motionSearchBlockSize
		if end > nFrames {
			end = nFrames
		}
		base := b * dim
		seedBase := start * dim
		for d := 0; d < dim; d++ {
			v := db.Features[seedBase+d]
			if math.IsNaN(v) || math.IsInf(v, 0) {
				allFinite = false
			}
			minBuf[base+d] = v
			maxBuf[base+d] = v
		}
		for fi := start + 1; fi < end; fi++ {
			fiBase := fi * dim
			for d := 0; d < dim; d++ {
				v := db.Features[fiBase+d]
				if math.IsNaN(v) || math.IsInf(v, 0) {
					allFinite = false
				}
				if v < minBuf[base+d] {
					minBuf[base+d] = v
				}
				if v > maxBuf[base+d] {
					maxBuf[base+d] = v
				}
			}
		}
	}
	db.searchBlockCount = nBlocks
	db.searchBlockDim = dim
	db.searchBlockFrames = nFrames
	db.searchBlockMin = minBuf
	db.searchBlockMax = maxBuf
	db.searchIndexValid = true
	db.searchIndexFinite = allFinite
}

// Digest returns a deterministic FNV-1a 64-bit hash of the serialized database.
func (db *MotionDatabase) Digest() uint64 {
	data, err := db.MarshalBinary()
	if err != nil {
		return 0
	}
	h := fnv.New64a()
	_, _ = h.Write(data)
	return h.Sum64()
}

// MarshalBinary encodes the MotionDatabase into a compact little-endian binary format.
func (db *MotionDatabase) MarshalBinary() ([]byte, error) {
	if db == nil {
		return nil, errors.New("animgraph: nil MotionDatabase")
	}
	buf := make([]byte, 0, 1024)
	buf = append(buf, motionDBMagic...)
	buf = binary.LittleEndian.AppendUint32(buf, motionDBVersion)
	buf = appendF64LE(buf, db.SampleRate)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.BoneNames)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.FeatureBones)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.TrajectoryHorizons)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.Clips)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.Frames)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(db.FeatureDim))

	for _, s := range db.BoneNames {
		buf = appendLenString(buf, s)
	}
	for _, s := range db.FeatureBones {
		buf = appendLenString(buf, s)
	}
	for _, h := range db.TrajectoryHorizons {
		buf = appendF64LE(buf, h)
	}
	for _, cl := range db.Clips {
		buf = appendLenString(buf, cl.Name)
		buf = appendF64LE(buf, cl.Duration)
		buf = binary.LittleEndian.AppendUint32(buf, uint32(cl.StartFrame))
		buf = binary.LittleEndian.AppendUint32(buf, uint32(cl.FrameCount))
		if cl.Loop {
			buf = append(buf, 1)
		} else {
			buf = append(buf, 0)
		}
	}
	for _, v := range db.FeatureMean {
		buf = appendF64LE(buf, v)
	}
	for _, v := range db.FeatureInvStd {
		buf = appendF64LE(buf, v)
	}
	for _, v := range db.Features {
		buf = appendF64LE(buf, v)
	}
	nBones := len(db.BoneNames)
	for fi := range db.Frames {
		fr := &db.Frames[fi]
		if len(fr.LocalT) != nBones || len(fr.LocalR) != nBones {
			return nil, fmt.Errorf("animgraph: frame %d bone count mismatch", fi)
		}
		buf = binary.LittleEndian.AppendUint32(buf, uint32(fr.ClipIndex))
		buf = appendF64LE(buf, fr.Time)
		for k := 0; k < 3; k++ {
			buf = appendF64LE(buf, fr.RootDeltaPos[k])
		}
		buf = appendF64LE(buf, fr.RootDeltaYaw)
		for _, p := range fr.TrajPos {
			buf = appendF64LE(buf, p[0])
			buf = appendF64LE(buf, p[1])
		}
		for _, d := range fr.TrajDir {
			buf = appendF64LE(buf, d[0])
			buf = appendF64LE(buf, d[1])
		}
		for _, p := range fr.BonePos {
			buf = appendF64LE(buf, p[0])
			buf = appendF64LE(buf, p[1])
			buf = appendF64LE(buf, p[2])
		}
		for _, v := range fr.BoneVel {
			buf = appendF64LE(buf, v[0])
			buf = appendF64LE(buf, v[1])
			buf = appendF64LE(buf, v[2])
		}
		for _, t := range fr.LocalT {
			buf = appendF64LE(buf, t[0])
			buf = appendF64LE(buf, t[1])
			buf = appendF64LE(buf, t[2])
		}
		for _, r := range fr.LocalR {
			buf = appendF64LE(buf, r[0])
			buf = appendF64LE(buf, r[1])
			buf = appendF64LE(buf, r[2])
			buf = appendF64LE(buf, r[3])
		}
	}
	return buf, nil
}

// UnmarshalMotionDatabase decodes a binary pose database created by MarshalBinary.
func UnmarshalMotionDatabase(data []byte) (*MotionDatabase, error) {
	if len(data) < 40 || string(data[:4]) != motionDBMagic {
		return nil, errors.New("animgraph: invalid motion database header")
	}
	if binary.LittleEndian.Uint32(data[4:8]) != motionDBVersion {
		return nil, errors.New("animgraph: unsupported motion database version")
	}
	off := 8
	readU32 := func() (uint32, error) {
		if off+4 > len(data) {
			return 0, errors.New("animgraph: truncated motion database")
		}
		v := binary.LittleEndian.Uint32(data[off : off+4])
		off += 4
		return v, nil
	}
	readF64 := func() (float64, error) {
		if off+8 > len(data) {
			return 0, errors.New("animgraph: truncated motion database")
		}
		v := math.Float64frombits(binary.LittleEndian.Uint64(data[off : off+8]))
		off += 8
		return v, nil
	}
	readStr := func() (string, error) {
		n, err := readU32()
		if err != nil {
			return "", err
		}
		if uint64(n) > uint64(len(data)-off) {
			return "", errors.New("animgraph: truncated string in motion database")
		}
		s := string(data[off : off+int(n)])
		off += int(n)
		return s, nil
	}

	sampleRate, err := readF64()
	if err != nil {
		return nil, err
	}
	nBonesU, err := readU32()
	if err != nil {
		return nil, err
	}
	nFeatBonesU, err := readU32()
	if err != nil {
		return nil, err
	}
	nHorizU, err := readU32()
	if err != nil {
		return nil, err
	}
	nClipsU, err := readU32()
	if err != nil {
		return nil, err
	}
	nFramesU, err := readU32()
	if err != nil {
		return nil, err
	}
	dimU, err := readU32()
	if err != nil {
		return nil, err
	}

	// Reject counts the remaining bytes cannot contain before allocating
	// any slice sized by them. Each string needs at least its 4-byte length,
	// each horizon 8 bytes, each clip 21 bytes (string length + duration +
	// start + count + flag), and each frame at least its 44-byte header.
	remaining := uint64(len(data) - off)
	if uint64(nBonesU) > remaining/4 || uint64(nFeatBonesU) > remaining/4 ||
		uint64(nHorizU) > remaining/8 || uint64(nClipsU) > remaining/21 ||
		uint64(nFramesU) > remaining/44 {
		return nil, errors.New("animgraph: motion database counts exceed remaining data")
	}
	if dimU > 0 && nFramesU > 0 {
		if uint64(dimU) > remaining/16 || uint64(nFramesU) > (remaining/8)/uint64(dimU) {
			return nil, errors.New("animgraph: motion database feature counts exceed remaining data")
		}
	}
	if uint64(dimU) > uint64(int(^uint(0)>>1)) {
		return nil, errors.New("animgraph: motion database feature dimension is not representable")
	}
	perFrameBytes := uint64(44) + 8*(4*uint64(nHorizU)+6*uint64(nFeatBonesU)+7*uint64(nBonesU))
	if perFrameBytes > 0 && uint64(nFramesU) > remaining/perFrameBytes {
		return nil, errors.New("animgraph: motion database frame count exceeds remaining data")
	}
	nBones := int(nBonesU)
	nFeatBones := int(nFeatBonesU)
	nHoriz := int(nHorizU)
	nClips := int(nClipsU)
	nFrames := int(nFramesU)
	dim := int(dimU)

	db := &MotionDatabase{
		SampleRate:         sampleRate,
		BoneNames:          make([]string, nBones),
		FeatureBones:       make([]string, nFeatBones),
		TrajectoryHorizons: make([]float64, nHoriz),
		Clips:              make([]MotionClipMeta, nClips),
		Frames:             make([]MotionDBFrame, nFrames),
		FeatureDim:         dim,
	}
	for i := 0; i < nBones; i++ {
		if db.BoneNames[i], err = readStr(); err != nil {
			return nil, err
		}
	}
	for i := 0; i < nFeatBones; i++ {
		if db.FeatureBones[i], err = readStr(); err != nil {
			return nil, err
		}
	}
	for i := 0; i < nHoriz; i++ {
		if db.TrajectoryHorizons[i], err = readF64(); err != nil {
			return nil, err
		}
	}
	for i := 0; i < nClips; i++ {
		name, err := readStr()
		if err != nil {
			return nil, err
		}
		dur, err := readF64()
		if err != nil {
			return nil, err
		}
		sf, err := readU32()
		if err != nil {
			return nil, err
		}
		fc, err := readU32()
		if err != nil {
			return nil, err
		}
		if off >= len(data) {
			return nil, errors.New("animgraph: truncated clip flag")
		}
		loop := data[off] != 0
		off++
		db.Clips[i] = MotionClipMeta{
			Name:       name,
			Duration:   dur,
			StartFrame: int(sf),
			FrameCount: int(fc),
			Loop:       loop,
		}
	}
	if dim > 0 && nFrames > 0 {
		db.FeatureMean = make([]float64, dim)
		db.FeatureInvStd = make([]float64, dim)
		db.Features = make([]float64, nFrames*dim)
		for i := 0; i < dim; i++ {
			if db.FeatureMean[i], err = readF64(); err != nil {
				return nil, err
			}
		}
		for i := 0; i < dim; i++ {
			if db.FeatureInvStd[i], err = readF64(); err != nil {
				return nil, err
			}
		}
		for i := 0; i < nFrames*dim; i++ {
			if db.Features[i], err = readF64(); err != nil {
				return nil, err
			}
		}
	}
	for fi := 0; fi < nFrames; fi++ {
		ci, err := readU32()
		if err != nil {
			return nil, err
		}
		tm, err := readF64()
		if err != nil {
			return nil, err
		}
		var rdp [3]float64
		for k := 0; k < 3; k++ {
			if rdp[k], err = readF64(); err != nil {
				return nil, err
			}
		}
		rdy, err := readF64()
		if err != nil {
			return nil, err
		}
		fr := MotionDBFrame{
			ClipIndex:    int(ci),
			Time:         tm,
			RootDeltaPos: rdp,
			RootDeltaYaw: rdy,
			TrajPos:      make([][2]float64, nHoriz),
			TrajDir:      make([][2]float64, nHoriz),
			BonePos:      make([][3]float64, nFeatBones),
			BoneVel:      make([][3]float64, nFeatBones),
			LocalT:       make([][3]float64, nBones),
			LocalR:       make([][4]float64, nBones),
		}
		for h := 0; h < nHoriz; h++ {
			if fr.TrajPos[h][0], err = readF64(); err != nil {
				return nil, err
			}
			if fr.TrajPos[h][1], err = readF64(); err != nil {
				return nil, err
			}
		}
		for h := 0; h < nHoriz; h++ {
			if fr.TrajDir[h][0], err = readF64(); err != nil {
				return nil, err
			}
			if fr.TrajDir[h][1], err = readF64(); err != nil {
				return nil, err
			}
		}
		for b := 0; b < nFeatBones; b++ {
			for k := 0; k < 3; k++ {
				if fr.BonePos[b][k], err = readF64(); err != nil {
					return nil, err
				}
			}
		}
		for b := 0; b < nFeatBones; b++ {
			for k := 0; k < 3; k++ {
				if fr.BoneVel[b][k], err = readF64(); err != nil {
					return nil, err
				}
			}
		}
		for b := 0; b < nBones; b++ {
			for k := 0; k < 3; k++ {
				if fr.LocalT[b][k], err = readF64(); err != nil {
					return nil, err
				}
			}
		}
		for b := 0; b < nBones; b++ {
			for k := 0; k < 4; k++ {
				if fr.LocalR[b][k], err = readF64(); err != nil {
					return nil, err
				}
			}
		}
		db.Frames[fi] = fr
	}
	if off != len(data) {
		return nil, fmt.Errorf("animgraph: unexpected %d trailing bytes in motion database", len(data)-off)
	}
	if err := db.validateClipRefs(); err != nil {
		return nil, err
	}
	db.BuildSearchIndex()
	return db, nil
}

// InertializeScalar evaluates a deterministic C2 quintic inertialization decay
// from initial offset x0 and initial velocity v0 at elapsed time t over blend
// duration T, returning 0 for t >= duration.
func InertializeScalar(x0, v0, t, duration float64) float64 {
	if duration <= 0 || t >= duration {
		return 0
	}
	if t <= 0 {
		return x0
	}
	u := t / duration
	s := 1 - u
	s3 := float64(float64(s*s) * s)
	u2 := float64(u * u)
	vT := float64(v0 * duration)
	c1 := float64(3*x0) + vT
	c2 := float64(6*x0) + float64(3*vT)
	poly := x0 + float64(c1*u) + float64(c2*u2)
	return float64(s3 * poly)
}

// Inertializer smoothly removes pose and velocity discontinuities across
// sudden motion-matching transitions using quintic polynomial decay.
type Inertializer struct {
	boneCount int
	elapsed   float64
	duration  float64
	active    bool

	posOff [][3]float64
	posVel [][3]float64
	rotAx  [][3]float64
	rotAng []float64
	rotVel []float64
}

// NewInertializer allocates an inertializer for boneCount bones.
func NewInertializer(boneCount int) *Inertializer {
	return &Inertializer{
		boneCount: boneCount,
		posOff:    make([][3]float64, boneCount),
		posVel:    make([][3]float64, boneCount),
		rotAx:     make([][3]float64, boneCount),
		rotAng:    make([]float64, boneCount),
		rotVel:    make([]float64, boneCount),
	}
}

// TriggerTransition computes the C1 discontinuities between the outgoing pose
// (currT/currR and prevT/prevR separated by prevDt) and the incoming pose
// (targetT/targetR and nextT/nextR separated by nextDt), starting a decay over
// blendDuration seconds.
func (in *Inertializer) TriggerTransition(
	prevT, currT, targetT, nextT [][3]float64,
	prevR, currR, targetR, nextR [][4]float64,
	prevDt, nextDt, blendDuration float64,
) {
	if in == nil || blendDuration <= 0 {
		return
	}
	n := in.boneCount
	if len(currT) < n || len(targetT) < n || len(currR) < n || len(targetR) < n {
		return
	}
	in.elapsed = 0
	in.duration = blendDuration
	in.active = true

	for b := 0; b < n; b++ {
		for k := 0; k < 3; k++ {
			off := currT[b][k] - targetT[b][k]
			var vCurr, vTarget float64
			if prevDt > 1e-6 && len(prevT) == n {
				vCurr = (currT[b][k] - prevT[b][k]) / prevDt
			}
			if nextDt > 1e-6 && len(nextT) == n {
				vTarget = (nextT[b][k] - targetT[b][k]) / nextDt
			}
			in.posOff[b][k] = off
			in.posVel[b][k] = vCurr - vTarget
		}

		// Rotation offset: qOff = curr * conj(target), shortest arc.
		qOff := quatNormalize(quatMul(currR[b], quatConj(targetR[b])))
		if qOff[3] < 0 {
			qOff = [4]float64{-qOff[0], -qOff[1], -qOff[2], -qOff[3]}
		}
		sinH := math.Sqrt(float64(qOff[0]*qOff[0]) + float64(qOff[1]*qOff[1]) + float64(qOff[2]*qOff[2]))
		var ax [3]float64
		var ang float64
		if sinH > 1e-9 {
			ax = [3]float64{qOff[0] / sinH, qOff[1] / sinH, qOff[2] / sinH}
			ang = 2 * det.Atan2(sinH, qOff[3])
		} else {
			ax = [3]float64{0, 1, 0}
			ang = 0
		}
		in.rotAx[b] = ax
		in.rotAng[b] = ang

		// Angular velocity discontinuity projected onto offset axis.
		var wCurr, wTarget float64
		if prevDt > 1e-6 && len(prevR) == n {
			wCurr = projectedAngularSpeed(prevR[b], currR[b], ax, prevDt)
		}
		if nextDt > 1e-6 && len(nextR) == n {
			wTarget = projectedAngularSpeed(targetR[b], nextR[b], ax, nextDt)
		}
		in.rotVel[b] = wCurr - wTarget
	}
}

func projectedAngularSpeed(q0, q1 [4]float64, axis [3]float64, dt float64) float64 {
	dq := quatNormalize(quatMul(q1, quatConj(q0)))
	if dq[3] < 0 {
		dq = [4]float64{-dq[0], -dq[1], -dq[2], -dq[3]}
	}
	sinH := math.Sqrt(float64(dq[0]*dq[0]) + float64(dq[1]*dq[1]) + float64(dq[2]*dq[2]))
	if sinH <= 1e-9 {
		return 0
	}
	ang := 2 * det.Atan2(sinH, dq[3])
	dot := float64(dq[0]*axis[0]) + float64(dq[1]*axis[1]) + float64(dq[2]*axis[2])
	proj := float64((dot / sinH) * ang)
	return proj / dt
}

// Apply advances the inertializer by dt and writes the blended target pose into dst.
func (in *Inertializer) Apply(dst *WorldPose, targetT [][3]float64, targetR [][4]float64, dt float64) {
	if dst == nil || dst.skel == nil {
		return
	}
	n := len(dst.localT)
	if len(targetT) < n || len(targetR) < n {
		return
	}
	if in == nil || !in.active || in.duration <= 0 {
		copy(dst.localT, targetT[:n])
		copy(dst.localR, targetR[:n])
		dst.RecomputeWorld()
		return
	}
	in.elapsed += dt
	if in.elapsed >= in.duration {
		in.active = false
		copy(dst.localT, targetT[:n])
		copy(dst.localR, targetR[:n])
		dst.RecomputeWorld()
		return
	}
	for b := 0; b < n && b < in.boneCount; b++ {
		for k := 0; k < 3; k++ {
			off := InertializeScalar(in.posOff[b][k], in.posVel[b][k], in.elapsed, in.duration)
			dst.localT[b][k] = targetT[b][k] + off
		}
		ang := InertializeScalar(in.rotAng[b], in.rotVel[b], in.elapsed, in.duration)
		if math.Abs(ang) > 1e-9 {
			dq := quatAxisAngle(in.rotAx[b], ang)
			dst.localR[b] = quatNormalize(quatMul(dq, targetR[b]))
		} else {
			dst.localR[b] = quatNormalize(targetR[b])
		}
	}
	dst.RecomputeWorld()
}

// Active reports whether an inertialization blend is currently decaying.
func (in *Inertializer) Active() bool {
	return in != nil && in.active
}

// MotionMatcher selects optimal animation frames from a MotionDatabase based on
// future trajectory and current pose features, blending switches smoothly via
// inertialization.
type MotionMatcher struct {
	DB             *MotionDatabase
	Skel           *Skeleton
	Weights        MotionMatchWeights
	SearchInterval float64
	BlendDuration  float64

	CurrentFrame int
	RootPos      [3]float64
	RootYaw      float64

	searchTimer        float64
	frameAccum         float64
	inertial           *Inertializer
	prevT              [][3]float64
	prevR              [][4]float64
	currT              [][3]float64
	currR              [][4]float64
	hasPrev            bool
	prevDt             float64
	queryVec           []float64
	lastExaminedFrames int
}

// validateClipRefs checks that every clip range lies inside Frames and
// every frame belongs to the clip it names.
func (db *MotionDatabase) validateClipRefs() error {
	if db == nil {
		return errors.New("animgraph: nil MotionDatabase")
	}
	for ci, cl := range db.Clips {
		if cl.StartFrame < 0 || cl.FrameCount < 0 {
			return fmt.Errorf("animgraph: clip %d has a negative frame range", ci)
		}
		if cl.StartFrame > len(db.Frames)-cl.FrameCount {
			return fmt.Errorf("animgraph: clip %d frame range [%d,%d) exceeds %d frames", ci, cl.StartFrame, cl.StartFrame+cl.FrameCount, len(db.Frames))
		}
	}
	for fi := range db.Frames {
		ci := db.Frames[fi].ClipIndex
		if ci < 0 || ci >= len(db.Clips) {
			return fmt.Errorf("animgraph: frame %d references missing clip %d", fi, ci)
		}
		cl := db.Clips[ci]
		if fi < cl.StartFrame || fi >= cl.StartFrame+cl.FrameCount {
			return fmt.Errorf("animgraph: frame %d is outside clip %d range [%d,%d)", fi, ci, cl.StartFrame, cl.StartFrame+cl.FrameCount)
		}
	}
	return nil
}

// NewMotionMatcher constructs a deterministic MotionMatcher for db and skel.
func NewMotionMatcher(db *MotionDatabase, skel *Skeleton) (*MotionMatcher, error) {
	if db == nil || len(db.Frames) == 0 {
		return nil, errors.New("animgraph: MotionMatcher requires a non-empty MotionDatabase")
	}
	if skel == nil {
		return nil, errors.New("animgraph: MotionMatcher requires a non-nil Skeleton")
	}
	if err := db.validateClipRefs(); err != nil {
		return nil, err
	}
	expectedDim := len(db.TrajectoryHorizons)*4 + len(db.FeatureBones)*6
	if db.FeatureDim != expectedDim || len(db.FeatureMean) != expectedDim ||
		len(db.FeatureInvStd) != expectedDim || len(db.Features) != len(db.Frames)*expectedDim {
		if err := db.ComputeFeatureStats(); err != nil {
			return nil, err
		}
	}
	if db.FeatureDim != expectedDim || len(db.FeatureMean) != expectedDim ||
		len(db.FeatureInvStd) != expectedDim || len(db.Features) != len(db.Frames)*expectedDim {
		return nil, errors.New("animgraph: motion database feature statistics do not match its schema")
	}
	n := skel.Len()
	if n != len(db.BoneNames) {
		return nil, fmt.Errorf("animgraph: skeleton bone count %d != database %d", n, len(db.BoneNames))
	}
	if !db.searchIndexValid || db.searchBlockFrames != len(db.Frames) || db.searchBlockDim != db.FeatureDim {
		db.BuildSearchIndex()
	}
	m := &MotionMatcher{
		DB:             db,
		Skel:           skel,
		Weights:        DefaultMotionMatchWeights(),
		SearchInterval: 0.1,
		BlendDuration:  0.2,
		CurrentFrame:   0,
		inertial:       NewInertializer(n),
		prevT:          make([][3]float64, n),
		prevR:          make([][4]float64, n),
		currT:          make([][3]float64, n),
		currR:          make([][4]float64, n),
		queryVec:       make([]float64, db.FeatureDim),
	}
	copy(m.currT, db.Frames[0].LocalT)
	copy(m.currR, db.Frames[0].LocalR)
	return m, nil
}

// LastSearchExaminedFrames returns the number of database frames evaluated
// during the most recent Search or SearchExhaustive call.
func (m *MotionMatcher) LastSearchExaminedFrames() int {
	if m == nil {
		return 0
	}
	return m.lastExaminedFrames
}

func (m *MotionMatcher) encodeQuery(q MotionQuery) {
	db := m.DB
	nHoriz := len(db.TrajectoryHorizons)
	nFeatBones := len(db.FeatureBones)
	off := 0
	for h := 0; h < nHoriz; h++ {
		var px, pz, dx, dz float64
		if h < len(q.TrajPos) {
			px, pz = q.TrajPos[h][0], q.TrajPos[h][1]
		}
		if h < len(q.TrajDir) {
			dx, dz = q.TrajDir[h][0], q.TrajDir[h][1]
		}
		m.queryVec[off] = float64((px - db.FeatureMean[off]) * db.FeatureInvStd[off])
		m.queryVec[off+1] = float64((pz - db.FeatureMean[off+1]) * db.FeatureInvStd[off+1])
		m.queryVec[off+2] = float64((dx - db.FeatureMean[off+2]) * db.FeatureInvStd[off+2])
		m.queryVec[off+3] = float64((dz - db.FeatureMean[off+3]) * db.FeatureInvStd[off+3])
		off += 4
	}
	for b := 0; b < nFeatBones; b++ {
		var bp, bv [3]float64
		if b < len(q.BonePos) {
			bp = q.BonePos[b]
		}
		if b < len(q.BoneVel) {
			bv = q.BoneVel[b]
		}
		for k := 0; k < 3; k++ {
			m.queryVec[off+k] = float64((bp[k] - db.FeatureMean[off+k]) * db.FeatureInvStd[off+k])
			m.queryVec[off+3+k] = float64((bv[k] - db.FeatureMean[off+3+k]) * db.FeatureInvStd[off+3+k])
		}
		off += 6
	}
}

func (m *MotionMatcher) frameTrajCost(fi int) float64 {
	db := m.DB
	dim := db.FeatureDim
	nHoriz := len(db.TrajectoryHorizons)
	wTrajP := m.Weights.TrajectoryPos
	wTrajD := m.Weights.TrajectoryDir
	base := fi * dim
	trajCost := 0.0
	for h := 0; h < nHoriz; h++ {
		hb := base + h*4
		qb := h * 4
		dx0 := m.queryVec[qb] - db.Features[hb]
		dx1 := m.queryVec[qb+1] - db.Features[hb+1]
		dd0 := m.queryVec[qb+2] - db.Features[hb+2]
		dd1 := m.queryVec[qb+3] - db.Features[hb+3]
		trajCost += float64(wTrajP*(float64(dx0*dx0)+float64(dx1*dx1))) +
			float64(wTrajD*(float64(dd0*dd0)+float64(dd1*dd1)))
	}
	return trajCost
}

func (m *MotionMatcher) framePoseCost(fi int) float64 {
	db := m.DB
	dim := db.FeatureDim
	nHoriz := len(db.TrajectoryHorizons)
	nFeatBones := len(db.FeatureBones)
	wBoneP := m.Weights.BonePos
	wBoneV := m.Weights.BoneVel
	trajEnd := nHoriz * 4
	base := fi * dim
	poseCost := 0.0
	for b := 0; b < nFeatBones; b++ {
		pb := base + trajEnd + b*6
		qb := trajEnd + b*6
		var pSum, vSum float64
		for k := 0; k < 3; k++ {
			dp := m.queryVec[qb+k] - db.Features[pb+k]
			dv := m.queryVec[qb+3+k] - db.Features[pb+3+k]
			pSum += float64(dp * dp)
			vSum += float64(dv * dv)
		}
		poseCost += float64(wBoneP*pSum) + float64(wBoneV*vSum)
	}
	return poseCost
}

func (m *MotionMatcher) buildResult(bestIdx int, bestCost, bestTraj, bestPose float64, q MotionQuery) MotionMatchResult {
	db := m.DB
	fr := &db.Frames[bestIdx]
	clipName := ""
	if fr.ClipIndex >= 0 && fr.ClipIndex < len(db.Clips) {
		clipName = db.Clips[fr.ClipIndex].Name
	}
	return MotionMatchResult{
		FrameIndex:     bestIdx,
		ClipIndex:      fr.ClipIndex,
		ClipName:       clipName,
		Time:           fr.Time,
		TotalCost:      bestCost,
		TrajectoryCost: bestTraj,
		PoseCost:       bestPose,
		Switched:       q.CurrentFrame >= 0 && bestIdx != q.CurrentFrame && bestIdx != q.CurrentFrame+1,
	}
}

func axisBoundDist(q, lo, hi float64) float64 {
	if q < lo {
		return lo - q
	}
	if q > hi {
		return q - hi
	}
	return 0
}

func allFiniteWeightsAndQuery(w MotionMatchWeights, qVec []float64) bool {
	for _, v := range [4]float64{w.TrajectoryPos, w.TrajectoryDir, w.BonePos, w.BoneVel} {
		if math.IsNaN(v) || math.IsInf(v, 0) || v < 0 {
			return false
		}
	}
	if math.IsNaN(w.ContinuityBonus) || math.IsInf(w.ContinuityBonus, 0) {
		return false
	}
	for _, v := range qVec {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return false
		}
	}
	return true
}

// SearchExhaustive performs a linear reference scan over all frames in db.
func (m *MotionMatcher) SearchExhaustive(q MotionQuery) MotionMatchResult {
	m.encodeQuery(q)
	db := m.DB
	bestIdx := 0
	bestCost := math.Inf(1)
	bestTraj := 0.0
	bestPose := 0.0
	for fi := range db.Frames {
		trajCost := m.frameTrajCost(fi)
		poseCost := m.framePoseCost(fi)
		total := trajCost + poseCost
		if q.CurrentFrame >= 0 && (fi == q.CurrentFrame || fi == q.CurrentFrame+1) {
			total -= m.Weights.ContinuityBonus
		}
		if total < bestCost {
			bestCost = total
			bestIdx = fi
			bestTraj = trajCost
			bestPose = poseCost
		}
	}
	m.lastExaminedFrames = len(db.Frames)
	return m.buildResult(bestIdx, bestCost, bestTraj, bestPose, q)
}

// Search performs a deterministic nearest-neighbor search over db.Frames,
// breaking ties by lowest frame index using exact block-bounded pruning.
func (m *MotionMatcher) Search(q MotionQuery) MotionMatchResult {
	db := m.DB
	nFrames := len(db.Frames)
	if !db.searchIndexValid || db.searchBlockFrames != nFrames || db.searchBlockDim != db.FeatureDim {
		db.BuildSearchIndex()
	}
	m.encodeQuery(q)
	if !db.searchIndexValid || !db.searchIndexFinite || db.searchBlockCount == 0 || !allFiniteWeightsAndQuery(m.Weights, m.queryVec) {
		return m.SearchExhaustive(q)
	}

	dim := db.FeatureDim
	nHoriz := len(db.TrajectoryHorizons)
	nFeatBones := len(db.FeatureBones)
	trajEnd := nHoriz * 4
	wTrajP := m.Weights.TrajectoryPos
	wTrajD := m.Weights.TrajectoryDir
	wBoneP := m.Weights.BonePos
	wBoneV := m.Weights.BoneVel
	qVec := m.queryVec

	bestIdx := 0
	bestCost := math.Inf(1)
	bestTraj := 0.0
	bestPose := 0.0
	examined := 0

	updateBest := func(fi int, total, traj, pose float64) {
		if total < bestCost || (total == bestCost && fi < bestIdx) {
			bestCost = total
			bestIdx = fi
			bestTraj = traj
			bestPose = pose
		}
	}

	seed0, seed1 := -1, -1
	if q.CurrentFrame >= 0 && q.CurrentFrame < nFrames {
		seed0 = q.CurrentFrame
		traj := m.frameTrajCost(seed0)
		pose := m.framePoseCost(seed0)
		examined++
		updateBest(seed0, traj+pose-m.Weights.ContinuityBonus, traj, pose)
	}
	if q.CurrentFrame >= 0 && q.CurrentFrame+1 < nFrames {
		seed1 = q.CurrentFrame + 1
		traj := m.frameTrajCost(seed1)
		pose := m.framePoseCost(seed1)
		examined++
		updateBest(seed1, traj+pose-m.Weights.ContinuityBonus, traj, pose)
	}

	if bestCost >= 0 {
		if nFrames > motionSearchBlockSize*2 {
			const maxAnchors = 32
			for a := 0; a < maxAnchors; a++ {
				fi := (a*nFrames + nFrames/2) / maxAnchors
				if fi >= nFrames || fi == seed0 || fi == seed1 {
					continue
				}
				examined++
				traj := m.frameTrajCost(fi)
				if traj > bestCost || (fi > bestIdx && traj >= bestCost) {
					continue
				}
				pose := m.framePoseCost(fi)
				updateBest(fi, traj+pose, traj, pose)
			}
		}
		for blk := 0; blk < db.searchBlockCount; blk++ {
			start := blk * motionSearchBlockSize
			end := start + motionSearchBlockSize
			if end > nFrames {
				end = nFrames
			}
			bMin := db.searchBlockMin[blk*dim : (blk+1)*dim]
			bMax := db.searchBlockMax[blk*dim : (blk+1)*dim]
			strictPrune := start > bestIdx

			lbTraj := 0.0
			pruned := false
			for h := 0; h < nHoriz; h++ {
				qb := h * 4
				dx0 := axisBoundDist(qVec[qb], bMin[qb], bMax[qb])
				dx1 := axisBoundDist(qVec[qb+1], bMin[qb+1], bMax[qb+1])
				dd0 := axisBoundDist(qVec[qb+2], bMin[qb+2], bMax[qb+2])
				dd1 := axisBoundDist(qVec[qb+3], bMin[qb+3], bMax[qb+3])
				lbTraj += float64(wTrajP*(float64(dx0*dx0)+float64(dx1*dx1))) +
					float64(wTrajD*(float64(dd0*dd0)+float64(dd1*dd1)))
				if lbTraj > bestCost || (strictPrune && lbTraj >= bestCost) {
					pruned = true
					break
				}
			}
			if pruned {
				continue
			}

			lbPose := 0.0
			for b := 0; b < nFeatBones; b++ {
				qb := trajEnd + b*6
				var pSum, vSum float64
				for k := 0; k < 3; k++ {
					dp := axisBoundDist(qVec[qb+k], bMin[qb+k], bMax[qb+k])
					dv := axisBoundDist(qVec[qb+3+k], bMin[qb+3+k], bMax[qb+3+k])
					pSum += float64(dp * dp)
					vSum += float64(dv * dv)
				}
				lbPose += float64(wBoneP*pSum) + float64(wBoneV*vSum)
				if lbTraj+lbPose > bestCost || (strictPrune && lbTraj+lbPose >= bestCost) {
					pruned = true
					break
				}
			}
			if pruned {
				continue
			}

			for fi := start; fi < end; fi++ {
				if fi == seed0 || fi == seed1 {
					continue
				}
				examined++
				traj := m.frameTrajCost(fi)
				if traj > bestCost || (fi > bestIdx && traj >= bestCost) {
					continue
				}
				pose := m.framePoseCost(fi)
				updateBest(fi, traj+pose, traj, pose)
			}
		}
	}

	m.lastExaminedFrames = examined
	return m.buildResult(bestIdx, bestCost, bestTraj, bestPose, q)
}

// Step advances the motion matcher by dt, searches the database when the search
// timer expires, triggers inertialization on non-adjacent frame switches, and
// writes the resulting pose into dst. Playback consumes database intervals at
// the database SampleRate, carrying fractional intervals between calls, and a
// sequential advance applies the departing frame's root delta (the baker
// stores each frame's displacement to its successor).
func (m *MotionMatcher) Step(dt float64, desiredTrajPos, desiredTrajDir [][2]float64, dst *WorldPose) MotionMatchResult {
	if m == nil || m.DB == nil || len(m.DB.Frames) == 0 {
		return MotionMatchResult{}
	}
	db := m.DB
	sampleRate := db.SampleRate
	if !(sampleRate > 0) || math.IsNaN(sampleRate) || math.IsInf(sampleRate, 0) {
		sampleRate = 30
	}
	if sampleRate < 1 {
		sampleRate = 1
	} else if sampleRate > 240 {
		sampleRate = 240
	}
	sampleDt := 1.0 / sampleRate
	if !(dt > 0) || math.IsNaN(dt) || math.IsInf(dt, 0) {
		dt = sampleDt
	}
	const maxCatchUpSteps = 8
	// Drop excessive elapsed time rather than walking an unbounded number of
	// frames (or subtracting sampleDt repeatedly from an enormous float).
	if dt > sampleDt*maxCatchUpSteps {
		dt = sampleDt * maxCatchUpSteps
	}
	n := len(m.currT)
	if m.CurrentFrame < 0 || m.CurrentFrame >= len(db.Frames) {
		m.CurrentFrame = 0
	}
	clipName := func(fr *MotionDBFrame) string {
		if fr.ClipIndex >= 0 && fr.ClipIndex < len(db.Clips) {
			return db.Clips[fr.ClipIndex].Name
		}
		return ""
	}

	totalAccum := m.frameAccum + dt
	steps := 0
	if totalAccum+1e-9 >= sampleDt {
		steps = int(math.Floor((totalAccum + 1e-9) / sampleDt))
	}
	if steps > maxCatchUpSteps {
		steps = maxCatchUpSteps
		// Keep only fractional phase after the capped catch-up; the dropped
		// whole frames cannot be represented as useful future work.
		m.frameAccum = math.Mod(totalAccum, sampleDt)
	} else {
		m.frameAccum = totalAccum - float64(float64(steps)*sampleDt)
	}
	if m.frameAccum < 0 || math.IsNaN(m.frameAccum) || math.IsInf(m.frameAccum, 0) {
		m.frameAccum = 0
	}

	m.searchTimer += dt
	var res MotionMatchResult
	if steps > 0 {
		nextFrame := m.advanceFrame(m.CurrentFrame)
		switchedTo := -1
		if m.searchTimer >= m.SearchInterval || !m.hasPrev {
			m.searchTimer = 0
			curFr := &db.Frames[m.CurrentFrame]
			q := MotionQuery{
				TrajPos:      desiredTrajPos,
				TrajDir:      desiredTrajDir,
				BonePos:      curFr.BonePos,
				BoneVel:      curFr.BoneVel,
				CurrentFrame: m.CurrentFrame,
			}
			res = m.Search(q)
			if res.FrameIndex != m.CurrentFrame && res.FrameIndex != nextFrame {
				targetFr := &db.Frames[res.FrameIndex]
				afterIdx := m.advanceFrame(res.FrameIndex)
				afterFr := &db.Frames[afterIdx]
				if m.hasPrev {
					m.inertial.TriggerTransition(
						m.prevT, m.currT, targetFr.LocalT, afterFr.LocalT,
						m.prevR, m.currR, targetFr.LocalR, afterFr.LocalR,
						m.prevDt, sampleDt, m.BlendDuration,
					)
				}
				switchedTo = res.FrameIndex
				res.Switched = true
			}
		} else {
			nf := &db.Frames[nextFrame]
			res = MotionMatchResult{
				FrameIndex: nextFrame,
				ClipIndex:  nf.ClipIndex,
				ClipName:   clipName(nf),
				Time:       nf.Time,
			}
		}

		for i := 0; i < steps; i++ {
			copy(m.prevT, m.currT)
			copy(m.prevR, m.currR)
			m.hasPrev = true
			m.prevDt = sampleDt
			if i == 0 && switchedTo >= 0 {
				// Land on the searched frame without traversing an interval.
				m.CurrentFrame = switchedTo
			} else {
				departIdx := m.CurrentFrame
				departing := &db.Frames[departIdx]
				nextIdx := m.advanceFrame(departIdx)
				looping := departing.ClipIndex >= 0 && departing.ClipIndex < len(db.Clips) && db.Clips[departing.ClipIndex].Loop
				if nextIdx != departIdx || looping {
					s, c := det.Sincos(m.RootYaw)
					dx := float64(departing.RootDeltaPos[0]*c) + float64(departing.RootDeltaPos[2]*s)
					dz := float64(departing.RootDeltaPos[2]*c) - float64(departing.RootDeltaPos[0]*s)
					m.RootPos[0] += dx
					m.RootPos[1] += departing.RootDeltaPos[1]
					m.RootPos[2] += dz
					m.RootYaw += departing.RootDeltaYaw
				}
				m.CurrentFrame = nextIdx
			}
			chosenFr := &db.Frames[m.CurrentFrame]
			copy(m.currT[:n], chosenFr.LocalT[:n])
			copy(m.currR[:n], chosenFr.LocalR[:n])
		}
	} else {
		if !m.hasPrev {
			copy(m.prevT, m.currT)
			copy(m.prevR, m.currR)
			m.hasPrev = true
			m.prevDt = dt
		}
		curFr := &db.Frames[m.CurrentFrame]
		res = MotionMatchResult{
			FrameIndex: m.CurrentFrame,
			ClipIndex:  curFr.ClipIndex,
			ClipName:   clipName(curFr),
			Time:       curFr.Time,
		}
	}

	chosen := &db.Frames[m.CurrentFrame]
	res.FrameIndex = m.CurrentFrame
	res.ClipIndex = chosen.ClipIndex
	res.ClipName = clipName(chosen)
	res.Time = chosen.Time

	if dst != nil {
		dst.hasRoot = true
		dst.rootMat = poseToMat4(Pose{X: m.RootPos[0], Y: m.RootPos[1], Z: m.RootPos[2], Yaw: m.RootYaw})
		dst.rootQuat = quatAxisAngle([3]float64{0, 1, 0}, m.RootYaw)
		m.inertial.Apply(dst, chosen.LocalT, chosen.LocalR, dt)
	}
	return res
}

func (m *MotionMatcher) advanceFrame(frameIdx int) int {
	db := m.DB
	if frameIdx < 0 || frameIdx >= len(db.Frames) {
		return 0
	}
	fr := &db.Frames[frameIdx]
	cl := db.Clips[fr.ClipIndex]
	rel := frameIdx - cl.StartFrame
	if rel+1 < cl.FrameCount {
		return frameIdx + 1
	}
	if cl.Loop && cl.FrameCount > 0 {
		return cl.StartFrame
	}
	return frameIdx
}

func appendF64LE(dst []byte, v float64) []byte {
	return binary.LittleEndian.AppendUint64(dst, math.Float64bits(v))
}

func appendLenString(dst []byte, s string) []byte {
	dst = binary.LittleEndian.AppendUint32(dst, uint32(len(s)))
	return append(dst, s...)
}

func maxFloat64(a, b float64) float64 {
	if a > b {
		return a
	}
	return b
}

const motionDBQuantizedVersion = uint32(2)

// MarshalQuantizedMotionDatabase encodes a MotionDatabase using version 2 of
// the GSMM format. Numeric streams are stored as 16-bit values with a
// per-stream range; MarshalBinary remains the lossless version 1 codec.
func MarshalQuantizedMotionDatabase(db *MotionDatabase) ([]byte, error) {
	if db == nil {
		return nil, errors.New("animgraph: nil MotionDatabase")
	}
	counts := []int{len(db.BoneNames), len(db.FeatureBones), len(db.TrajectoryHorizons), len(db.Clips), len(db.Frames), db.FeatureDim}
	for _, count := range counts {
		if count < 0 || uint64(count) > uint64(^uint32(0)) {
			return nil, errors.New("animgraph: motion database count is not representable")
		}
	}
	if db.FeatureDim < 0 || len(db.FeatureMean) != db.FeatureDim || len(db.FeatureInvStd) != db.FeatureDim {
		return nil, errors.New("animgraph: motion database feature statistics mismatch")
	}
	featureCount, ok := motionDBProduct(len(db.Frames), db.FeatureDim)
	if !ok || len(db.Features) != featureCount {
		return nil, errors.New("animgraph: motion database feature matrix mismatch")
	}
	nBones := len(db.BoneNames)
	nFeatureBones := len(db.FeatureBones)
	nHorizons := len(db.TrajectoryHorizons)
	for _, dims := range [][]int{{len(db.Frames), 3}, {len(db.Frames), nHorizons, 2}, {len(db.Frames), nFeatureBones, 3}, {len(db.Frames), nBones, 3}, {len(db.Frames), nBones, 4}} {
		if _, ok := motionDBProduct(dims...); !ok {
			return nil, errors.New("animgraph: motion database frame shape is not representable")
		}
	}
	if err := db.validateClipRefs(); err != nil {
		return nil, err
	}
	for fi := range db.Frames {
		fr := &db.Frames[fi]
		if len(fr.TrajPos) != nHorizons || len(fr.TrajDir) != nHorizons ||
			len(fr.BonePos) != nFeatureBones || len(fr.BoneVel) != nFeatureBones ||
			len(fr.LocalT) != nBones || len(fr.LocalR) != nBones {
			return nil, fmt.Errorf("animgraph: frame %d feature shape mismatch", fi)
		}
	}
	for _, list := range [][]string{db.BoneNames, db.FeatureBones} {
		for _, name := range list {
			if uint64(len(name)) > uint64(^uint32(0)) {
				return nil, errors.New("animgraph: motion database string is too long")
			}
		}
	}
	for _, clip := range db.Clips {
		if uint64(len(clip.Name)) > uint64(^uint32(0)) {
			return nil, errors.New("animgraph: motion database string is too long")
		}
	}

	buf := make([]byte, 0, 1024)
	buf = append(buf, motionDBMagic...)
	buf = binary.LittleEndian.AppendUint32(buf, motionDBQuantizedVersion)
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.BoneNames)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.FeatureBones)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(nHorizons))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.Clips)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(len(db.Frames)))
	buf = binary.LittleEndian.AppendUint32(buf, uint32(db.FeatureDim))
	var err error
	buf, err = appendQ16Stream(buf, 1, func(int) float64 { return db.SampleRate })
	if err != nil {
		return nil, err
	}
	for _, name := range db.BoneNames {
		buf = appendLenString(buf, name)
	}
	for _, name := range db.FeatureBones {
		buf = appendLenString(buf, name)
	}
	buf, err = appendQ16Slice(buf, db.TrajectoryHorizons)
	if err != nil {
		return nil, err
	}
	for _, clip := range db.Clips {
		buf = appendLenString(buf, clip.Name)
		if clip.StartFrame < 0 || clip.FrameCount < 0 || uint64(clip.StartFrame) > uint64(^uint32(0)) || uint64(clip.FrameCount) > uint64(^uint32(0)) {
			return nil, errors.New("animgraph: clip range is not representable")
		}
		buf = binary.LittleEndian.AppendUint32(buf, uint32(clip.StartFrame))
		buf = binary.LittleEndian.AppendUint32(buf, uint32(clip.FrameCount))
		if clip.Loop {
			buf = append(buf, 1)
		} else {
			buf = append(buf, 0)
		}
	}
	buf, err = appendQ16Stream(buf, len(db.Clips), func(i int) float64 { return db.Clips[i].Duration })
	if err != nil {
		return nil, err
	}
	for _, values := range [][]float64{db.FeatureMean, db.FeatureInvStd, db.Features} {
		buf, err = appendQ16Slice(buf, values)
		if err != nil {
			return nil, err
		}
	}
	for _, fr := range db.Frames {
		if fr.ClipIndex < 0 || uint64(fr.ClipIndex) > uint64(^uint32(0)) {
			return nil, errors.New("animgraph: frame clip index is not representable")
		}
		buf = binary.LittleEndian.AppendUint32(buf, uint32(fr.ClipIndex))
	}
	appendStream := func(count int, valueAt func(int) float64) error {
		var streamErr error
		buf, streamErr = appendQ16Stream(buf, count, valueAt)
		return streamErr
	}
	if err = appendStream(len(db.Frames), func(i int) float64 { return db.Frames[i].Time }); err != nil {
		return nil, err
	}
	rootCount, _ := motionDBProduct(len(db.Frames), 3)
	if err = appendStream(rootCount, func(i int) float64 { return db.Frames[i/3].RootDeltaPos[i%3] }); err != nil {
		return nil, err
	}
	if err = appendStream(len(db.Frames), func(i int) float64 { return db.Frames[i].RootDeltaYaw }); err != nil {
		return nil, err
	}
	trajCount, _ := motionDBProduct(len(db.Frames), nHorizons, 2)
	if err = appendStream(trajCount, func(i int) float64 { return db.Frames[i/(nHorizons*2)].TrajPos[(i%(nHorizons*2))/2][i%2] }); err != nil {
		return nil, err
	}
	if err = appendStream(trajCount, func(i int) float64 { return db.Frames[i/(nHorizons*2)].TrajDir[(i%(nHorizons*2))/2][i%2] }); err != nil {
		return nil, err
	}
	featureBoneCount, _ := motionDBProduct(len(db.Frames), nFeatureBones, 3)
	if err = appendStream(featureBoneCount, func(i int) float64 { return db.Frames[i/(nFeatureBones*3)].BonePos[(i%(nFeatureBones*3))/3][i%3] }); err != nil {
		return nil, err
	}
	if err = appendStream(featureBoneCount, func(i int) float64 { return db.Frames[i/(nFeatureBones*3)].BoneVel[(i%(nFeatureBones*3))/3][i%3] }); err != nil {
		return nil, err
	}
	localTCount, _ := motionDBProduct(len(db.Frames), nBones, 3)
	if err = appendStream(localTCount, func(i int) float64 { return db.Frames[i/(nBones*3)].LocalT[(i%(nBones*3))/3][i%3] }); err != nil {
		return nil, err
	}
	localRCount, _ := motionDBProduct(len(db.Frames), nBones, 4)
	if err = appendStream(localRCount, func(i int) float64 { return db.Frames[i/(nBones*4)].LocalR[(i%(nBones*4))/4][i%4] }); err != nil {
		return nil, err
	}
	return buf, nil
}

// UnmarshalQuantizedMotionDatabase decodes the version 2 16-bit motion
// database format. It rejects malformed ranges, truncated streams and trailing
// data rather than silently returning a partial database.
func UnmarshalQuantizedMotionDatabase(data []byte) (*MotionDatabase, error) {
	if len(data) < 32 || string(data[:4]) != motionDBMagic {
		return nil, errors.New("animgraph: invalid quantized motion database header")
	}
	if binary.LittleEndian.Uint32(data[4:8]) != motionDBQuantizedVersion {
		return nil, errors.New("animgraph: unsupported quantized motion database version")
	}
	off := 8
	readU32 := func() (uint32, error) {
		if off+4 > len(data) {
			return 0, errors.New("animgraph: truncated quantized motion database")
		}
		value := binary.LittleEndian.Uint32(data[off : off+4])
		off += 4
		return value, nil
	}
	readString := func() (string, error) {
		n, err := readU32()
		if err != nil {
			return "", err
		}
		if uint64(n) > uint64(len(data)-off) {
			return "", errors.New("animgraph: truncated string in quantized motion database")
		}
		value := string(data[off : off+int(n)])
		off += int(n)
		return value, nil
	}
	readStream := func(count int) ([]float64, error) {
		if count < 0 || off > len(data) || len(data)-off < 16 || count > (len(data)-off-16)/2 {
			return nil, errors.New("animgraph: truncated quantized motion database stream")
		}
		if count == 0 {
			return []float64{}, nil
		}
		lo := math.Float64frombits(binary.LittleEndian.Uint64(data[off : off+8]))
		hi := math.Float64frombits(binary.LittleEndian.Uint64(data[off+8 : off+16]))
		off += 16
		if !finiteMotionDBValue(lo) || !finiteMotionDBValue(hi) || hi < lo || !finiteMotionDBValue(hi-lo) {
			return nil, errors.New("animgraph: invalid quantized motion database range")
		}
		span := hi - lo
		values := make([]float64, count)
		for i := range values {
			q := binary.LittleEndian.Uint16(data[off : off+2])
			off += 2
			values[i] = lo + float64(float64(q)/65535*span)
		}
		return values, nil
	}

	counts := [6]uint32{}
	for i := range counts {
		value, err := readU32()
		if err != nil {
			return nil, err
		}
		counts[i] = value
	}
	maxInt := uint64(int(^uint(0) >> 1))
	for _, count := range counts {
		if uint64(count) > maxInt {
			return nil, errors.New("animgraph: quantized motion database count is not representable")
		}
	}
	nBones, nFeatureBones := int(counts[0]), int(counts[1])
	nHorizons, nClips := int(counts[2]), int(counts[3])
	nFrames, featureDim := int(counts[4]), int(counts[5])
	remaining := uint64(len(data) - off)
	if uint64(nBones) > remaining/4 || uint64(nFeatureBones) > remaining/4 ||
		uint64(nHorizons) > remaining/2 || uint64(featureDim) > remaining/2 ||
		uint64(nClips) > remaining/13 || uint64(nFrames) > remaining/4 {
		return nil, errors.New("animgraph: quantized motion database counts exceed remaining data")
	}
	featureCount, ok := motionDBProduct(nFrames, featureDim)
	if !ok {
		return nil, errors.New("animgraph: quantized feature count is not representable")
	}
	for _, dims := range [][]int{{nFrames, 3}, {nFrames, nHorizons, 2}, {nFrames, nFeatureBones, 3}, {nFrames, nBones, 3}, {nFrames, nBones, 4}} {
		if _, ok := motionDBProduct(dims...); !ok {
			return nil, errors.New("animgraph: quantized frame shape is not representable")
		}
	}

	db := &MotionDatabase{
		BoneNames:          make([]string, nBones),
		FeatureBones:       make([]string, nFeatureBones),
		TrajectoryHorizons: make([]float64, nHorizons),
		Clips:              make([]MotionClipMeta, nClips),
		Frames:             make([]MotionDBFrame, nFrames),
		FeatureDim:         featureDim,
	}
	sampleRate, err := readStream(1)
	if err != nil {
		return nil, err
	}
	db.SampleRate = sampleRate[0]
	for i := range db.BoneNames {
		if db.BoneNames[i], err = readString(); err != nil {
			return nil, err
		}
	}
	for i := range db.FeatureBones {
		if db.FeatureBones[i], err = readString(); err != nil {
			return nil, err
		}
	}
	values, err := readStream(nHorizons)
	if err != nil {
		return nil, err
	}
	copy(db.TrajectoryHorizons, values)
	for i := range db.Clips {
		name, readErr := readString()
		if readErr != nil {
			return nil, readErr
		}
		start, readErr := readU32()
		if readErr != nil {
			return nil, readErr
		}
		frameCount, readErr := readU32()
		if readErr != nil {
			return nil, readErr
		}
		if uint64(start) > maxInt || uint64(frameCount) > maxInt || off >= len(data) {
			return nil, errors.New("animgraph: invalid quantized clip metadata")
		}
		loopFlag := data[off]
		off++
		if loopFlag > 1 {
			return nil, errors.New("animgraph: invalid quantized clip loop flag")
		}
		db.Clips[i] = MotionClipMeta{Name: name, StartFrame: int(start), FrameCount: int(frameCount), Loop: loopFlag != 0}
	}
	clipDurations, err := readStream(nClips)
	if err != nil {
		return nil, err
	}
	for i := range db.Clips {
		db.Clips[i].Duration = clipDurations[i]
	}
	db.FeatureMean, err = readStream(featureDim)
	if err != nil {
		return nil, err
	}
	db.FeatureInvStd, err = readStream(featureDim)
	if err != nil {
		return nil, err
	}
	db.Features, err = readStream(featureCount)
	if err != nil {
		return nil, err
	}
	frameClips := make([]uint32, nFrames)
	for i := range frameClips {
		if frameClips[i], err = readU32(); err != nil {
			return nil, err
		}
		if uint64(frameClips[i]) > maxInt {
			return nil, errors.New("animgraph: quantized frame clip index is not representable")
		}
	}
	readValues := func(count int) ([]float64, error) { return readStream(count) }
	times, err := readValues(nFrames)
	if err != nil {
		return nil, err
	}
	rootCount, _ := motionDBProduct(nFrames, 3)
	rootPos, err := readValues(rootCount)
	if err != nil {
		return nil, err
	}
	rootYaw, err := readValues(nFrames)
	if err != nil {
		return nil, err
	}
	trajCount, _ := motionDBProduct(nFrames, nHorizons, 2)
	trajPos, err := readValues(trajCount)
	if err != nil {
		return nil, err
	}
	trajDir, err := readValues(trajCount)
	if err != nil {
		return nil, err
	}
	featureBoneCount, _ := motionDBProduct(nFrames, nFeatureBones, 3)
	bonePos, err := readValues(featureBoneCount)
	if err != nil {
		return nil, err
	}
	boneVel, err := readValues(featureBoneCount)
	if err != nil {
		return nil, err
	}
	localTCount, _ := motionDBProduct(nFrames, nBones, 3)
	localT, err := readValues(localTCount)
	if err != nil {
		return nil, err
	}
	localRCount, _ := motionDBProduct(nFrames, nBones, 4)
	localR, err := readValues(localRCount)
	if err != nil {
		return nil, err
	}
	if off != len(data) {
		return nil, fmt.Errorf("animgraph: unexpected %d trailing bytes in quantized motion database", len(data)-off)
	}
	for fi := range db.Frames {
		fr := MotionDBFrame{
			ClipIndex: int(frameClips[fi]), Time: times[fi],
			TrajPos: make([][2]float64, nHorizons), TrajDir: make([][2]float64, nHorizons),
			BonePos: make([][3]float64, nFeatureBones), BoneVel: make([][3]float64, nFeatureBones),
			LocalT: make([][3]float64, nBones), LocalR: make([][4]float64, nBones),
		}
		copy(fr.RootDeltaPos[:], rootPos[fi*3:fi*3+3])
		fr.RootDeltaYaw = rootYaw[fi]
		for i := range fr.TrajPos {
			copy(fr.TrajPos[i][:], trajPos[fi*nHorizons*2+i*2:fi*nHorizons*2+i*2+2])
			copy(fr.TrajDir[i][:], trajDir[fi*nHorizons*2+i*2:fi*nHorizons*2+i*2+2])
		}
		for i := range fr.BonePos {
			copy(fr.BonePos[i][:], bonePos[fi*nFeatureBones*3+i*3:fi*nFeatureBones*3+i*3+3])
			copy(fr.BoneVel[i][:], boneVel[fi*nFeatureBones*3+i*3:fi*nFeatureBones*3+i*3+3])
		}
		for i := range fr.LocalT {
			copy(fr.LocalT[i][:], localT[fi*nBones*3+i*3:fi*nBones*3+i*3+3])
			copy(fr.LocalR[i][:], localR[fi*nBones*4+i*4:fi*nBones*4+i*4+4])
		}
		db.Frames[fi] = fr
	}
	if err := db.validateClipRefs(); err != nil {
		return nil, err
	}
	db.BuildSearchIndex()
	return db, nil
}

func appendQ16Slice(dst []byte, values []float64) ([]byte, error) {
	return appendQ16Stream(dst, len(values), func(i int) float64 { return values[i] })
}

func appendQ16Stream(dst []byte, count int, valueAt func(int) float64) ([]byte, error) {
	if count < 0 {
		return nil, errors.New("animgraph: negative quantized stream length")
	}
	if count == 0 {
		return dst, nil
	}
	lo, hi := valueAt(0), valueAt(0)
	if !finiteMotionDBValue(lo) {
		return nil, errors.New("animgraph: non-finite value in quantized motion database")
	}
	for i := 1; i < count; i++ {
		value := valueAt(i)
		if !finiteMotionDBValue(value) {
			return nil, errors.New("animgraph: non-finite value in quantized motion database")
		}
		if value < lo {
			lo = value
		}
		if value > hi {
			hi = value
		}
	}
	span := hi - lo
	if !finiteMotionDBValue(span) {
		return nil, errors.New("animgraph: quantized motion database range overflows")
	}
	dst = appendF64LE(dst, lo)
	dst = appendF64LE(dst, hi)
	for i := 0; i < count; i++ {
		value := valueAt(i)
		var q uint16
		if span != 0 {
			rounded := det.RoundToEven(float64(float64(value-lo) / span * 65535))
			if rounded < 0 {
				rounded = 0
			} else if rounded > 65535 {
				rounded = 65535
			}
			q = uint16(rounded)
		}
		dst = binary.LittleEndian.AppendUint16(dst, q)
	}
	return dst, nil
}

func motionDBProduct(values ...int) (int, bool) {
	product := 1
	maxInt := int(^uint(0) >> 1)
	for _, value := range values {
		if value < 0 || (value != 0 && product > maxInt/value) {
			return 0, false
		}
		product *= value
	}
	return product, true
}

func finiteMotionDBValue(value float64) bool {
	return !det.IsNaN(value) && !det.IsInf(value, 0)
}
