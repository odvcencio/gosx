package scene

import (
	"encoding/json"
	"flag"
	"os"
	"reflect"
	"strings"
	"testing"
)

var updateEnvironmentFields = flag.Bool("update-environment-fields", false, "rewrite the browser's EnvironmentIR field list")

// The browser rebuilds the environment field by field, so a field it does not
// know about is silently lost. This list is derived from EnvironmentIR;
// client/js/scene3d-environment-fields.test.mts feeds every entry through the
// browser normalizer.
const environmentFieldsPath = "../client/js/testdata/environment-ir-fields.json"

func TestEnvironmentIRBrowserFieldList(t *testing.T) {
	fields := map[string]string{}
	typ := reflect.TypeOf(EnvironmentIR{})
	for i := 0; i < typ.NumField(); i++ {
		field := typ.Field(i)
		name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
		if name == "" || name == "-" {
			t.Fatalf("EnvironmentIR.%s needs a JSON name", field.Name)
		}
		switch field.Type.Kind() {
		case reflect.String:
			fields[name] = "string"
		case reflect.Float64, reflect.Int:
			fields[name] = "number"
		case reflect.Bool:
			fields[name] = "bool"
		case reflect.Slice:
			fields[name] = "array"
		default:
			fields[name] = "object"
		}
	}
	want, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	want = append(want, '\n')
	if *updateEnvironmentFields {
		if err := os.WriteFile(environmentFieldsPath, want, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	got, err := os.ReadFile(environmentFieldsPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(want) {
		t.Fatalf("%s is stale; run go test ./scene -run TestEnvironmentIRBrowserFieldList -update-environment-fields, then run the Node test that reads it", environmentFieldsPath)
	}
}
