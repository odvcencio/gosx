package assetpipe

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/assetpipe/hlod"
)

// CompressMode selects geometry compression backend for BuildModels / CompressGLB.
type CompressMode string

const (
	CompressNone    CompressMode = ""
	CompressMeshopt CompressMode = "meshopt"
	CompressDraco   CompressMode = "draco"
	CompressAuto    CompressMode = "auto"
)

// CompressOptions configures geometry compression with external Draco CLI
// support and pure-Go meshopt fallback when CLI tools are absent.
type CompressOptions struct {
	Mode       CompressMode
	EncoderBin string
}

// CompressResult reports which backend compressed the GLB and whether a
// pure-Go fallback was used.
type CompressResult struct {
	Data         []byte
	Backend      string
	FallbackUsed bool
	Warning      string
	Stats        MeshoptStats
}

// HLODBuildOptions configures world-space HLOD cluster proxy generation during
// BuildModels.
type HLODBuildOptions struct {
	Enabled            bool
	CellSize           float64
	Levels             int
	TargetRatio        float64
	MaxErrorFraction   float64
	BaseSwitchDistance float64
}

// HLODManifestFileName is written alongside assets.manifest.json when HLOD
// clustering is enabled.
const HLODManifestFileName = "hlod.manifest.json"

// CompressGLB compresses glb according to opts. An explicit EncoderBin is
// honoured for any mode and explicit CompressDraco looks for
// `draco_transcoder` on PATH. CompressAuto without an explicit EncoderBin
// deterministically uses the built-in pure-Go EXT_meshopt_compression
// encoder regardless of PATH (browser loaders reject Draco): it never
// probes for draco_transcoder/gltfpack. Unavailable external tools fall
// back gracefully to pure-Go EXT_meshopt_compression without failing.
func CompressGLB(glb []byte, opts CompressOptions) (CompressResult, error) {
	mode := opts.Mode
	if mode == CompressNone {
		return CompressResult{Data: glb, Backend: "none"}, nil
	}
	if bin, kind := resolveExternalEncoder(mode, opts.EncoderBin); bin != "" {
		if out, err := runExternalCompressionTool(bin, kind, glb); err == nil && len(out) > 0 {
			backend := filepath.Base(bin)
			if kind == "meshopt" {
				backend = "gltfpack-meshopt"
			}
			fallback := mode == CompressDraco && kind != "draco"
			warn := ""
			if fallback {
				warn = "draco CLI unavailable; used gltfpack EXT_meshopt_compression fallback"
			}
			return CompressResult{
				Data:         out,
				Backend:      backend,
				FallbackUsed: fallback,
				Warning:      warn,
				Stats:        MeshoptStats{BytesBefore: len(glb), BytesAfter: len(out)},
			}, nil
		}
	}
	compressed, stats, err := compressMeshopt(glb)
	if err != nil {
		return CompressResult{
			Data:         glb,
			Backend:      "none",
			FallbackUsed: mode == CompressDraco,
			Warning:      fmt.Sprintf("compression skipped: %v", err),
		}, nil
	}
	warn := ""
	if mode == CompressDraco {
		warn = "draco CLI unavailable; used pure-Go EXT_meshopt_compression fallback"
	}
	return CompressResult{
		Data:         compressed,
		Backend:      "meshopt-go",
		FallbackUsed: mode == CompressDraco,
		Warning:      warn,
		Stats:        stats,
	}, nil
}

func classifyEncoderBinary(binPath string) string {
	base := strings.ToLower(filepath.Base(binPath))
	switch {
	case strings.Contains(base, "gltfpack"):
		return "meshopt"
	case strings.Contains(base, "draco_encoder"):
		// draco_encoder consumes raw OBJ/PLY -> .drc, not GLB files.
		return "unsupported"
	default:
		return "draco"
	}
}

