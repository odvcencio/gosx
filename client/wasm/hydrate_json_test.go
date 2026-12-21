package main

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"m31labs.dev/gosx/client/bridge"
	rootengine "m31labs.dev/gosx/engine"
)

func TestMarshalHydrateEnvelopeJSONMatchesEncodingJSON(t *testing.T) {
	deeplyNested := deeplyNestedHydrateJSON(80)
	invalidUTF8 := string([]byte{'b', 'a', 'd', 0xff})
	fixtures := []struct {
		name     string
		envelope *bridge.HydrateEnvelope
	}{
		{
			name:     "nil envelope",
			envelope: nil,
		},
		{
			name:     "zero value with nil commands",
			envelope: &bridge.HydrateEnvelope{},
		},
		{
			name: "empty commands and omitted command data",
			envelope: &bridge.HydrateEnvelope{
				Version:     1,
				SurfaceKind: "scene3d",
				Commands:    []rootengine.Command{},
			},
		},
		{
			name: "full envelope",
			envelope: &bridge.HydrateEnvelope{
				Version:     255,
				SurfaceKind: "scene3d",
				OutputKind:  "scene3d.commands",
				TargetID:    "world-42",
				Mode:        "initial",
				Commands: []rootengine.Command{
					{Kind: rootengine.CommandCreateObject, ObjectID: 17, Data: json.RawMessage(`{"name":"ship","enabled":true,"opacity":0.625,"children":[1,2,null]}`)},
					{Kind: rootengine.CommandSetTransform, ObjectID: -9, Data: json.RawMessage(`{"position":{"x":1,"y":-2.5,"z":0},"rotation":[0,0,0,1]}`)},
					{Kind: rootengine.CommandRemoveObject, ObjectID: 0},
				},
			},
		},
		{
			name: "HTML escaping and escaped raw JSON",
			envelope: &bridge.HydrateEnvelope{
				SurfaceKind: `<svg>&"`,
				OutputKind:  `</script>`,
				TargetID:    `x&y`,
				Mode:        `"quoted"`,
				Commands: []rootengine.Command{{
					Kind: rootengine.CommandSetMaterial,
					Data: json.RawMessage(` { "markup" : "<tag>& >", "alreadyEscaped" : "\\u003c", "slash" : "\\/" } `),
				}},
			},
		},
		{
			name: "unicode and special characters",
			envelope: &bridge.HydrateEnvelope{
				SurfaceKind: "雪と café",
				OutputKind:  "line\u2028paragraph\u2029separator",
				TargetID:    "controls\b\f\n\r\t\x01",
				Mode:        invalidUTF8,
				Commands: []rootengine.Command{{
					Kind: rootengine.CommandSetCamera,
					Data: json.RawMessage("{\"text\":\"snow 雪 \u2028 \u2029\",\"markup\":\"<>&\"}"),
				}},
			},
		},
		{
			name: "nil and empty nested map and slice values",
			envelope: &bridge.HydrateEnvelope{
				Commands: []rootengine.Command{
					{Data: json.RawMessage(`{"nilMap":null,"emptyMap":{},"nilSlice":null,"emptySlice":[]}`)},
					{Data: json.RawMessage(`null`)},
				},
			},
		},
		{
			name: "deeply nested raw command data",
			envelope: &bridge.HydrateEnvelope{
				Version:     1,
				SurfaceKind: "scene3d",
				Commands: []rootengine.Command{{
					Kind:     rootengine.CommandSetParticles,
					ObjectID: 1,
					Data:     json.RawMessage(deeplyNested),
				}},
			},
		},
	}

	for _, fixture := range fixtures {
		t.Run(fixture.name, func(t *testing.T) {
			want, err := json.Marshal(fixture.envelope)
			if err != nil {
				t.Fatalf("encoding/json.Marshal: %v", err)
			}
			got, err := marshalHydrateEnvelopeJSON(fixture.envelope)
			if err != nil {
				t.Fatalf("marshalHydrateEnvelopeJSON: %v", err)
			}
			if !bytes.Equal(got, want) {
				t.Fatalf("JSON mismatch\n got: %s\nwant: %s", got, want)
			}
		})
	}
}

func TestMarshalHydrateEnvelopeJSONRejectsInvalidRawCommandData(t *testing.T) {
	fixture := &bridge.HydrateEnvelope{
		Commands: []rootengine.Command{{Data: json.RawMessage(`{"notValid":,}`)}},
	}
	if _, err := json.Marshal(fixture); err == nil {
		t.Fatal("encoding/json.Marshal accepted invalid raw command data")
	}
	if _, err := marshalHydrateEnvelopeJSON(fixture); err == nil {
		t.Fatal("marshalHydrateEnvelopeJSON accepted invalid raw command data")
	}
}

func deeplyNestedHydrateJSON(depth int) string {
	var data strings.Builder
	for i := 0; i < depth; i++ {
		data.WriteString(`{"layer":`)
	}
	data.WriteString(`{"values":[true,false,null,-12.5e+3,"<nested>&"]}`)
	for i := 0; i < depth; i++ {
		data.WriteByte('}')
	}
	return data.String()
}

var _ = json.RawMessage(nil)
