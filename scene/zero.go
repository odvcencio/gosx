package scene

// Zero asks for 0 in a number field that treats 0 as "not set".
//
//	scene.Vignette{Intensity: scene.Zero} // no darkening, not the default of 1
//
// Go cannot tell a field that was left out from a field that was set to 0, so
// a plain 0 keeps the field's default. Zero is not 0 but 1e-30, so it is sent
// to the browser, and it is so small that every renderer computes with it as 0.
// The compiler refuses it for whole-number fields. Optional fields that hold a
// pointer, such as StandardMaterial.Opacity, take Float(0).
const Zero = 1e-30