func resolveExternalEncoder(mode CompressMode, explicit string) (string, string) {
	if mode == CompressNone {
		return "", ""
	}
	if s := strings.TrimSpace(explicit); s != "" {
		if p, err := exec.LookPath(s); err == nil {
			kind := classifyEncoderBinary(p)
			if kind != "unsupported" {
				return p, kind
			}
		}
		return "", ""
	}
	if mode == CompressAuto {
		// Deterministic built-in meshopt: ignore PATH entirely so a stray
		// draco_transcoder/gltfpack cannot make output non-reproducible or
		// Draco-encoded (rejected by browser loaders). An explicit
		// EncoderBin was already handled above and is preserved.
		return "", "meshopt-builtin"
	}
	if mode == CompressMeshopt {
		return "", ""
	}
	if p, err := exec.LookPath("draco_transcoder"); err == nil {
		return p, "draco"
	}
	return "", ""
}

func compressionCacheIdentity(opts CompressOptions) string {
	if opts.Mode == CompressNone {
		return "none"
	}
	bin, kind := resolveExternalEncoder(opts.Mode, opts.EncoderBin)
	if bin == "" {
		tool := "meshopt-go"
		if kind != "" {
			tool = kind
		}
		return fmt.Sprintf("mode=%s|tool=%s|fallback=meshopt-go", opts.Mode, tool)
	}
	data, err := os.ReadFile(bin)
	if err != nil {
		return fmt.Sprintf("mode=%s|tool=%s|kind=%s|err=%v", opts.Mode, bin, kind, err)
	}
	sum := sha256.Sum256(data)
	return fmt.Sprintf("mode=%s|tool=%s|kind=%s|sha256=%s", opts.Mode, bin, kind, hex.EncodeToString(sum[:]))
}

