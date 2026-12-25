package web

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	runtimehost "m31labs.dev/gosx/client/runtime/host"
	"m31labs.dev/gosx/examples/game-stress/stage"
)

// glbJSON returns the JSON chunk of a binary glTF.
func glbJSON(t *testing.T, glb []byte) map[string]any {
	t.Helper()
	if len(glb) < 20 || string(glb[:4]) != "glTF" || binary.LittleEndian.Uint32(glb[8:]) != uint32(len(glb)) {
		t.Fatalf("not a binary glTF of the right length")
	}
	n := binary.LittleEndian.Uint32(glb[12:])
	var doc map[string]any
	if err := json.Unmarshal(bytes.TrimRight(glb[20:20+n], " "), &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func TestFiguresAreSinglePrimitiveSkinsWithClips(t *testing.T) {
	for name, tc := range map[string]struct {
		glb    []byte
		joints int
		clips  []string
	}{
		"runner": {RunnerGLB(), 13, []string{"Run", "Idle"}},
		"fan":    {FanGLB(), 5, []string{"Cheer", "Sway"}},
	} {
		doc := glbJSON(t, tc.glb)
		meshes := doc["meshes"].([]any)
		prims := meshes[0].(map[string]any)["primitives"].([]any)
		if len(meshes) != 1 || len(prims) != 1 {
			t.Fatalf("%s: %d meshes, %d primitives; the crowd path needs one primitive", name, len(meshes), len(prims))
		}
		skin := doc["skins"].([]any)[0].(map[string]any)
		if got := len(skin["joints"].([]any)); got != tc.joints {
			t.Fatalf("%s: %d joints, want %d", name, got, tc.joints)
		}
		var clips []string
		for _, a := range doc["animations"].([]any) {
			clips = append(clips, a.(map[string]any)["name"].(string))
		}
		if strings.Join(clips, ",") != strings.Join(tc.clips, ",") {
			t.Fatalf("%s: clips %v, want %v", name, clips, tc.clips)
		}
	}
}

func TestPageDeclaresSceneAndEngine(t *testing.T) {
	run := ParseRun(url.Values{"crowd": {"100"}, "thread": {"worker"}, "backend": {"webgl"}})
	if run.Players != 22 || run.Crowd != 100 || run.Thread != "worker" || run.Backend != "webgl" || run.Audio != "off" {
		t.Fatalf("ParseRun = %+v", run)
	}
	page := Page(run, false)
	for _, want := range []string{`id="arena"`, `"GameStress"`, `/engines/stress.wasm`, `src="/gosx/bootstrap-`, `"thread":"worker"`, `window.__stressRun=`} {
		if !strings.Contains(page, want) {
			t.Errorf("page lacks %s", want)
		}
	}
	if ParseRun(url.Values{}).Crowd != 40000 {
		t.Fatal("the default crowd is not 40000")
	}
}

func TestDefaultCrowdManifestStaysCompact(t *testing.T) {
	run := ParseRun(url.Values{})
	if run.Crowd != 40000 {
		t.Fatalf("default crowd = %d, want 40000", run.Crowd)
	}
	page := Page(run, false)
	const startTag = `<script id="gosx-manifest" type="application/json">`
	start := strings.Index(page, startTag)
	if start < 0 {
		t.Fatal("page missing gosx-manifest script")
	}
	rest := page[start+len(startTag):]
	end := strings.Index(rest, `</script>`)
	if end < 0 {
		t.Fatal("unterminated gosx-manifest script")
	}
	manifest := rest[:end]
	const maxManifestBytes = 100 * 1024
	if len(manifest) >= maxManifestBytes {
		t.Fatalf("40,000-figure manifest is %d bytes, want < %d bytes", len(manifest), maxManifestBytes)
	}
	var doc struct {
		Engines []struct {
			Props struct {
				Scene struct {
					InstancedGLBMeshes []struct {
						ID string `json:"id"`
					} `json:"instancedGLBMeshes"`
					Environment struct {
						Crowds []struct {
							Seats int `json:"seats"`
						} `json:"crowds"`
					} `json:"environment"`
				} `json:"scene"`
			} `json:"props"`
		} `json:"engines"`
	}
	if err := json.Unmarshal([]byte(manifest), &doc); err != nil {
		t.Fatalf("decode manifest: %v", err)
	}
	seats := 0
	for _, eng := range doc.Engines {
		for _, m := range eng.Props.Scene.InstancedGLBMeshes {
			if strings.HasPrefix(m.ID, stage.CrowdPrefix) {
				t.Fatalf("manifest still carries per-figure instanced crowd batch %q", m.ID)
			}
		}
		for _, c := range eng.Props.Scene.Environment.Crowds {
			seats += c.Seats
		}
	}
	if seats != run.Crowd {
		t.Fatalf("manifest crowd seats = %d, want %d", seats, run.Crowd)
	}
}

func TestHandlerServesTheHostCompatibilityScriptAdvertisedByThePage(t *testing.T) {
	root := t.TempDir()
	wasmExec := filepath.Join(root, "wasm_exec.js")
	if err := os.WriteFile(wasmExec, nil, 0600); err != nil {
		t.Fatal(err)
	}
	handler, err := Handler(Options{RuntimeDir: root, WASMExec: wasmExec})
	if err != nil {
		t.Fatal(err)
	}
	get := func(path string) *httptest.ResponseRecorder {
		t.Helper()
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, httptest.NewRequest(http.MethodGet, path, nil))
		if result.Code != http.StatusOK {
			t.Fatalf("GET %s: %d", path, result.Code)
		}
		return result
	}
	asset := runtimehost.HostCompatibilityAsset
	head := get("/").Body.String()
	if compat, bootstrap := strings.Index(head, asset.Path), strings.Index(head, `src="/gosx/bootstrap-`); compat < 0 || bootstrap < compat {
		t.Fatal("expected the embedded compatibility script before bootstrap")
	}
	if got := get(asset.Path); !bytes.Equal(got.Body.Bytes(), asset.Source) {
		t.Fatal("host compatibility script differs from embedded bytes")
	}
}

// The harness reads the checkpoint hash tick at a fixed index of the engine's
// frame record; it must stay the layout's RecHashTick, and the ring must hold
// whole records.
func TestHarnessRecordLayoutMatchesStage(t *testing.T) {
	want := fmt.Sprintf("var HASH_TICK = %d;", stage.RecHashTick)
	if !strings.Contains(harnessJS, want) {
		t.Errorf("harness JS lacks %q: stage.RecHashTick moved", want)
	}
	if want := fmt.Sprintf("var REC = %d,", stage.GoRecordFloats); !strings.Contains(harnessJS, want) {
		t.Errorf("harness JS lacks %q: stage.GoRecordFloats changed", want)
	}
}

func TestPageCacheIsBoundedAndKeyedByRun(t *testing.T) {
	a := ParseRun(url.Values{"crowd": {"100"}, "ignored": {"x"}})
	b := ParseRun(url.Values{"crowd": {"100"}, "ignored": {"y"}})
	if a != b {
		t.Fatalf("equivalent queries parsed differently: %+v != %+v", a, b)
	}
	c := newPageCache(100)
	body := bytes.Repeat([]byte("a"), 60)
	c.put(a, body)
	if got, ok := c.get(b); !ok || !bytes.Equal(got, body) {
		t.Fatal("equivalent run did not hit the cache")
	}
	for i := 0; i < 10; i++ {
		run := a
		run.Crowd = 100 + i
		c.put(run, bytes.Repeat([]byte("b"), 60))
		if c.bytes > 100 {
			t.Fatalf("cache retained %d bytes over the 100 byte limit", c.bytes)
		}
	}
}

func TestHandlerServesEquivalentAndDistinctRuns(t *testing.T) {
	root := t.TempDir()
	wasmExec := filepath.Join(root, "wasm_exec.js")
	if err := os.WriteFile(wasmExec, nil, 0600); err != nil {
		t.Fatal(err)
	}
	handler, err := Handler(Options{RuntimeDir: root, WASMExec: wasmExec})
	if err != nil {
		t.Fatal(err)
	}
	get := func(path string) string {
		t.Helper()
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: %d", path, rec.Code)
		}
		return rec.Body.String()
	}
	first := get("/?crowd=100&bogus=1")
	if again := get("/?crowd=100&bogus=2"); again != first {
		t.Fatal("equivalent queries rendered different pages")
	}
	for i := 0; i < 5; i++ {
		get(fmt.Sprintf("/?crowd=%d", 100+i))
	}
}

