package redis

// The Redis wire form of an envelope, with no server.

import (
	"strings"
	"testing"

	"m31labs.dev/gosx/hub"
)

func benchEnvelope() hub.Envelope {
	return hub.Envelope{
		Node: "0123456789abcdef", Seq: 42, Kind: hub.EnvelopeBroadcast, Key: "tick",
		Data:    []byte(`{"event":"tick","data":"` + strings.Repeat("x", 256) + `"}`),
		Latched: true, Version: hub.Version{Stamp: 1, Node: "0123456789abcdef"},
	}
}

func BenchmarkEnvelopeEncode(b *testing.B) {
	env := benchEnvelope()
	b.ReportAllocs()
	for b.Loop() {
		if _, err := encodeEnvelope(env); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkEnvelopeDecode(b *testing.B) {
	payload, err := encodeEnvelope(benchEnvelope())
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	for b.Loop() {
		if _, err := decodeEnvelope(payload); err != nil {
			b.Fatal(err)
		}
	}
}
