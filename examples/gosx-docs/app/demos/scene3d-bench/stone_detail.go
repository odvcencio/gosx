package docs

import (
	_ "embed"
	"sync"

	"m31labs.dev/gosx/scene"
)

const museumStoneDetail = museumAssets + "stone-detail-v1.ktx2"

//go:embed materials/stone-bands.sel.json
var stoneBandsArtifact []byte

var museumStoneBandsArtifact = sync.OnceValues(func() (scene.SelenaArtifact, error) {
	return scene.DecodeSelenaArtifact(stoneBandsArtifact)
})

var museumStoneDetailTexture = scene.SelenaTexture{URL: museumStoneDetail, ColorSpace: scene.TextureColorSpaceLinear}
var museumStoneBands = sync.OnceValues(func() (scene.CustomMaterial, error) {
	return materialFromStoneBands(museumStoneDetailTexture)
})
var museumStreamedStoneBands = sync.OnceValues(func() (scene.CustomMaterial, error) {
	return materialFromStoneBands(scene.SelenaMipStream{
		Fallback:      museumStoneDetailTexture,
		PreviewURL:    museumAssets + "stone-detail-v1-bc7-preview.ktx2",
		RefinementURL: museumAssets + "stone-detail-v1-bc7-refinement.ktx2",
	})
})

func materialFromStoneBands(detail any) (scene.CustomMaterial, error) {
	artifact, err := museumStoneBandsArtifact()
	if err != nil {
		return scene.CustomMaterial{}, err
	}
	material, _, err := scene.MaterialFromSelenaArtifact(artifact, scene.SelenaMaterialOptions{
		Uniforms: map[string]any{"terrainDetail": detail},
	})
	return material, err
}

func benchStoneBands(streamed bool) (scene.CustomMaterial, error) {
	if streamed {
		return museumStreamedStoneBands()
	}
	return museumStoneBands()
}

func applyMuseumStoneBands(props *scene.Props, streamed bool) error {
	material, err := benchStoneBands(streamed)
	if err != nil {
		return err
	}
	for i, node := range props.Graph.Nodes {
		mesh, ok := node.(scene.Mesh)
		if !ok {
			continue
		}
		standard, ok := mesh.Material.(scene.StandardMaterial)
		if ok && standard.Texture == museumAssets+"sandstone.jpg" {
			mesh.Material = material
			props.Graph.Nodes[i] = mesh
		}
	}
	return nil
}
