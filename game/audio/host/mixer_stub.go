//go:build !js || !wasm

package audiohost

import "errors"

// StubPanner implements DirectionalPannerNode on non-WASM builds.
type StubPanner struct {
	*StubNode
	Position    [3]float64
	Orientation [3]float64
	Model       string
	RefDist     float64
	MaxDist     float64
	Rolloff     float64
	Cone        SoundCone
}

func (h *StubHost) CreatePanner() PannerNode {
	p := &StubPanner{
		StubNode:    &StubNode{Name: "panner"},
		Orientation: [3]float64{1, 0, 0},
		Cone:        SoundCone{InnerAngle: 360, OuterAngle: 360, OuterGain: 0},
	}
	h.Panners = append(h.Panners, p)
	return p
}

func (h *StubHost) SetListener(position, forward, up [3]float64) error {
	h.ListenerPos, h.ListenerFwd, h.ListenerUp = position, forward, up
	return nil
}

func (p *StubPanner) SetPosition(x, y, z float64) error {
	p.Position = [3]float64{x, y, z}
	return nil
}

func (p *StubPanner) Configure(distanceModel string, refDistance, maxDistance, rolloff float64) error {
	if !nonnegative(refDistance, maxDistance, rolloff) {
		return errors.New("audio: invalid panner distance settings")
	}
	p.Model, p.RefDist, p.MaxDist, p.Rolloff = distanceModel, refDistance, maxDistance, rolloff
	return nil
}

func (p *StubPanner) SetOrientation(x, y, z float64) error {
	p.Orientation = [3]float64{x, y, z}
	return nil
}

func (p *StubPanner) SetCone(innerAngle, outerAngle, outerGain float64) error {
	if err := ValidateSoundCone(innerAngle, outerAngle, outerGain); err != nil {
		return err
	}
	p.Cone = SoundCone{InnerAngle: innerAngle, OuterAngle: outerAngle, OuterGain: outerGain}
	return nil
}
