package hydrate

import (
	"bytes"
	"encoding/json"
	"m31labs.dev/gosx/controller"
	"testing"
)

func TestManifestBasePathCopiesURLsAndKeepsProps(t *testing.T) {
	m := NewManifest()
	m.LazyChunks = map[string]string{"scene3d-command": "/gosx/command.js"}
	m.Runtime = RuntimeRef{Path: "/gosx/runtime.wasm"}
	m.Bundles["main"] = BundleRef{Path: "/gosx/runtime.wasm"}
	m.Islands = []IslandEntry{{ProgramRef: "/gosx/islands/counter.gxi", Props: json.RawMessage(`{"text":"/unchanged"}`)}}
	m.ComputeIslands = []ComputeIslandEntry{{ProgramRef: "/gosx/compute.gxi"}}
	m.Engines = []EngineEntry{{ProgramRef: "/gosx/engine.wasm"}, {ProgramRef: "https://assets.example/engine.wasm"}}
	m.Hubs = []HubEntry{{Path: "/ws", Input: &HubInputConfig{CPUEndpoint: "/api/start"}}, {Path: "wss://realtime.example/ws"}}
	m.Controllers = []ControllerEntry{{Config: controller.Config{Resources: []controller.FetchResource{{URL: "/api/state"}}}}}
	m.TextureVariants = map[string][]ManifestVariantRef{"/texture.png": {{URI: "/texture.ktx2"}}}
	before, _ := m.Marshal()
	out := m.WithBasePath("/.proxy/game")
	if out.Runtime.Path != "/.proxy/game/gosx/runtime.wasm" || out.Islands[0].ProgramRef != "/.proxy/game/gosx/islands/counter.gxi" || out.ComputeIslands[0].ProgramRef != "/.proxy/game/gosx/compute.gxi" || out.Engines[0].ProgramRef != "/.proxy/game/gosx/engine.wasm" || out.Hubs[0].Path != "/.proxy/game/ws" || out.Controllers[0].Config.Resources[0].URL != "/.proxy/game/api/state" || out.Hubs[0].Input.CPUEndpoint != "/.proxy/game/api/start" || out.TextureVariants["/texture.png"][0].URI != "/.proxy/game/texture.ktx2" {
		t.Fatalf("URLs: %+v", out)
	}
	if out.LazyChunks["scene3d-command"] != "/.proxy/game/gosx/command.js" {
		t.Fatal(out.LazyChunks)
	}
	if out.Engines[1].ProgramRef != m.Engines[1].ProgramRef || out.Hubs[1].Path != m.Hubs[1].Path || string(out.Islands[0].Props) != string(m.Islands[0].Props) {
		t.Fatal("external URLs or props changed")
	}
	after, _ := m.Marshal()
	if string(before) != string(after) {
		t.Fatal("shared manifest mutated")
	}
	twice, _ := out.WithBasePath("/.proxy/game").Marshal()
	once, _ := out.Marshal()
	if string(twice) != string(once) {
		t.Fatal("double prefix")
	}
}

func TestTextureVariantsMatchPublicModelRelativePaths(t *testing.T) {
	m := NewManifest()
	m.TextureVariants = map[string][]ManifestVariantRef{
		"assets/wood.png":               {{URI: "/assets/wood.ktx2"}},
		"/assets/stone.png":             {{URI: "/assets/stone.ktx2"}},
		"https://cdn.example/other.png": {{URI: "https://cdn.example/other.ktx2"}},
	}
	out := m.WithBasePath("/.proxy/game")
	for _, source := range []string{"wood", "stone"} {
		// ../assets/<source>.png resolved against /.proxy/game/models/city.gltf.
		key := "/.proxy/game/assets/" + source + ".png"
		if refs := out.TextureVariants[key]; len(refs) != 1 || refs[0].URI != "/.proxy/game/assets/"+source+".ktx2" {
			t.Fatalf("public texture lookup %s: %+v", key, refs)
		}
	}
	if len(m.TextureVariants) != 3 || m.TextureVariants["assets/wood.png"][0].URI != "/assets/wood.ktx2" {
		t.Fatal("authored manifest mutated")
	}
	if len(out.TextureVariants) != 5 {
		t.Fatal("external key rewritten", out.TextureVariants)
	}
	once, _ := out.Marshal()
	twice, _ := out.WithBasePath("/.proxy/game").Marshal()
	if string(once) != string(twice) {
		t.Fatal("public aliases are not idempotent")
	}
}

func TestManifestBasePathCollidesWithInternalURLs(t *testing.T) {
	m := NewManifest()
	m.Runtime.Path = "/news/runtime.wasm"
	m.Hubs = []HubEntry{{Path: "/news"}}
	m.Engines = []EngineEntry{{Kind: "video", Props: json.RawMessage(`{"src":"/news/movie.webm"}`)}}
	out := m.WithBasePath("/news")
	if out.Runtime.Path != "/news/news/runtime.wasm" || out.Hubs[0].Path != "/news/news" || string(out.Engines[0].Props) != `{"src":"/news/news/movie.webm"}` {
		t.Fatalf("colliding URLs: %+v, props=%s", out, out.Engines[0].Props)
	}
	if out.WithBasePath("/news") != out {
		t.Fatal("same mount applied twice")
	}
	other := out.WithBasePath("/other")
	if other.Runtime.Path != "/other/news/runtime.wasm" || other.Hubs[0].Path != "/other/news" || m.Hubs[0].Path != "/news" {
		t.Fatal("remount did not use original internal URLs", other)
	}
}