func TestHarnessBoundsRetainedGoRecords(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available")
	}
	script := `
globalThis.window = globalThis;
globalThis.Worker = function() {};
globalThis.document = { addEventListener: function() {}, getElementById: function() { return null; } };
globalThis.addEventListener = function() {};
globalThis.requestAnimationFrame = function() { return 0; };
performance.getEntriesByType = function() { return []; };
performance.clearMeasures = function() {};
` + harnessJS + `
var views = __stressGoSlots.map(function(u) { return new Float64Array(u.buffer, u.byteOffset, u.length / 8); });
for (var i = 0; i < 25000; i++) {
  var v = views[i % views.length];
  for (var k = 0; k < v.length; k++) v[k] = 0;
  v[0] = i + 1;
  if (i === 4) v[17] = 300; // checkpoint hash row
  if (i % 997 === 0) __stress.running();
}
__stress.running();
var go = __stress.go;
if (go.length > 20001) { console.error("retained", go.length); process.exit(1); }
for (var j = 1; j < go.length; j++) if (go[j][0] < go[j-1][0]) { console.error("unsorted at", j); process.exit(1); }
if (!__stress.hasHash(300)) { console.error("checkpoint row lost"); process.exit(1); }
var before = go.length;
__stress.running();
if (__stress.go.length !== before) { console.error("empty drain changed records", before, __stress.go.length); process.exit(1); }
console.log("retained", go.length);
process.exit(0);
`
	path := filepath.Join(t.TempDir(), "harness-check.js")
	if err := os.WriteFile(path, []byte(script), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(node, path)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node harness check: %v\n%s", err, out)
	}
	if !strings.Contains(string(out), "retained") {
		t.Fatalf("node harness check output: %s", out)
	}
}

