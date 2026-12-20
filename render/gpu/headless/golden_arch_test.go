package headless

import (
	"bytes"
	"encoding/hex"
	"runtime"
	"testing"

	"m31labs.dev/gosx/det/parity"
)

// TestGoldenArch pins a repeatable frame receipt to the executing target. The
// two receipts are gathered on the same GOOS/GOARCH; this is a same-target
// repeatability check, not evidence of cross-architecture agreement.
func TestGoldenArch(t *testing.T) {
	first, err := renderDeterminismFrame()
	if err != nil {
		t.Fatal(err)
	}
	second, err := renderDeterminismFrame()
	if err != nil {
		t.Fatal(err)
	}

	makeReceipt := func(imgHash string) parity.CrossArchTrace {
		t.Helper()
		decoded, err := hex.DecodeString(imgHash)
		if err != nil {
			t.Fatalf("decode framebuffer hash: %v", err)
		}
		var frameHash parity.Hash
		copy(frameHash[:], decoded)
		receipt := parity.NewCrossArchTrace()
		receipt.HeadlessGPU = append(receipt.HeadlessGPU, parity.HashRecord{Name: "determinism-scene-rgba", Hash: frameHash})
		return receipt
	}

	firstReceipt := makeReceipt(determinismHash(first))
	secondReceipt := makeReceipt(determinismHash(second))
	if firstReceipt.GOOS != runtime.GOOS || firstReceipt.GOARCH != runtime.GOARCH {
		t.Fatalf("receipt provenance = %s/%s, want current target %s/%s", firstReceipt.GOOS, firstReceipt.GOARCH, runtime.GOOS, runtime.GOARCH)
	}
	firstJSON, err := firstReceipt.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	secondJSON, err := secondReceipt.CanonicalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(firstJSON, secondJSON) {
		t.Fatalf("same-target receipts differ:\n%s\n%s", firstJSON, secondJSON)
	}
	if firstReceipt.Digest() != secondReceipt.Digest() {
		t.Fatal("same-target receipt digests differ")
	}
	t.Logf("repeatable receipt for GOOS=%s GOARCH=%s digest=%s; same-target only, no cross-architecture proof", runtime.GOOS, runtime.GOARCH, firstReceipt.Digest())
}
