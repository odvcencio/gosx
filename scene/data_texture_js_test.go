//go:build js && wasm

package scene

import (
	"syscall/js"
	"testing"
)

// dataTextureFixture installs a revision-checking applyDataTexture handle
// mirroring client/runtime/scene3d/data-texture.ts: revisions are remembered
// per key across deletes and writers, and a rejected frame is not recorded.
func dataTextureFixture(t *testing.T) js.Value {
	t.Helper()
	f := surfaceFixture(t)
	js.Global().Get("Function").New("f", `
f.revisions = new Map(); f.live = new Set(); f.ops = []; f.rejectNextDelete = false;
f.handle.applyDataTexture = bytes => {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const rev = dv.getUint32(8, true) + dv.getUint32(12, true) * 4294967296;
  const op = bytes[5], keyLen = dv.getUint16(40, true);
  const key = new TextDecoder().decode(bytes.subarray(44, 44 + keyLen));
  if (rev <= (f.revisions.get(key) || 0)) return { applied: false, reason: "stale-revision" };
  if (op === 2 && f.rejectNextDelete) { f.rejectNextDelete = false; return { applied: false, reason: "device lost" }; }
  f.revisions.set(key, rev); f.ops.push([op, key, rev]);
  if (op === 2) f.live.delete(key); else f.live.add(key);
  return { applied: true };
};
globalThis.__gosx_scene3d_data_texture_api = {};
`).Invoke(f)
	t.Cleanup(func() { js.Global().Set("__gosx_scene3d_data_texture_api", js.Undefined()) })
	return f
}

func TestTextureWriterDeleteRetryAfterRejection(t *testing.T) {
	f := dataTextureFixture(t)
	w := NewTextureWriter("stage")
	t.Cleanup(w.Dispose)
	if !w.Prepare() {
		t.Fatal("writer is not ready")
	}
	if applied, err := w.Create("heat", 1, 1, TextureR16Float); err != nil || !applied {
		t.Fatalf("Create = %v, %v", applied, err)
	}
	f.Set("rejectNextDelete", js.ValueOf(true))
	if applied, err := w.Delete("heat"); applied || err == nil {
		t.Fatalf("rejected Delete = %v, %v; want false, error", applied, err)
	}
	if applied, err := w.Delete("heat"); err != nil || !applied {
		t.Fatalf("retry Delete = %v, %v; want the renderer to be reached and accept", applied, err)
	}
	if f.Get("live").Call("has", "heat").Bool() {
		t.Fatal("texture still live after successful retry delete")
	}
}

func TestTextureWriterRecreateAfterDisposeKeepsRevisionsRising(t *testing.T) {
	f := dataTextureFixture(t)
	first := NewTextureWriter("stage")
	if !first.Prepare() {
		t.Fatal("first writer is not ready")
	}
	if applied, err := first.Create("heat", 1, 1, TextureR16Float); err != nil || !applied {
		t.Fatalf("first Create = %v, %v", applied, err)
	}
	if applied, err := first.Delete("heat"); err != nil || !applied {
		t.Fatalf("Delete = %v, %v", applied, err)
	}
	first.Dispose()
	second := NewTextureWriter("stage")
	t.Cleanup(second.Dispose)
	if !second.Prepare() {
		t.Fatal("second writer is not ready")
	}
	if applied, err := second.Create("heat", 1, 1, TextureR16Float); err != nil || !applied {
		t.Fatalf("recreated Create = %v, %v; want applied (no stale revision)", applied, err)
	}
	if !f.Get("live").Call("has", "heat").Bool() {
		t.Fatal("recreated texture is not live in the renderer")
	}
}
