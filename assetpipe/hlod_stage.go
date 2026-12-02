package assetpipe

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path"
	"path/filepath"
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

// CompressGLB compresses glb according to opts. When opts.Mode is CompressDraco
// or CompressAuto, it checks for an external Draco CLI encoder (`gltfpack` or
// `draco_encoder`) and runs it when present; if unavailable, it falls back
// gracefully to pure-Go EXT_meshopt_compression without failing.
func CompressGLB(glb []byte, opts CompressOptions) (CompressResult, error) {
	mode := opts.Mode
	if mode == CompressNone {
		return CompressResult{Data: glb, Backend: "none"}, nil
	}
	if mode == CompressDraco || mode == CompressAuto {
		if bin := findDracoTool(opts.EncoderBin); bin != "" {
			if out, err := runExternalDracoTool(bin, glb); err == nil && len(out) > 0 {
				return CompressResult{
					Data:    out,
					Backend: filepath.Base(bin),
					Stats:   MeshoptStats{BytesBefore: len(glb), BytesAfter: len(out)},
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
	compressed, stats, err := compressMeshopt(glb)
	if err != nil {
		return CompressResult{Data: glb, Backend: "none", Warning: fmt.Sprintf("meshopt skipped: %v", err)}, nil
	}
	return CompressResult{Data: compressed, Backend: "meshopt-go", Stats: stats}, nil
}

func findDracoTool(explicit string) string {
	if s := strings.TrimSpace(explicit); s != "" {
		if p, err := exec.LookPath(s); err == nil {
			return p
		}
		return ""
	}
	for _, name := range []string{"gltfpack", "draco_encoder"} {
		if p, err := exec.LookPath(name); err == nil {
			return p
		}
	}
	return ""
}

func runExternalDracoTool(bin string, glb []byte) ([]byte, error) {
	tmpDir, err := os.MkdirTemp("", "gosx-draco-*")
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
	if strings.Contains(strings.ToLower(filepath.Base(bin)), "gltfpack") {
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

// buildHLODFromBuiltModels extracts triangle meshes from built GLBs, computes a
// deterministic quadric-decimated HLOD hierarchy using assetpipe/hlod, writes
// binary cluster proxies + hlod.manifest.json under outDir, and returns the
// output variants and generated file bytes for DAG caching.
func buildHLODFromBuiltModels(inputs []BuildInput, outDir string, opts HLODBuildOptions) (hlod.BuildResult, []Variant, map[string][]byte, error) {
	var sources []hlod.SourceMesh
	for idx, in := range inputs {
		glbPath := filepath.Join(outDir, filepath.FromSlash(in.Name+".glb"))
		var pos, nrm, uvs []float32
		var indices []uint32
		var ok bool
		if data, err := os.ReadFile(glbPath); err == nil {
			if doc, err := gltfedit.Parse(data, nil); err == nil {
				pos, nrm, uvs, indices, ok = extractFirstTriangleMesh(doc)
			}
		}
		if !ok && in.Path != "" {
			if srcData, err := os.ReadFile(in.Path); err == nil {
				srcDir := filepath.Dir(in.Path)
				resolve := func(uri string) ([]byte, error) {
					if strings.Contains(uri, "..") || filepath.IsAbs(uri) {
						return nil, fmt.Errorf("URI %q leaves asset dir", uri)
					}
					return os.ReadFile(filepath.Join(srcDir, filepath.FromSlash(uri)))
				}
				if srcDoc, err := gltfedit.Parse(srcData, resolve); err == nil {
					pos, nrm, uvs, indices, ok = extractFirstTriangleMesh(srcDoc)
				}
			}
		}
		if !ok {
			continue
		}
		sources = append(sources, hlod.SourceMesh{
			ID:            in.Name,
			Positions:     pos,
			Normals:       nrm,
			UVs:           uvs,
			Indices:       indices,
			WorldPosition: [3]float64{float64(idx) * 2.0, 0, 0},
			Scale:         [3]float64{1, 1, 1},
		})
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

func extractFirstTriangleMesh(doc *gltfedit.Document) (pos, nrm, uvs []float32, indices []uint32, ok bool) {
	if doc == nil {
		return nil, nil, nil, nil, false
	}
	for _, mesh := range doc.Meshes {
		for _, prim := range mesh.Primitives {
			if prim.Mode != nil && *prim.Mode != 4 {
				continue
			}
			if len(prim.Extensions) > 0 {
				continue
			}
			posIdx, hasPos := prim.Attributes["POSITION"]
			if !hasPos {
				continue
			}
			positions, posComp, err := doc.ReadAccessor(posIdx)
			if err != nil || posComp != 3 || len(positions) < 9 {
				continue
			}
			vertexCount := len(positions) / 3
			pos = make([]float32, len(positions))
			for i, v := range positions {
				pos[i] = float32(v)
			}
			if nIdx, hasN := prim.Attributes["NORMAL"]; hasN {
				if normals, nComp, err := doc.ReadAccessor(nIdx); err == nil && nComp == 3 && len(normals) == len(positions) {
					nrm = make([]float32, len(normals))
					for i := 0; i < vertexCount; i++ {
						x, y, z := normals[i*3], normals[i*3+1], normals[i*3+2]
						l := math.Sqrt(x*x + y*y + z*z)
						if l > 0 {
							nrm[i*3], nrm[i*3+1], nrm[i*3+2] = float32(x/l), float32(y/l), float32(z/l)
						} else {
							nrm[i*3+1] = 1
						}
					}
				}
			}
			if tIdx, hasT := prim.Attributes["TEXCOORD_0"]; hasT {
				if texcoords, tComp, err := doc.ReadAccessor(tIdx); err == nil && tComp == 2 && len(texcoords) == vertexCount*2 {
					uvs = make([]float32, len(texcoords))
					for i, v := range texcoords {
						uvs[i] = float32(v)
					}
				}
			}
			if prim.Indices != nil {
				idx, err := doc.ReadIndices(*prim.Indices)
				if err != nil || len(idx) < 3 {
					continue
				}
				indices = idx
			} else {
				indices = make([]uint32, vertexCount)
				for i := range indices {
					indices[i] = uint32(i)
				}
			}
			return pos, nrm, uvs, indices, true
		}
	}
	return nil, nil, nil, nil, false
}