func TestManifestBasePathDoesNotCopyEmptyCollections(t *testing.T) {
	m := NewManifest()
	m.Islands = make([]IslandEntry, 0, 1)
	m.ComputeIslands = make([]ComputeIslandEntry, 0, 1)
	m.Engines = make([]EngineEntry, 0, 1)
	m.Hubs = make([]HubEntry, 0, 1)
	m.Features = make([]string, 0, 1)
	m.Controllers = []ControllerEntry{{Config: controller.Config{Resources: make([]controller.FetchResource, 0, 1)}}}
	m.LazyChunks = make(map[string]string)
	m.TextureVariants = make(map[string][]ManifestVariantRef)

	out := m.WithBasePath("/mount")
	if out.Islands == nil || cap(out.Islands) != 1 || out.ComputeIslands == nil || cap(out.ComputeIslands) != 1 ||
		out.Engines == nil || cap(out.Engines) != 1 || out.Hubs == nil || cap(out.Hubs) != 1 ||
		out.Features == nil || cap(out.Features) != 1 || out.Controllers[0].Config.Resources == nil || cap(out.Controllers[0].Config.Resources) != 1 {
		t.Fatal("empty slices were not retained without copying")
	}

	out.Bundles["probe"] = BundleRef{}
	out.LazyChunks["probe"] = "value"
	out.TextureVariants["probe"] = nil
	if _, ok := m.Bundles["probe"]; !ok {
		t.Fatal("empty Bundles map was copied")
	}
	if _, ok := m.LazyChunks["probe"]; !ok {
		t.Fatal("empty LazyChunks map was copied")
	}
	if _, ok := m.TextureVariants["probe"]; !ok {
		t.Fatal("empty TextureVariants map was copied")
	}
}

func TestEnginePropsBasePathSkipsPropsWithoutSlash(t *testing.T) {
	props := json.RawMessage(`{"src":"relative","unknown":{"enabled":true,"count":42}}`)
	got := enginePropsWithBasePath("/mount", EngineEntry{Kind: "video", Props: props})
	if !bytes.Equal(got, props) {
		t.Fatalf("props without URL paths changed: got %s, want %s", got, props)
	}
	if len(got) == 0 || &got[0] != &props[0] {
		t.Fatal("props without URL paths were copied")
	}
}

func TestEnginePropsBasePathPrefixesUnicodeEscapedSlash(t *testing.T) {
	props := json.RawMessage(`{"src":"\u002fmovie.webm"}`)
	got := enginePropsWithBasePath("/mount", EngineEntry{Kind: "video", Props: props})
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(got, &fields); err != nil {
		t.Fatal(err)
	}
	var src string
	if err := json.Unmarshal(fields["src"], &src); err != nil || src != "/mount/movie.webm" {
		t.Fatalf("prefixed src = %q, err = %v", src, err)
	}
}

func TestEnginePropsBasePathKeepsUnknownFieldsAndInputImmutable(t *testing.T) {
	props := json.RawMessage(`{"src":"/movie.webm","unknown":{"count":9007199254740993,"label":"a/b"}}`)
	before := append(json.RawMessage(nil), props...)
	got := enginePropsWithBasePath("/mount", EngineEntry{Kind: "video", Props: props})
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(got, &fields); err != nil {
		t.Fatal(err)
	}
	var src string
	if err := json.Unmarshal(fields["src"], &src); err != nil || src != "/mount/movie.webm" {
		t.Fatalf("prefixed src = %q, err = %v", src, err)
	}
	if !bytes.Contains(got, []byte(`"count":9007199254740993`)) || !bytes.Contains(got, []byte(`"label":"a/b"`)) {
		t.Fatalf("unknown fields were not preserved: %s", got)
	}
	if !bytes.Equal(props, before) {
		t.Fatalf("input props mutated: got %s, want %s", props, before)
	}
}

var benchmarkBasePathSlimResult *Manifest

func BenchmarkBasePathSlim(b *testing.B) {
	m := NewManifest()
	m.Islands = make([]IslandEntry, 0)
	m.ComputeIslands = make([]ComputeIslandEntry, 0)
	m.Engines = make([]EngineEntry, 0)
	m.Hubs = make([]HubEntry, 0)
	m.Features = make([]string, 0)
	m.Controllers = make([]ControllerEntry, 0)
	m.LazyChunks = make(map[string]string)
	m.TextureVariants = make(map[string][]ManifestVariantRef)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchmarkBasePathSlimResult = m.WithBasePath("/bench")
	}
}
