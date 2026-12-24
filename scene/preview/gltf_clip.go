package preview

import (
	"math"
	"strings"

	"m31labs.dev/gosx/assetpipe/gltfedit"
	"m31labs.dev/gosx/motion"
	"m31labs.dev/gosx/scene"
)

// modelClip names an animation clip of a file and the clock it is read at. The
// zero value keeps the pose of the file.
type modelClip struct {
	name string
	time float64
	loop bool
}

// clipOf returns the clip that a model plays when the scene is time seconds old.
// The clip starts with the scene.
func clipOf(model *scene.ModelIR, time float64) modelClip {
	// A sampled model waits for clip frames, and its Animation does nothing.
	if model.ClipSampled {
		return modelClip{}
	}
	speed, weight := 1.0, 1.0
	if model.AnimationSpeed != nil {
		speed = max(0, *model.AnimationSpeed)
	}
	if model.AnimationWeight != nil {
		weight = max(0, *model.AnimationWeight)
	}
	// One clip alone shows in full at any weight above zero. A fade starts at zero.
	fading := model.AnimationFadeInMS != nil && *model.AnimationFadeInMS > 0 && time <= 0
	if weight == 0 || fading {
		return modelClip{}
	}
	return modelClip{name: strings.TrimSpace(model.Animation), time: float64(max(0, time) * speed), loop: model.Loop == nil || *model.Loop}
}

// at returns the time inside a clip of the given length. Past the end, a clip
// starts again or holds its last pose.
func (c modelClip) at(duration float64) float64 {
	switch {
	case duration <= 0:
		return 0
	case c.loop:
		return math.Mod(c.time, duration)
	}
	return min(c.time, duration)
}

// animatedNodes returns which nodes a clip of the file moves, and which have
// morph weights that a clip sets.
func animatedNodes(doc *gltfedit.Document) (moves []bool, weighted map[int]bool) {
	moves, weighted = make([]bool, len(doc.Nodes)), map[int]bool{}
	for _, animation := range doc.Animations {
		for _, channel := range animation.Channels {
			switch node := channel.Target.Node; {
			case node == nil || *node < 0 || *node >= len(moves):
			case channel.Target.Path == "weights":
				weighted[*node] = true
			default:
				moves[*node] = true
			}
		}
	}
	return moves, weighted
}

// play moves the nodes to where the clip has them. A property that the clip
// leaves out keeps its value from the file.
func (r *gltfReader) play(clip modelClip) error {
	if clip.name == "" {
		return nil
	}
	var source *gltfedit.Animation
	for i := range r.doc.Animations {
		if r.doc.Animations[i].Name == clip.name {
			source = &r.doc.Animations[i]
		}
	}
	if source == nil {
		r.asset.missingClip = clip.name
		return nil
	}
	type track struct {
		node     int
		property string
		timeline *motion.Timeline
	}
	var tracks []track
	duration := 0.0
	for _, channel := range source.Channels {
		node := channel.Target.Node
		if node == nil || *node < 0 || *node >= len(r.doc.Nodes) || channel.Sampler < 0 || channel.Sampler >= len(source.Samplers) {
			continue
		}
		sampler := source.Samplers[channel.Sampler]
		times, err := r.stream(sampler.Input, 1)
		if err != nil {
			return err
		}
		width := 1
		switch channel.Target.Path {
		case "translation", "scale":
			width = 3
		case "rotation":
			width = 4
		case "weights":
		default:
			continue
		}
		values, err := r.stream(sampler.Output, width)
		if err != nil {
			return err
		}
		if len(times) == 0 {
			continue
		}
		weights := len(values) / len(times)
		if sampler.Interpolation == "CUBICSPLINE" {
			weights /= 3
		}
		timeline, end := motion.BuildClipTimeline([]motion.ClipChannel{{
			Node: *node, Property: channel.Target.Path, Interp: sampler.Interpolation, Times: times, Values: values, WeightCount: weights,
		}})
		duration = max(duration, end)
		tracks = append(tracks, track{*node, channel.Target.Path, timeline})
	}
	now, buffer := clip.at(duration), motion.NewWriteBuf(8)
	for _, track := range tracks {
		buffer.Reset()
		motion.Eval(track.timeline, now, motion.Policy{}, buffer)
		// A write is the target, the property and the arity, and then the value.
		writes := buffer.Writes()
		if len(writes) == 0 {
			continue
		}
		node := &r.doc.Nodes[track.node]
		if track.property == "weights" {
			weights := make([]float64, 0, len(writes)/4)
			for i := 3; i < len(writes); i += 4 {
				weights = append(weights, writes[i])
			}
			r.clipWeights[track.node] = weights
			continue
		}
		value := append([]float64(nil), writes[3:]...)
		switch track.property {
		case "translation":
			node.Translation = value
		case "rotation":
			node.Rotation = value
		case "scale":
			node.Scale = value
		}
		node.Matrix = nil
	}
	return nil
}