func runExternalCompressionTool(bin, kind string, glb []byte) ([]byte, error) {
	tmpDir, err := os.MkdirTemp("", "gosx-compress-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(tmpDir)
	inPath := filepath.Join(tmpDir, "in.glb")
	outPath := filepath.Join(tmpDir, "out.glb")
	if err := os.WriteFile(inPath, glb, 0o600); err != nil {
		return nil, err
	}
	var args []string
	if kind == "meshopt" {
		args = []string{"-i", inPath, "-o", outPath, "-cc"}
	} else {
		args = []string{"-i", inPath, "-o", outPath}
	}
	cmd := exec.Command(bin, args...)
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	return os.ReadFile(outPath)
}

// buildHLODFromBuiltModels extracts triangle meshes from built GLBs (and node
// hierarchy transforms), computes a deterministic quadric-decimated HLOD
// hierarchy using assetpipe/hlod, writes binary cluster proxies +
// hlod.manifest.json under outDir, and returns output variants and generated bytes.
func buildHLODFromBuiltModels(inputs []BuildInput, outDir string, opts HLODBuildOptions) (hlod.BuildResult, []Variant, map[string][]byte, error) {
	sortedInputs := append([]BuildInput(nil), inputs...)
	sort.Slice(sortedInputs, func(i, j int) bool {
		if sortedInputs[i].Name != sortedInputs[j].Name {
			return sortedInputs[i].Name < sortedInputs[j].Name
		}
		return sortedInputs[i].Path < sortedInputs[j].Path
	})
	var sources []hlod.SourceMesh
	for _, in := range sortedInputs {
		glbPath := filepath.Join(outDir, filepath.FromSlash(in.Name+".glb"))
		var extracted []hlod.SourceMesh
		if data, err := os.ReadFile(glbPath); err == nil {
			if doc, err := gltfedit.Parse(data, nil); err == nil {
				extracted = extractAllTriangleMeshes(doc, in.Name)
			}
		}
		if len(extracted) == 0 && in.Path != "" {
			if srcData, err := os.ReadFile(in.Path); err == nil {
				srcDir := filepath.Dir(in.Path)
				resolve := func(uri string) ([]byte, error) {
					if strings.Contains(uri, "..") || filepath.IsAbs(uri) {
						return nil, fmt.Errorf("URI %q leaves asset dir", uri)
					}
					return os.ReadFile(filepath.Join(srcDir, filepath.FromSlash(uri)))
				}
				if srcDoc, err := gltfedit.Parse(srcData, resolve); err == nil {
					extracted = extractAllTriangleMeshes(srcDoc, in.Name)
				}
			}
		}
		sources = append(sources, extracted...)
	}
	res, err := hlod.BuildHLODClusters(sources, hlod.BuildOptions{
		CellSize:           opts.CellSize,
		Levels:             opts.Levels,
		TargetRatio:        opts.TargetRatio,
		MaxErrorFraction:   opts.MaxErrorFraction,
		BaseSwitchDistance: opts.BaseSwitchDistance,
	})
	if err != nil {
		return hlod.BuildResult{}, nil, nil, err
	}
	files := map[string][]byte{}
	var variants []Variant
	for _, cl := range res.Clusters {
		packed, err := hlod.MarshalProxyMeshBinary(cl.Proxy)
		if err != nil {
			return hlod.BuildResult{}, nil, nil, err
		}
		uri := path.Join("hlod", cl.ID+".ghld")
		if err := writeFileUnder(outDir, uri, packed); err != nil {
			return hlod.BuildResult{}, nil, nil, err
		}
		files[uri] = packed
		variants = append(variants, Variant{
			URI:          uri,
			Kind:         "hlod-proxy",
			Quality:      fmt.Sprintf("L%d", cl.Level),
			SourceAction: "hlod-build",
			State:        VariantBuilt,
			Bytes:        int64(len(packed)),
		})
	}
	manifestBytes, err := json.MarshalIndent(res, "", "  ")
	if err != nil {
		return hlod.BuildResult{}, nil, nil, err
	}
	manifestBytes = append(manifestBytes, '\n')
	if err := writeFileUnder(outDir, HLODManifestFileName, manifestBytes); err != nil {
		return hlod.BuildResult{}, nil, nil, err
	}
	files[HLODManifestFileName] = manifestBytes
	variants = append(variants, Variant{
		URI:          HLODManifestFileName,
		Kind:         "hlod-manifest",
		SourceAction: "hlod-build",
		State:        VariantBuilt,
		Bytes:        int64(len(manifestBytes)),
	})
	return res, variants, files, nil
}

func extractAllTriangleMeshes(doc *gltfedit.Document, modelName string) []hlod.SourceMesh {
	if doc == nil {
		return nil
	}
	var out []hlod.SourceMesh
	visitedMeshes := map[int]bool{}

	appendMeshPrims := func(nodePrefix string, meshIdx int, worldMat mat4, node *gltfedit.Node) {
		if meshIdx < 0 || meshIdx >= len(doc.Meshes) {
			return
		}
		visitedMeshes[meshIdx] = true
		mesh := doc.Meshes[meshIdx]
		worlds := instanceWorldMatrices(doc, node, worldMat)
		for primIdx, prim := range mesh.Primitives {
			for instIdx, world := range worlds {
				id := fmt.Sprintf("%s#%sm%d.p%d", modelName, nodePrefix, meshIdx, primIdx)
				if len(worlds) > 1 {
					id += fmt.Sprintf(".i%d", instIdx)
				}
				src, ok := extractPrimitiveSource(doc, prim, world, id)
				if ok {
					out = append(out, src)
				}
			}
		}
	}

	if len(doc.Nodes) > 0 {
		var roots []int
		if len(doc.Scenes) > 0 {
			roots = append(roots, doc.Scenes[0].Nodes...)
		} else {
			hasParent := make([]bool, len(doc.Nodes))
			for _, node := range doc.Nodes {
				for _, child := range node.Children {
					if child >= 0 && child < len(hasParent) {
						hasParent[child] = true
					}
				}
			}
			for i := range doc.Nodes {
				if !hasParent[i] {
					roots = append(roots, i)
				}
			}
		}
		visiting := map[int]bool{}
		var walk func(nodeIdx int, parentMat mat4)
		walk = func(nodeIdx int, parentMat mat4) {
			if nodeIdx < 0 || nodeIdx >= len(doc.Nodes) || visiting[nodeIdx] {
				return
			}
			visiting[nodeIdx] = true
			defer delete(visiting, nodeIdx)
			node := doc.Nodes[nodeIdx]
			worldMat := parentMat.mul(localNodeMat4(node.Matrix, node.Translation, node.Rotation, node.Scale))
			if node.Mesh != nil {
				appendMeshPrims(fmt.Sprintf("n%d.", nodeIdx), *node.Mesh, worldMat, &node)
			}
			for _, child := range node.Children {
				walk(child, worldMat)
			}
		}
		for _, rootIdx := range roots {
			walk(rootIdx, identityMat4())
		}
	}

	for meshIdx := range doc.Meshes {
		if !visitedMeshes[meshIdx] {
			appendMeshPrims("", meshIdx, identityMat4(), nil)
		}
	}
	return out
}

// instanceWorldMatrices expands EXT_mesh_gpu_instancing transforms composed
// with the holder node's world transform, one matrix per instance.
func instanceWorldMatrices(doc *gltfedit.Document, node *gltfedit.Node, world mat4) []mat4 {
	if doc == nil || node == nil {
		return []mat4{world}
	}
	attrs := gltfedit.InstanceAttributes(*node)
	if len(attrs) == 0 {
		return []mat4{world}
	}
	read := func(name string, components int) []float64 {
		index, ok := attrs[name]
		if !ok {
			return nil
		}
		values, got, err := doc.ReadAccessor(index)
		if err != nil || got != components {
			return nil
		}
		return values
	}
	translations := read("TRANSLATION", 3)
	rotations := read("ROTATION", 4)
	scales := read("SCALE", 3)
	count := 0
	for si, set := range [][]float64{translations, rotations, scales} {
		if len(set) > 0 {
			n := len(set)
			if si == 1 {
				n /= 4
			} else {
				n /= 3
			}
			if n > count {
				count = n
			}
		}
	}
	if count == 0 {
		return []mat4{world}
	}
	worlds := make([]mat4, 0, count)
	for i := 0; i < count; i++ {
		var t, r, s []float64
		if len(translations) >= (i+1)*3 {
			t = translations[i*3 : (i+1)*3]
		}
		if len(rotations) >= (i+1)*4 {
			r = rotations[i*4 : (i+1)*4]
		}
		if len(scales) >= (i+1)*3 {
			s = scales[i*3 : (i+1)*3]
		}
		worlds = append(worlds, world.mul(localNodeMat4(nil, t, r, s)))
	}
	return worlds
}

func normalMatrixUpper3x3(m mat4) [9]float64 {
	// Cofactor matrix of upper-left 3x3 (equals det * inverse-transpose), which
	// keeps normals perpendicular to transformed surfaces under non-uniform scale.
	a00, a01, a02 := m[0], m[4], m[8]
	a10, a11, a12 := m[1], m[5], m[9]
	a20, a21, a22 := m[2], m[6], m[10]
	c00 := a11*a22 - a12*a21
	c01 := -(a10*a22 - a12*a20)
	c02 := a10*a21 - a11*a20
	c10 := -(a01*a22 - a02*a21)
	c11 := a00*a22 - a02*a20
	c12 := -(a00*a21 - a01*a20)
	c20 := a01*a12 - a02*a11
	c21 := -(a00*a12 - a02*a10)
	c22 := a00*a11 - a01*a10
	det := a00*c00 + a01*c01 + a02*c02
	if math.Abs(det) < 1e-12 {
		return [9]float64{a00, a01, a02, a10, a11, a12, a20, a21, a22}
	}
	invDet := 1.0 / det
	if det < 0 {
		invDet = -invDet
	}
	return [9]float64{
		c00 * invDet, c01 * invDet, c02 * invDet,
		c10 * invDet, c11 * invDet, c12 * invDet,
		c20 * invDet, c21 * invDet, c22 * invDet,
	}
}

func extractPrimitiveSource(doc *gltfedit.Document, prim gltfedit.Primitive, worldMat mat4, id string) (hlod.SourceMesh, bool) {
	if prim.Mode != nil && *prim.Mode != 4 {
		return hlod.SourceMesh{}, false
	}
	if len(prim.Extensions) > 0 {
		return hlod.SourceMesh{}, false
	}
	posIdx, hasPos := prim.Attributes["POSITION"]
	if !hasPos {
		return hlod.SourceMesh{}, false
	}
	positions, posComp, err := doc.ReadAccessor(posIdx)
	if err != nil || posComp != 3 || len(positions) < 9 {
		return hlod.SourceMesh{}, false
	}
	vertexCount := len(positions) / 3
	var indices []uint32
	if prim.Indices != nil {
		idx, err := doc.ReadIndices(*prim.Indices)
		if err != nil || len(idx) < 3 {
			return hlod.SourceMesh{}, false
		}
		indices = idx
	} else {
		indices = make([]uint32, vertexCount)
		for i := range indices {
			indices[i] = uint32(i)
		}
	}

	worldVerts := make([]float64, len(positions))
	bMin := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	bMax := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for i := 0; i < vertexCount; i++ {
		wp := worldMat.point([3]float64{positions[i*3], positions[i*3+1], positions[i*3+2]})
		worldVerts[i*3], worldVerts[i*3+1], worldVerts[i*3+2] = wp[0], wp[1], wp[2]
		for k := 0; k < 3; k++ {
			if wp[k] < bMin[k] {
				bMin[k] = wp[k]
			}
			if wp[k] > bMax[k] {
				bMax[k] = wp[k]
			}
		}
	}
	worldCenter := [3]float64{
		0.5 * (bMin[0] + bMax[0]),
		0.5 * (bMin[1] + bMax[1]),
		0.5 * (bMin[2] + bMax[2]),
	}
	pos := make([]float32, len(positions))
	for i := 0; i < vertexCount; i++ {
		pos[i*3] = float32(worldVerts[i*3] - worldCenter[0])
		pos[i*3+1] = float32(worldVerts[i*3+1] - worldCenter[1])
		pos[i*3+2] = float32(worldVerts[i*3+2] - worldCenter[2])
	}

	var nrm []float32
	if nIdx, hasN := prim.Attributes["NORMAL"]; hasN {
		if normals, nComp, err := doc.ReadAccessor(nIdx); err == nil && nComp == 3 && len(normals) == len(positions) {
			nm := normalMatrixUpper3x3(worldMat)
			nrm = make([]float32, len(normals))
			for i := 0; i < vertexCount; i++ {
				nx, ny, nz := normals[i*3], normals[i*3+1], normals[i*3+2]
				tx := nm[0]*nx + nm[1]*ny + nm[2]*nz
				ty := nm[3]*nx + nm[4]*ny + nm[5]*nz
				tz := nm[6]*nx + nm[7]*ny + nm[8]*nz
				l := math.Sqrt(tx*tx + ty*ty + tz*tz)
				if l > 0 {
					nrm[i*3], nrm[i*3+1], nrm[i*3+2] = float32(tx/l), float32(ty/l), float32(tz/l)
				} else {
					nrm[i*3+1] = 1
				}
			}
		}
	}
	var uvs []float32
	if tIdx, hasT := prim.Attributes["TEXCOORD_0"]; hasT {
		if texcoords, tComp, err := doc.ReadAccessor(tIdx); err == nil && tComp == 2 && len(texcoords) == vertexCount*2 {
			uvs = make([]float32, len(texcoords))
			for i, v := range texcoords {
				uvs[i] = float32(v)
			}
		}
	}
	var matID uint32
	if prim.Material != nil && *prim.Material >= 0 {
		matID = uint32(*prim.Material + 1)
	}
	return hlod.SourceMesh{
		ID:            id,
		Positions:     pos,
		Normals:       nrm,
		UVs:           uvs,
		Indices:       indices,
		WorldPosition: worldCenter,
		Scale:         [3]float64{1, 1, 1},
		MaterialID:    matID,
	}, true
}
