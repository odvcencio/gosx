//gosx:deterministic

package scene

import (
	"encoding/binary"
	"errors"
	"math"

	"m31labs.dev/gosx/det"
)

const (
	// DefaultWorldCellSize is the default edge length (in meters) for world streaming cells.
	DefaultWorldCellSize = 512.0
	// DefaultOriginShiftThreshold is the Chebyshev distance (in meters) from the
	// current floating origin before rebasing triggers.
	DefaultOriginShiftThreshold = 1024.0
	// DefaultOriginHysteresis is the extra margin beyond ShiftThreshold (in meters)
	// required to trigger an origin rebase, preventing boundary thrashing.
	DefaultOriginHysteresis = 128.0
	// DefaultWorldLoadRadius is the default radius (in meters) around the camera
	// within which full-detail cells are requested.
	DefaultWorldLoadRadius = 2048.0
	// DefaultWorldUnloadRadius is the default hysteresis radius (in meters) beyond
	// which resident cells become eligible for eviction.
	DefaultWorldUnloadRadius = 2560.0
	// DefaultHLODSwitchDistance is the distance (in meters) where clusters switch
	// from full geometry to HLOD proxies.
	DefaultHLODSwitchDistance = 512.0
	// DefaultImpostorSwitchDistance is the distance (in meters) where distant objects
	// switch from HLOD proxies to octahedral impostors.
	DefaultImpostorSwitchDistance = 1536.0

	// CellOffsetRecordBytes is the packed byte size of one GPU-ready cell-relative
	// position record: vec3i cell (12B) + u32 flags (4B) + vec3f offset (12B) + f32 radius (4B).
	CellOffsetRecordBytes = 32
)

// WorldStreamLODTier identifies the active representation tier for a streamed cell or cluster.
type WorldStreamLODTier string

const (
	WorldStreamLODFull     WorldStreamLODTier = "full"
	WorldStreamLODHLOD     WorldStreamLODTier = "hlod"
	WorldStreamLODImpostor WorldStreamLODTier = "impostor"
	WorldStreamLODCulled   WorldStreamLODTier = "culled"
)

// FloatingOriginConfig draws a scene relative to an origin that follows the
// camera, so a world far from (0,0,0) keeps its precision in the 32-bit floats
// of the GPU. Coordinates in the scene stay world coordinates. A model keeps the
// precision of its own placement, about 1 cm at 100 km.
type FloatingOriginConfig struct {
	// Enabled turns rebasing on. Default false.
	Enabled bool `json:"enabled,omitempty"`
	// CellSize is the edge in meters of the cell the origin is stored against.
	// Zero or less means 512.
	CellSize float64 `json:"cellSize,omitempty"`
	// ShiftThreshold is the distance in meters, per axis, that the camera moves
	// from the origin before the origin moves. In a scene, 0 (unset) and less
	// mean 1024, and [Zero] asks for 0.
	ShiftThreshold float64 `json:"shiftThreshold"`
	// Hysteresis is added to ShiftThreshold so that a camera at the boundary
	// does not move the origin back and forth. In a scene, 0 (unset) and less
	// mean 128, and [Zero] asks for 0.
	Hysteresis float64 `json:"hysteresis"`
	// SnapToCell moves the origin only to multiples of SnapStep. Default false;
	// [DefaultFloatingOriginConfig] sets it.
	SnapToCell bool `json:"snapToCell"`
	// SnapStep is that multiple in meters. Zero means CellSize when SnapToCell
	// is set.
	SnapStep float64 `json:"snapStep,omitempty"`
}

