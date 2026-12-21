package wasmgen

import (
	"bytes"
	"testing"
)

func TestSignatureLookupsReuseScratchWithoutAllocations(t *testing.T) {
	signature := Signature{Params: []ValueType{I32, I64, I32}, Result: I64}
	var keyStorage [16]byte
	key := signatureKeyBytes(keyStorage[:0], signature)
	indices := map[string]uint32{string(key): 7}

	var lookupStorage [16]byte
	scratch := lookupStorage[:0]
	var got uint32
	allocs := testing.AllocsPerRun(1000, func() {
		got, scratch = signatureIndex(indices, signature, scratch)
	})
	if got != 7 {
		t.Fatalf("signature index = %d, want 7", got)
	}
	if allocs != 0 {
		t.Fatalf("repeated signature map lookups allocated %v times", allocs)
	}
}

func TestRepeatedSignaturesKeepCanonicalTypeAndFunctionIndices(t *testing.T) {
	shared := Signature{Params: []ValueType{I32}, Result: I32}
	other := Signature{Result: I64}
	m := Module{
		Imports: []Import{
			{Module: "m", Name: "a", Signature: shared},
			{Module: "m", Name: "b", Signature: shared},
		},
		Functions: []Function{
			{Signature: shared, Body: []byte{0x20, 0x00, 0x0b}},
			{Signature: other, Body: []byte{0x42, 0x00, 0x0b}},
		},
	}

	types, indices := m.signatureTable()
	if len(types) != 2 {
		t.Fatalf("unique type count = %d, want 2", len(types))
	}
	var scratch [16]byte
	sharedIndex, _ := signatureIndex(indices, shared, scratch[:0])
	otherIndex, _ := signatureIndex(indices, other, scratch[:0])
	if sharedIndex != 1 || otherIndex != 0 {
		t.Fatalf("signature indices = shared:%d other:%d, want shared:1 other:0", sharedIndex, otherIndex)
	}

	binary, err := Encode(m)
	if err != nil {
		t.Fatal(err)
	}
	if err := Validate(binary); err != nil {
		t.Fatal(err)
	}
	_, sections := testSections(t, binary)
	for section, want := range map[byte][]byte{
		1: {2, 0x60, 0, 1, 0x7e, 0x60, 1, 0x7f, 1, 0x7f},
		2: {2, 1, 'm', 1, 'a', 0, 1, 1, 'm', 1, 'b', 0, 1},
		3: {2, 1, 0},
	} {
		if !bytes.Equal(sections[section], want) {
			t.Errorf("section %d = %x, want %x", section, sections[section], want)
		}
	}
}
