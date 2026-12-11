package query

import (
	"net/url"
	"reflect"
	"testing"
)

type filters struct {
	Q        string   `query:"q"`
	Page     int      `query:"page,default=1"`
	Limit    int64    `query:"limit,default=20"`
	Open     bool     `query:"open"`
	Ratio    float64  `query:"ratio,default=0.5"`
	Tags     []string `query:"tags"`
	Ignored  string   `query:"-"`
	Untagged string
}

func TestDecodeAppliesDefaultsWhenMissing(t *testing.T) {
	var f filters
	if err := Decode(url.Values{}, &f); err != nil {
		t.Fatalf("Decode empty: %v", err)
	}
	if f.Page != 1 || f.Limit != 20 || f.Ratio != 0.5 {
		t.Fatalf("defaults not applied: %+v", f)
	}
	if f.Q != "" || f.Open || f.Tags != nil {
		t.Fatalf("zero values not preserved: %+v", f)
	}
}

func TestDecodeParsesValues(t *testing.T) {
	v := url.Values{
		"q":     {"hello"},
		"page":  {"3"},
		"limit": {"100"},
		"open":  {"true"},
		"ratio": {"0.75"},
		"tags":  {"a,b", "c"}, // mix of comma + repeated
	}
	var f filters
	if err := Decode(v, &f); err != nil {
		t.Fatalf("Decode: %v", err)
	}
	want := filters{Q: "hello", Page: 3, Limit: 100, Open: true, Ratio: 0.75, Tags: []string{"a", "b", "c"}}
	if !reflect.DeepEqual(f, want) {
		t.Fatalf("got %+v, want %+v", f, want)
	}
}

func TestDecodeBarePresenceIsTrue(t *testing.T) {
	var f filters
	if err := Decode(url.Values{"open": {""}}, &f); err != nil {
		t.Fatalf("Decode: %v", err)
	}
	if !f.Open {
		t.Fatalf("bare ?open should decode to true, got %+v", f)
	}
}

func TestDecodeInvalidValueErrorsWithFieldName(t *testing.T) {
	var f filters
	err := Decode(url.Values{"page": {"abc"}}, &f)
	if err == nil {
		t.Fatal("expected error for non-numeric page")
	}
	if got := err.Error(); !contains(got, "page") {
		t.Fatalf("error should name the field 'page', got: %s", got)
	}
}

func TestDecodeRequiresPointerToStruct(t *testing.T) {
	var f filters
	if err := Decode(url.Values{}, f); err == nil {
		t.Fatal("expected error for non-pointer dst")
	}
	x := 0
	if err := Decode(url.Values{}, &x); err == nil {
		t.Fatal("expected error for pointer-to-non-struct")
	}
}

func TestEncodeOmitsDefaultsAndIgnored(t *testing.T) {
	f := filters{Q: "hi", Page: 1, Limit: 20, Ratio: 0.5, Ignored: "secret", Untagged: "nope"}
	v, err := Encode(f)
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	if v.Get("q") != "hi" {
		t.Fatalf("q should be present: %v", v)
	}
	for _, k := range []string{"page", "limit", "ratio", "-", "Ignored", "Untagged"} {
		if v.Has(k) {
			t.Fatalf("key %q should be omitted (default/ignored/untagged): %v", k, v)
		}
	}
}

func TestEncodeDecodeRoundTrips(t *testing.T) {
	orig := filters{Q: "search", Page: 7, Limit: 50, Open: true, Ratio: 0.25, Tags: []string{"x", "y"}}
	v, err := Encode(orig)
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	var back filters
	if err := Decode(v, &back); err != nil {
		t.Fatalf("Decode: %v", err)
	}
	if !reflect.DeepEqual(orig, back) {
		t.Fatalf("round-trip mismatch:\n  orig %+v\n  back %+v", orig, back)
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func TestDecodeRejectsOutOfRangeNumbers(t *testing.T) {
	type bounds struct {
		Count  uint8   `query:"count"`
		Signed int8    `query:"signed"`
		Ratio  float32 `query:"ratio"`
	}
	cases := []struct {
		name   string
		values url.Values
		err    bool
	}{
		{"uint8 overflow", url.Values{"count": {"256"}}, true},
		{"uint8 max", url.Values{"count": {"255"}}, false},
		{"int8 overflow", url.Values{"signed": {"128"}}, true},
		{"int8 min", url.Values{"signed": {"-128"}}, false},
		{"float32 overflow", url.Values{"ratio": {"1e39"}}, true},
		{"float32 finite", url.Values{"ratio": {"1.5"}}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var got bounds
			err := Decode(tc.values, &got)
			if tc.err && err == nil {
				t.Fatalf("Decode(%v) = %#v, want error", tc.values, got)
			}
			if !tc.err && err != nil {
				t.Fatalf("Decode(%v) error: %v", tc.values, err)
			}
		})
	}
	var got bounds
	if err := Decode(url.Values{"count": {"255"}, "signed": {"-128"}, "ratio": {"1.5"}}, &got); err != nil {
		t.Fatal(err)
	}
	if got.Count != 255 || got.Signed != -128 || got.Ratio != 1.5 {
		t.Fatalf("decoded bounds = %#v", got)
	}
}

func TestStringSliceNamedTypesRoundTrip(t *testing.T) {
	type Tags []string
	type Tag string
	type filters struct {
		Tags Tags  `query:"tags"`
		List []Tag `query:"list"`
	}
	in := filters{Tags: Tags{"red", "blue"}, List: []Tag{"one", "two"}}
	encoded, err := Encode(in)
	if err != nil {
		t.Fatal(err)
	}
	var out filters
	if err := Decode(encoded, &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Tags) != 2 || out.Tags[0] != "red" || out.Tags[1] != "blue" {
		t.Fatalf("decoded Tags = %#v", out.Tags)
	}
	if len(out.List) != 2 || out.List[0] != Tag("one") || out.List[1] != Tag("two") {
		t.Fatalf("decoded List = %#v", out.List)
	}
	// Decode directly from repeated params as well.
	var direct filters
	if err := Decode(url.Values{"tags": {"a", "b"}, "list": {"tag=a"}}, &direct); err != nil {
		t.Fatal(err)
	}
	if len(direct.List) != 1 || direct.List[0] != Tag("tag=a") {
		t.Fatalf("direct List = %#v", direct.List)
	}
}
