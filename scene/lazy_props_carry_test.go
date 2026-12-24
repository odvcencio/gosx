package scene

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// Every Props field that configures a Lazy feature must reach the lowered
// environment. The fields are found by reflection, so a new one cannot be
// forgotten.
func TestPropsLazyFieldsReachEnvironment(t *testing.T) {
	features := reflect.TypeOf(LazyFeatures{})
	propsType := reflect.TypeOf(Props{})
	checked := 0
	for i := 0; i < features.NumField(); i++ {
		feature := features.Field(i)
		field, ok := propsType.FieldByName(feature.Name)
		if !ok || field.Type != feature.Type {
			continue
		}
		checked++
		t.Run(field.Name, func(t *testing.T) {
			var props Props
			value := reflect.ValueOf(&props).Elem().FieldByIndex(field.Index)
			switch field.Type.Kind() {
			case reflect.Pointer:
				config := reflect.New(field.Type.Elem())
				enabled := config.Elem().FieldByName("Enabled")
				if !enabled.IsValid() {
					t.Fatalf("%s has no Enabled field; extend this test", field.Name)
				}
				enabled.SetBool(true)
				value.Set(config)
			case reflect.Slice:
				value.Set(reflect.MakeSlice(field.Type, 1, 1))
			default:
				t.Fatalf("%s has kind %s; extend this test", field.Name, field.Type.Kind())
			}
			environment := reflect.ValueOf(props.SceneIR().Environment).FieldByName(field.Name)
			if !environment.IsValid() {
				t.Fatalf("EnvironmentIR has no field %s", field.Name)
			}
			if environment.IsZero() {
				t.Errorf("Props.%s was not carried to the environment", field.Name)
			}
		})
	}
	if checked < 15 {
		t.Fatalf("checked only %d Lazy Props fields", checked)
	}
}

// Every Lazy setting on Environment must reach the wire, even when it is the
// only setting.
func TestEnvironmentLazyFieldsReachWire(t *testing.T) {
	features := reflect.TypeOf(LazyFeatures{})
	environmentType := reflect.TypeOf(Environment{})
	for i := 0; i < features.NumField(); i++ {
		feature := features.Field(i)
		field, ok := environmentType.FieldByName(feature.Name)
		if !ok || field.Type != feature.Type || field.Type.Kind() != reflect.Pointer {
			continue
		}
		t.Run(field.Name, func(t *testing.T) {
			var environment Environment
			config := reflect.New(field.Type.Elem())
			config.Elem().FieldByName("Enabled").SetBool(true)
			reflect.ValueOf(&environment).Elem().FieldByIndex(field.Index).Set(config)
			raw, err := json.Marshal(Props{Environment: environment})
			if err != nil {
				t.Fatal(err)
			}
			legacy, err := json.Marshal(Props{Environment: environment}.LegacyProps())
			if err != nil {
				t.Fatal(err)
			}
			key := strings.Split(field.Tag.Get("json"), ",")[0]
			for name, payload := range map[string][]byte{"wire": raw, "legacy": legacy} {
				if !strings.Contains(string(payload), `"`+key+`":{`) {
					t.Errorf("Environment.%s missing from %s props: %s", field.Name, name, payload)
				}
			}
		})
	}
}
