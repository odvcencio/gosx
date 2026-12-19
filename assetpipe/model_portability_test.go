package assetpipe

import "testing"

func TestComputeModelCacheKeyPortableInputs(t *testing.T) {
	portable := func(name string, content []byte, opts BuildOptions) string {
		return computeModelCacheKey(opts, BuildInput{Path: name, Name: "models/scene"}, content, func(string) ([]byte, error) {
			return nil, nil
		})
	}
	content := []byte(`{"asset":{"version":"2.0"}}`)
	base := BuildOptions{NoLOD: true, NoTextures: true}
	keyA := portable("/workspace/one/models/scene.gltf", content, base)
	keyB := portable("/workspace/two/models/scene.gltf", content, base)
	if keyA != keyB {
		t.Fatalf("portable inputs have different keys: %q != %q", keyA, keyB)
	}
	if changed := portable("/workspace/two/models/scene.gltf", []byte(`{"asset":{"version":"2.0"},"extras":{"changed":true}}`), base); changed == keyA {
		t.Fatal("changed source content retained cache key")
	}
	changedOptions := base
	changedOptions.NoLOD = false
	if changed := portable("/workspace/two/models/scene.gltf", content, changedOptions); changed == keyA {
		t.Fatal("changed pipeline options retained cache key")
	}
}

func TestComputeModelCacheKeyExternalSidecarChangesKey(t *testing.T) {
	source := []byte(`{"asset":{"version":"2.0"},"buffers":[{"uri":"mesh.bin"}]}`)
	input := BuildInput{Path: "/workspace/model.gltf", Name: "model"}
	opts := BuildOptions{NoLOD: true, NoTextures: true}
	resolve := func(data []byte) func(string) ([]byte, error) {
		return func(string) ([]byte, error) { return data, nil }
	}
	keyA := computeModelCacheKey(opts, input, source, resolve([]byte("one")))
	keyB := computeModelCacheKey(opts, input, source, resolve([]byte("two")))
	if keyA == keyB {
		t.Fatal("changed sidecar content retained cache key")
	}
}

func TestComputeModelCacheKeyDynamicMissingSidecarCannotAlias(t *testing.T) {
	source := []byte(`{"asset":{"version":"2.0"},"buffers":[{"uri":"mesh.bin"}]}`)
	input := BuildInput{Path: "/workspace/model.gltf", Name: "model"}
	opts := BuildOptions{NoLOD: true, NoTextures: true}
	missing := computeModelCacheKey(opts, input, source, func(string) ([]byte, error) { return nil, nil })
	present := computeModelCacheKey(opts, input, source, func(string) ([]byte, error) { return []byte("mesh"), nil })
	if missing == present {
		t.Fatal("missing and present sidecar aliased")
	}
}
