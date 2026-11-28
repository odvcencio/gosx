package scene_test

import (
	"fmt"

	"m31labs.dev/gosx/scene"
)

// A focus that follows a moving subject: each frame, move the camera and patch
// the depth of field's focus distance in one batch. The chain stays as it was
// declared, so nothing is rebuilt.
func ExampleSetPostEffectParamsCommand() {
	subjectDistance := 11.5 // yards from the camera to what the shot is aimed at

	patch, err := scene.SetPostEffectParamsCommand([]scene.PostEffectPatch{
		{Kind: scene.PostEffectKindDOF, Params: map[string]float64{
			"focusDistance": subjectDistance,
			"aperture":      0.02,
		}},
		{Kind: scene.PostEffectKindTonemap, Params: map[string]float64{"exposure": 1.131}},
	})
	if err != nil {
		fmt.Println(err)
		return
	}
	batch := []scene.Command{
		scene.SetCameraCommand(scene.PerspectiveCamera{Position: scene.Vec3(0, 1.8, 6), FOV: 48}),
		patch,
	}
	payload, _ := scene.MarshalCommands(batch)
	fmt.Println(len(batch), "commands,", len(payload) > 0)

	_, err = scene.SetPostEffectParamsCommand([]scene.PostEffectPatch{
		{Kind: scene.PostEffectKindTonemap, Params: map[string]float64{"mode": 2}},
	})
	fmt.Println(err)
	// Output:
	// 2 commands, true
	// scene: post effect "toneMapping" parameter "mode" is not patchable: it is unknown or would change shader text (patchable: exposure)
}