// IsEnabled reports whether c explicitly opts into 64-bit floating-origin rebasing.
func (c *FloatingOriginConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// DefaultFloatingOriginConfig returns production defaults for 16 km+ worlds:
// 512 m cells, 1024 m shift threshold, 128 m hysteresis, cell-snapped origins.
func DefaultFloatingOriginConfig() FloatingOriginConfig {
	return FloatingOriginConfig{
		Enabled:        true,
		CellSize:       DefaultWorldCellSize,
		ShiftThreshold: DefaultOriginShiftThreshold,
		Hysteresis:     DefaultOriginHysteresis,
		SnapToCell:     true,
		SnapStep:       DefaultWorldCellSize,
	}
}

// Normalized returns a copy of cfg with positive finite defaults filled in.
func (cfg FloatingOriginConfig) Normalized() FloatingOriginConfig {
	out := cfg
	if !isFiniteFloat64(out.CellSize) || out.CellSize <= 0 {
		out.CellSize = DefaultWorldCellSize
	}
	if !isFiniteFloat64(out.ShiftThreshold) || out.ShiftThreshold < 0 {
		out.ShiftThreshold = DefaultOriginShiftThreshold
	}
	if !isFiniteFloat64(out.Hysteresis) || out.Hysteresis < 0 {
		out.Hysteresis = DefaultOriginHysteresis
	}
	if !isFiniteFloat64(out.SnapStep) || out.SnapStep < 0 {
		out.SnapStep = 0
	}
	if out.SnapToCell && out.SnapStep == 0 {
		out.SnapStep = out.CellSize
	}
	return out
}

// WorldStreamConfig streams a world that was partitioned into cells by
// assetpipe/worldstream. The browser loads the cells near the camera and draws
// each one in full (the models of its objects), farther as its HLOD proxy mesh,
// and farther again as impostor billboards. Raise the camera's Far (default
// 128) to see as far as the distances here.
type WorldStreamConfig struct {
	// Enabled turns streaming on. Default false.
	Enabled bool `json:"enabled,omitempty"`
	// ManifestURI is the address of the world manifest, as JSON or in the binary
	// form of worldstream.MarshalManifestBinary. Without it nothing streams.
	ManifestURI string `json:"manifestUri,omitempty"`
	// CellSize is the cell edge in meters that the manifest was built with; the
	// manifest's own value places the cells. A cell changes its form only after
	// the camera passes a distance by 5% of CellSize. It is also the default
	// FloatingOrigin.CellSize. Zero or less means 512.
	CellSize float64 `json:"cellSize,omitempty"`
	// LoadRadius is the distance in meters within which cells load. Zero or less
	// means 2048.
	LoadRadius float64 `json:"loadRadius,omitempty"`
	// UnloadRadius is the distance beyond which a loaded cell is dropped. A value
	// below LoadRadius means LoadRadius plus CellSize.
	UnloadRadius float64 `json:"unloadRadius,omitempty"`
	// HLODDistance is the distance beyond which a cell draws its proxy mesh. It
	// overrides the manifest. Zero or less means 512.
	HLODDistance float64 `json:"hlodDistance,omitempty"`
	// ImpostorDistance is the distance beyond which a cell draws billboards. It
	// overrides the manifest. A value below HLODDistance means the larger of
	// HLODDistance and 1536.
	ImpostorDistance float64 `json:"impostorDistance,omitempty"`
	// MaxResidentCells bounds the cells held at once; the nearest are kept. Zero
	// or less means 128.
	MaxResidentCells int `json:"maxResidentCells,omitempty"`
	// FloatingOrigin is used when Environment.FloatingOrigin is not enabled.
	FloatingOrigin FloatingOriginConfig `json:"floatingOrigin,omitzero"`
}

// IsEnabled reports whether c explicitly opts into lazy world cell streaming.
func (c *WorldStreamConfig) IsEnabled() bool {
	return c != nil && c.Enabled
}

// Normalized returns a copy of cfg with safe hysteresis-preserving defaults.
func (cfg WorldStreamConfig) Normalized() WorldStreamConfig {
	out := cfg
	if !isFiniteFloat64(out.CellSize) || out.CellSize <= 0 {
		out.CellSize = DefaultWorldCellSize
	}
	if !isFiniteFloat64(out.LoadRadius) || out.LoadRadius <= 0 {
		out.LoadRadius = DefaultWorldLoadRadius
	}
	if !isFiniteFloat64(out.UnloadRadius) || out.UnloadRadius < out.LoadRadius {
		out.UnloadRadius = out.LoadRadius + out.CellSize
	}
	if !isFiniteFloat64(out.HLODDistance) || out.HLODDistance <= 0 {
		out.HLODDistance = DefaultHLODSwitchDistance
	}
	if !isFiniteFloat64(out.ImpostorDistance) || out.ImpostorDistance < out.HLODDistance {
		out.ImpostorDistance = det.Max(DefaultImpostorSwitchDistance, out.HLODDistance)
	}
	if out.MaxResidentCells <= 0 {
		out.MaxResidentCells = 128
	}
	if out.FloatingOrigin.CellSize <= 0 {
		out.FloatingOrigin.CellSize = out.CellSize
	}
	out.FloatingOrigin = out.FloatingOrigin.Normalized()
	return out
}

// SelectWorldCellLOD selects the deterministic representation tier for a cell at distance.
func SelectWorldCellLOD(distance float64, cfg WorldStreamConfig) WorldStreamLODTier {
	c := cfg.Normalized()
	if !isFiniteFloat64(distance) || distance > c.UnloadRadius {
		return WorldStreamLODCulled
	}
	if distance >= c.ImpostorDistance {
		return WorldStreamLODImpostor
	}
	if distance >= c.HLODDistance {
		return WorldStreamLODHLOD
	}
	return WorldStreamLODFull
}

// CellRelativePosition packs an arbitrary 64-bit world coordinate into an integer
// cell index plus a cell-local float32 offset, preserving sub-millimeter precision
// across 16 km+ worlds and GPU buffers without float64 shader support.
type CellRelativePosition struct {
	Cell   [3]int32   `json:"cell"`
	Offset [3]float32 `json:"offset"`
}

// PackCellRelative converts a 64-bit world position into a cell index and
// cell-local float32 offset for the given cellSize.
func PackCellRelative(worldPos [3]float64, cellSize float64) CellRelativePosition {
	if !isFiniteFloat64(cellSize) || cellSize <= 0 {
		cellSize = DefaultWorldCellSize
	}
	var out CellRelativePosition
	for i := 0; i < 3; i++ {
		v := worldPos[i]
		if !isFiniteFloat64(v) {
			v = 0
		}
		cellF := det.Floor(v / cellSize)
		if cellF > float64(math.MaxInt32) {
			cellF = float64(math.MaxInt32)
		} else if cellF < float64(math.MinInt32) {
			cellF = float64(math.MinInt32)
		}
		c := int32(cellF)
		origin := float64(float64(c) * cellSize)
		out.Cell[i] = c
		out.Offset[i] = float32(v - origin)
	}
	return out
}

// UnpackCellRelative reconstructs the 64-bit world coordinate from a CellRelativePosition.
func UnpackCellRelative(pos CellRelativePosition, cellSize float64) [3]float64 {
	if !isFiniteFloat64(cellSize) || cellSize <= 0 {
		cellSize = DefaultWorldCellSize
	}
	return [3]float64{
		float64(float64(pos.Cell[0])*cellSize) + float64(pos.Offset[0]),
		float64(float64(pos.Cell[1])*cellSize) + float64(pos.Offset[1]),
		float64(float64(pos.Cell[2])*cellSize) + float64(pos.Offset[2]),
	}
}

// RebaseCellRelative computes the float32 offset of pos relative to (originCell, originOffset)
// using 64-bit integer cell differences before float32 conversion.
func RebaseCellRelative(pos CellRelativePosition, originCell [3]int32, originOffset [3]float32, cellSize float64) [3]float32 {
	if !isFiniteFloat64(cellSize) || cellSize <= 0 {
		cellSize = DefaultWorldCellSize
	}
	var out [3]float32
	for i := 0; i < 3; i++ {
		cellDiff := float64(int64(pos.Cell[i]) - int64(originCell[i]))
		local := float64(cellDiff*cellSize) + (float64(pos.Offset[i]) - float64(originOffset[i]))
		out[i] = float32(local)
	}
	return out
}

// PackCellOffsetRecord encodes one CellRelativePosition with flags and bounding radius
// into a 32-byte little-endian GPU-aligned buffer.
func PackCellOffsetRecord(dst []byte, pos CellRelativePosition, flags uint32, radius float32) error {
	if len(dst) < CellOffsetRecordBytes {
		return errors.New("scene: destination buffer smaller than CellOffsetRecordBytes")
	}
	binary.LittleEndian.PutUint32(dst[0:4], uint32(pos.Cell[0]))
	binary.LittleEndian.PutUint32(dst[4:8], uint32(pos.Cell[1]))
	binary.LittleEndian.PutUint32(dst[8:12], uint32(pos.Cell[2]))
	binary.LittleEndian.PutUint32(dst[12:16], flags)
	binary.LittleEndian.PutUint32(dst[16:20], math.Float32bits(pos.Offset[0]))
	binary.LittleEndian.PutUint32(dst[20:24], math.Float32bits(pos.Offset[1]))
	binary.LittleEndian.PutUint32(dst[24:28], math.Float32bits(pos.Offset[2]))
	binary.LittleEndian.PutUint32(dst[28:32], math.Float32bits(radius))
	return nil
}

// UnpackCellOffsetRecord decodes a 32-byte little-endian GPU-aligned cell-offset record.
func UnpackCellOffsetRecord(src []byte) (pos CellRelativePosition, flags uint32, radius float32, err error) {
	if len(src) < CellOffsetRecordBytes {
		return CellRelativePosition{}, 0, 0, errors.New("scene: source buffer smaller than CellOffsetRecordBytes")
	}
	pos.Cell[0] = int32(binary.LittleEndian.Uint32(src[0:4]))
	pos.Cell[1] = int32(binary.LittleEndian.Uint32(src[4:8]))
	pos.Cell[2] = int32(binary.LittleEndian.Uint32(src[8:12]))
	flags = binary.LittleEndian.Uint32(src[12:16])
	pos.Offset[0] = math.Float32frombits(binary.LittleEndian.Uint32(src[16:20]))
	pos.Offset[1] = math.Float32frombits(binary.LittleEndian.Uint32(src[20:24]))
	pos.Offset[2] = math.Float32frombits(binary.LittleEndian.Uint32(src[24:28]))
	radius = math.Float32frombits(binary.LittleEndian.Uint32(src[28:32]))
	return pos, flags, radius, nil
}

// CameraPose64 describes a camera pose in 64-bit world coordinates.
type CameraPose64 struct {
	Position [3]float64
	Rotation Euler
	FOV      float64
	Near     float64
	Far      float64
	Aspect   float64
}

// FloatingOriginState tracks the active 64-bit rebasing origin, cell-relative origin
// representation, shift hysteresis, and camera-local matrix construction.
type FloatingOriginState struct {
	Config         FloatingOriginConfig
	Origin         [3]float64
	OriginCell     [3]int32
	OriginOffset   [3]float32
	CameraWorld    [3]float64
	CameraLocal    [3]float64
	ShiftCount     uint64
	LastShiftDelta [3]float64
	initialized    bool
}

// NewFloatingOriginState constructs a FloatingOriginState with normalized defaults.
func NewFloatingOriginState(cfg FloatingOriginConfig) *FloatingOriginState {
	norm := cfg.Normalized()
	return &FloatingOriginState{
		Config: norm,
	}
}

// SetOrigin sets the current floating origin explicitly in 64-bit world coordinates
// and refreshes OriginCell, OriginOffset, and CameraLocal.
func (s *FloatingOriginState) SetOrigin(origin [3]float64) {
	if s == nil {
		return
	}
	s.Config = s.Config.Normalized()
	for i := 0; i < 3; i++ {
		if !isFiniteFloat64(origin[i]) {
			origin[i] = 0
		}
	}
	s.Origin = origin
	packed := PackCellRelative(origin, s.Config.CellSize)
	s.OriginCell = packed.Cell
	s.OriginOffset = packed.Offset
	s.CameraLocal = [3]float64{
		s.CameraWorld[0] - s.Origin[0],
		s.CameraWorld[1] - s.Origin[1],
		s.CameraWorld[2] - s.Origin[2],
	}
	s.initialized = true
}

// Update advances the floating origin for a new 64-bit camera world position.
// Rebasing only triggers when the Chebyshev distance from Origin exceeds
// ShiftThreshold + Hysteresis, preventing boundary thrashing.
func (s *FloatingOriginState) Update(cameraWorld [3]float64) (shifted bool, delta [3]float64) {
	if s == nil {
		return false, [3]float64{}
	}
	s.Config = s.Config.Normalized()
	for i := 0; i < 3; i++ {
		if !isFiniteFloat64(cameraWorld[i]) {
			cameraWorld[i] = 0
		}
	}
	s.CameraWorld = cameraWorld

	trigger := s.Config.ShiftThreshold + s.Config.Hysteresis
	dx := det.Abs(cameraWorld[0] - s.Origin[0])
	dy := det.Abs(cameraWorld[1] - s.Origin[1])
	dz := det.Abs(cameraWorld[2] - s.Origin[2])
	maxAxis := det.Max(dx, det.Max(dy, dz))

	if !s.initialized || maxAxis > trigger {
		newOrigin := s.computeRebasedOrigin(cameraWorld)
		delta = [3]float64{
			newOrigin[0] - s.Origin[0],
			newOrigin[1] - s.Origin[1],
			newOrigin[2] - s.Origin[2],
		}
		s.SetOrigin(newOrigin)
		if delta[0] != 0 || delta[1] != 0 || delta[2] != 0 {
			s.ShiftCount++
			s.LastShiftDelta = delta
			shifted = true
		}
	}

	s.CameraLocal = [3]float64{
		cameraWorld[0] - s.Origin[0],
		cameraWorld[1] - s.Origin[1],
		cameraWorld[2] - s.Origin[2],
	}
	return shifted, delta
}

func (s *FloatingOriginState) computeRebasedOrigin(cameraWorld [3]float64) [3]float64 {
	if s.Config.SnapToCell {
		cs := s.Config.CellSize
		return [3]float64{
			float64(det.Round(cameraWorld[0]/cs) * cs),
			float64(det.Round(cameraWorld[1]/cs) * cs),
			float64(det.Round(cameraWorld[2]/cs) * cs),
		}
	}
	if s.Config.SnapStep > 0 {
		step := s.Config.SnapStep
		return [3]float64{
			float64(det.Round(cameraWorld[0]/step) * step),
			float64(det.Round(cameraWorld[1]/step) * step),
			float64(det.Round(cameraWorld[2]/step) * step),
		}
	}
	return cameraWorld
}

// RebasePoint subtracts the floating origin in 64-bit precision and returns a float32 local coordinate.
func (s *FloatingOriginState) RebasePoint(worldPos [3]float64) [3]float32 {
	p64 := s.RebasePoint64(worldPos)
	return [3]float32{float32(p64[0]), float32(p64[1]), float32(p64[2])}
}

// RebasePoint64 subtracts the floating origin in 64-bit precision.
func (s *FloatingOriginState) RebasePoint64(worldPos [3]float64) [3]float64 {
	if s == nil {
		return worldPos
	}
	return [3]float64{
		worldPos[0] - s.Origin[0],
		worldPos[1] - s.Origin[1],
		worldPos[2] - s.Origin[2],
	}
}

// RebaseCellPosition converts a packed CellRelativePosition directly to floating-origin-local float32.
func (s *FloatingOriginState) RebaseCellPosition(pos CellRelativePosition) [3]float32 {
	if s == nil {
		return pos.Offset
	}
	return RebaseCellRelative(pos, s.OriginCell, s.OriginOffset, s.Config.CellSize)
}

// ComputeLocalModelMatrix computes a column-major float32 model matrix whose translation is
// worldPos - Origin computed in float64, matching GoSX's Rz * Ry * Rx Euler convention.
func (s *FloatingOriginState) ComputeLocalModelMatrix(worldPos [3]float64, rot Euler, scale Vector3) [16]float32 {
	local := s.RebasePoint64(worldPos)
	return eulerModelMatrixFloat32(local, rot, resolvedSceneScale(scale))
}

// ComputeCameraRelativeModelMatrix computes a column-major float32 model matrix whose
// translation is worldPos - CameraWorld computed in float64 (camera at local origin).
func (s *FloatingOriginState) ComputeCameraRelativeModelMatrix(worldPos [3]float64, rot Euler, scale Vector3) [16]float32 {
	var camWorld [3]float64
	if s != nil {
		camWorld = s.CameraWorld
	}
	local := [3]float64{
		worldPos[0] - camWorld[0],
		worldPos[1] - camWorld[1],
		worldPos[2] - camWorld[2],
	}
	return eulerModelMatrixFloat32(local, rot, resolvedSceneScale(scale))
}

// ComputeLocalViewMatrix computes a column-major float32 view matrix in floating-origin-local
// coordinates, matching GoSX's scenePBRViewMatrix inverse Euler convention.
func (s *FloatingOriginState) ComputeLocalViewMatrix(cam CameraPose64) [16]float32 {
	camLocal := s.RebasePoint64(cam.Position)
	return viewMatrixFloat32(camLocal, cam.Rotation)
}

// ComputeCameraRelativeViewMatrix computes a column-major float32 view matrix with
// translation fixed at (0,0,0) for pure camera-relative rendering.
func ComputeCameraRelativeViewMatrix(rot Euler) [16]float32 {
	return viewMatrixFloat32([3]float64{0, 0, 0}, rot)
}

// ComputeLocalShadowCascadeMatrix computes a texel-snapped orthographic shadow cascade
// matrix in floating-origin-local coordinates. Texel snapping is performed in 64-bit
// world-space light coordinates before subtracting Origin so 16 km+ worlds have
// sub-millimeter precision and zero shadow-edge shimmer across camera motion or origin shifts.
func (s *FloatingOriginState) ComputeLocalShadowCascadeMatrix(
	lightDir [3]float64,
	cam CameraPose64,
	cascadeNear float64,
	cascadeFar float64,
	shadowSize int,
	sceneCenterWorld [3]float64,
	sceneRadius float64,
	webgpuDepth bool,
) [16]float32 {
	var origin [3]float64
	if s != nil {
		origin = s.Origin
	}
	if shadowSize < 1 {
		shadowSize = 1024
	}
	fov := cam.FOV
	if !isFiniteFloat64(fov) || fov <= 0 || fov >= 180 {
		fov = 60
	}
	aspect := cam.Aspect
	if !isFiniteFloat64(aspect) || aspect <= 0 {
		aspect = 1
	}
	near := det.Max(0.01, cascadeNear)
	far := det.Max(near+0.01, cascadeFar)

	// 1. Light basis (matches sceneWebGPUShadowLightBasis).
	fx, fy, fz := lightDir[0], lightDir[1], lightDir[2]
	fLen := det.Sqrt(float64(fx*fx) + float64(fy*fy) + float64(fz*fz))
	if !isFiniteFloat64(fLen) || fLen < 1e-6 {
		fx, fy, fz = 0, -1, 0
	} else {
		fx, fy, fz = fx/fLen, fy/fLen, fz/fLen
	}
	ux, uy, uz := 0.0, 1.0, 0.0
	if det.Abs(fy) > 0.99 {
		uy, uz = 0.0, 1.0
	}
	rx := float64(fy*uz) - float64(fz*uy)
	ry := float64(fz*ux) - float64(fx*uz)
	rz := float64(fx*uy) - float64(fy*ux)
	rLen := det.Sqrt(float64(rx*rx) + float64(ry*ry) + float64(rz*rz))
	if rLen < 1e-9 {
		rLen = 1
	}
	rx, ry, rz = rx/rLen, ry/rLen, rz/rLen
	upx := float64(ry*fz) - float64(rz*fy)
	upy := float64(rz*fx) - float64(rx*fz)
	upz := float64(rx*fy) - float64(ry*fx)

	// 2. Camera forward direction (local -Z rotated by cam.Rotation: Rz*Ry*Rx * (0,0,-1)).
	camFwd := rotateLocalForward(cam.Rotation)

	// 3. Bounding sphere of view sub-frustum [near, far].
	tanY := det.Tan(float64(fov*math.Pi) / 360.0)
	tanX := float64(tanY * aspect)
	sphereDist, sphereRadius := shadowSubFrustumSphere(near, far, tanX, tanY)

	// 4. World-space cascade center in float64, snapped to world-space shadow texels.
	worldCenter := [3]float64{
		cam.Position[0] + float64(camFwd[0]*sphereDist),
		cam.Position[1] + float64(camFwd[1]*sphereDist),
		cam.Position[2] + float64(camFwd[2]*sphereDist),
	}
	sizeF := float64(shadowSize)
	radius := float64(sphereRadius*sizeF) / det.Max(1.0, sizeF-2.0)
	texel := (2.0 * radius) / det.Max(1.0, sizeF)

	cr := float64(rx*worldCenter[0]) + float64(ry*worldCenter[1]) + float64(rz*worldCenter[2])
	cu := float64(upx*worldCenter[0]) + float64(upy*worldCenter[1]) + float64(upz*worldCenter[2])
	dr := float64(det.Round(cr/texel)*texel) - cr
	du := float64(det.Round(cu/texel)*texel) - cu

	snappedWorldX := worldCenter[0] + float64(rx*dr) + float64(upx*du)
	snappedWorldY := worldCenter[1] + float64(ry*dr) + float64(upy*du)
	snappedWorldZ := worldCenter[2] + float64(rz*dr) + float64(upz*du)

	// Rebase snapped cascade center and scene center into floating-origin-local float64.
	cx := snappedWorldX - origin[0]
	cy := snappedWorldY - origin[1]
	cz := snappedWorldZ - origin[2]
	scx := sceneCenterWorld[0] - origin[0]
	scy := sceneCenterWorld[1] - origin[1]
	scz := sceneCenterWorld[2] - origin[2]

	gx, gy, gz := cx-scx, cy-scy, cz-scz
	gap := det.Sqrt(float64(gx*gx) + float64(gy*gy) + float64(gz*gz))
	if !isFiniteFloat64(sceneRadius) || sceneRadius < 0 {
		sceneRadius = 0
	}
	back := det.Max(radius, gap+sceneRadius) + float64(radius*0.05)
	depth := back + radius

	ex := cx - float64(fx*back)
	ey := cy - float64(fy*back)
	ez := cz - float64(fz*back)

	tx := -(float64(rx*ex) + float64(ry*ey) + float64(rz*ez))
	ty := -(float64(upx*ex) + float64(upy*ey) + float64(upz*ez))
	tz := float64(fx*ex) + float64(fy*ey) + float64(fz*ez)

	view := [16]float64{
		rx, upx, -fx, 0,
		ry, upy, -fy, 0,
		rz, upz, -fz, 0,
		tx, ty, tz, 1,
	}

	var proj [16]float64
	if webgpuDepth {
		// Direct WebGPU clip depth [0, 1] for view z in [-depth, 0].
		proj = [16]float64{
			1.0 / radius, 0, 0, 0,
			0, 1.0 / radius, 0, 0,
			0, 0, -1.0 / depth, 0,
			0, 0, 0, 1,
		}
	} else {
		// GL clip depth [-1, 1] for view z in [-depth, 0].
		proj = [16]float64{
			1.0 / radius, 0, 0, 0,
			0, 1.0 / radius, 0, 0,
			0, 0, -2.0 / depth, 0,
			0, 0, -1, 1,
		}
	}

	prod := multiplyMat4Float64(proj, view)
	var out [16]float32
	for i := 0; i < 16; i++ {
		out[i] = float32(prod[i])
	}
	return out
}

func eulerModelMatrixFloat32(localPos [3]float64, rot Euler, scale Vector3) [16]float32 {
	cx, sx := det.Cos(rot.X), det.Sin(rot.X)
	cy, sy := det.Cos(rot.Y), det.Sin(rot.Y)
	cz, sz := det.Cos(rot.Z), det.Sin(rot.Z)

	r00 := float64(cy * cz)
	r10 := float64(cy * sz)
	r20 := -sy

	r01 := float64(float64(sx*sy)*cz) - float64(cx*sz)
	r11 := float64(float64(sx*sy)*sz) + float64(cx*cz)
	r21 := float64(sx * cy)

	r02 := float64(float64(cx*sy)*cz) + float64(sx*sz)
	r12 := float64(float64(cx*sy)*sz) - float64(sx*cz)
	r22 := float64(cx * cy)

	return [16]float32{
		float32(r00 * scale.X), float32(r10 * scale.X), float32(r20 * scale.X), 0,
		float32(r01 * scale.Y), float32(r11 * scale.Y), float32(r21 * scale.Y), 0,
		float32(r02 * scale.Z), float32(r12 * scale.Z), float32(r22 * scale.Z), 0,
		float32(localPos[0]), float32(localPos[1]), float32(localPos[2]), 1,
	}
}

func viewMatrixFloat32(camLocal [3]float64, rot Euler) [16]float32 {
	tx, ty, tz := -camLocal[0], -camLocal[1], -camLocal[2]
	sx, cx := det.Sin(-rot.X), det.Cos(-rot.X)
	sy, cy := det.Sin(-rot.Y), det.Cos(-rot.Y)
	sz, cz := det.Sin(-rot.Z), det.Cos(-rot.Z)

	r00 := float64(cy * cz)
	r01 := -float64(cy * sz)
	r02 := sy

	r10 := float64(cx*sz) + float64(float64(sx*sy)*cz)
	r11 := float64(cx*cz) - float64(float64(sx*sy)*sz)
	r12 := -float64(sx * cy)

	r20 := float64(sx*sz) - float64(float64(cx*sy)*cz)
	r21 := float64(sx*cz) + float64(float64(cx*sy)*sz)
	r22 := float64(cx * cy)

	d0 := float64(r00*tx) + float64(r01*ty) + float64(r02*tz)
	d1 := float64(r10*tx) + float64(r11*ty) + float64(r12*tz)
	d2 := float64(r20*tx) + float64(r21*ty) + float64(r22*tz)

	return [16]float32{
		float32(r00), float32(r10), float32(r20), 0,
		float32(r01), float32(r11), float32(r21), 0,
		float32(r02), float32(r12), float32(r22), 0,
		float32(d0), float32(d1), float32(d2), 1,
	}
}

func rotateLocalForward(rot Euler) [3]float64 {
	// Rz * Ry * Rx applied to (0, 0, -1):
	// Rx * (0,0,-1) = (0, sinX, -cosX)
	// Ry * (0, sinX, -cosX) = (-sinY*cosX, sinX, -cosY*cosX)
	// Rz * ... = (cz*(-sinY*cosX) - sz*sinX, sz*(-sinY*cosX) + cz*sinX, -cosY*cosX)
	cx, sx := det.Cos(rot.X), det.Sin(rot.X)
	cy, sy := det.Cos(rot.Y), det.Sin(rot.Y)
	cz, sz := det.Cos(rot.Z), det.Sin(rot.Z)
	x0 := -float64(sy * cx)
	y0 := sx
	z0 := -float64(cy * cx)
	return [3]float64{
		float64(cz*x0) - float64(sz*y0),
		float64(sz*x0) + float64(cz*y0),
		z0,
	}
}

func shadowSubFrustumSphere(near, far, tanX, tanY float64) (distance, radius float64) {
	k2 := float64(tanX*tanX) + float64(tanY*tanY)
	sum := far + near
	diff := far - near
	if diff <= 0 {
		return near, det.Max(0.01, float64(near*det.Sqrt(k2)))
	}
	c := float64(0.5*sum) + float64(float64(0.5*sum)*k2)
	if c > far {
		c = far
	} else if c < near {
		c = near
	}
	dn := c - near
	df := far - c
	r2Near := float64(dn*dn) + float64(float64(near*near)*k2)
	r2Far := float64(df*df) + float64(float64(far*far)*k2)
	return c, det.Sqrt(det.Max(r2Near, r2Far))
}

func multiplyMat4Float64(a, b [16]float64) [16]float64 {
	var out [16]float64
	for col := 0; col < 4; col++ {
		for row := 0; row < 4; row++ {
			out[col*4+row] = float64(a[row]*b[col*4]) +
				float64(a[4+row]*b[col*4+1]) +
				float64(a[8+row]*b[col*4+2]) +
				float64(a[12+row]*b[col*4+3])
		}
	}
	return out
}

func isFiniteFloat64(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}