func TestHarnessWaitsForDrawAndRelease(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not available")
	}
	script := `
const assert = require("node:assert/strict");
const listeners = {}, timers = [], handle = {applyPoseFrame() {}};
const mount = {__gosxScene3DHandle: handle};
let callback;
globalThis.window = globalThis;
globalThis.Worker = function() {};
globalThis.document = {addEventListener() {}, getElementById() { return mount; }};
globalThis.addEventListener = (type, fn) => { listeners[type] = fn; };
globalThis.requestAnimationFrame = fn => { callback = fn; };
globalThis.setInterval = fn => { timers.push(fn); };
` + harnessJS + `
for (const tick of timers) tick();
function pose(y) { handle.applyPoseFrame([{id: "figures", instances: [{y}]}]); }
function draw(ts, fn = () => {}) { requestAnimationFrame(fn); callback(ts); }
const key = {code: "KeyM"};
listeners.keydown(key);
pose(0);
draw(1);
assert.equal(__stress.latency.length, 0);
pose(1.5);
pose(1.5);
assert.equal(__stress.latency.length, 0);
draw(2);
assert.equal(__stress.latency.length, 1);
assert.equal(__stress.latency[0].sync, false);
listeners.keyup(key);
pose(1.5);
assert.equal(__stress.markerRaised, true);
pose(0);
assert.equal(__stress.markerRaised, false);
listeners.keydown(key);
draw(3, () => pose(1.5));
assert.equal(__stress.latency.length, 2);
assert.equal(__stress.latency[1].sync, true);
`
	if out, err := exec.Command(node, "-e", script).CombinedOutput(); err != nil {
		t.Fatalf("latency probe: %v\n%s", err, out)
	}
}
