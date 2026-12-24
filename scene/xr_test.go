package scene

import (
	"encoding/json"
	"testing"
)

func TestPropsXRReachesTheBrowser(t *testing.T) {
	foveation := 2.0
	for name, tc := range map[string]struct {
		xr   *XR
		want string
	}{
		"off":      {nil, ""},
		"defaults": {&XR{}, `{"mode":"immersive-vr","referenceSpace":"local-floor"}`},
		"authored": {&XR{
			Mode: XRImmersiveAR, ReferenceSpace: XRLocal, RequiredFeatures: []string{" hand-tracking ", ""},
			OptionalFeatures: []string{"layers"}, EnterLabel: "View in AR", ExitLabel: "Leave", Foveation: &foveation, FramebufferScale: 1.2,
		}, `{"enterLabel":"View in AR","exitLabel":"Leave","foveation":1,"framebufferScale":1.2,"mode":"immersive-ar","optionalFeatures":["layers"],"referenceSpace":"local","requiredFeatures":["hand-tracking"]}`},
	} {
		var props map[string]json.RawMessage
		if err := json.Unmarshal(Props{Width: 320, XR: tc.xr}.RawPropsJSON(), &props); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if got := string(props["xr"]); got != tc.want {
			t.Errorf("%s: props.xr = %s, want %s", name, got, tc.want)
		}
	}
}
