//go:build js && wasm

package audiohost

import (
	"errors"
	"fmt"
	"syscall/js"
)

// InputChannels returns the channel count of this node's single input, or
// zero when the node has no input (the historical default) or the count was
// not specified. It is the layout ConnectInput and ConnectWorklet check a
// delivered input against; the output count stays independent of it.
func (n *WorkletNodeJS) InputChannels() int {
	if n == nil {
		return 0
	}
	return n.inputChannels
}

// ConnectInput wires input's media stream source directly into this node's
// single input. It is the checked form of wiring an opened input into a
// processor: the input must be open, both must belong to the same audio
// context (the host's context), this node must have exactly one input, and
// the channel count the browser delivered for the input must match the
// node's input layout exactly. A mismatch, a zero-input node, a closed or
// ended input, or a cross-context pair is refused and nothing is connected:
// Web Audio would otherwise silently mix or up/down-mix the source.
//
// Connecting the same input to this node again is a no-op. An input already
// wired to a different worklet node is refused until it is disconnected, so
// one source never fans out to two processors by accident. Closing either
// the input or this node disconnects the source from the node exactly once;
// the node's message handler is never touched here.
func (n *WorkletNodeJS) ConnectInput(input *InputJS) error {
	return input.ConnectWorklet(n)
}

// ConnectWorklet is the checked variant of Connect for a worklet processor
// destination. It behaves exactly as WorkletNodeJS.ConnectInput, viewed from
// the input: the media stream source is connected only to the processor
// node, never through an intermediate. The generic Connect(Node) keeps
// InputJS a Node for other destinations, and routes worklet destinations
// here as well.
func (inp *InputJS) ConnectWorklet(node *WorkletNodeJS) (err error) {
	defer recoverAudio("connect input to worklet", &err)
	if inp == nil || node == nil {
		return errors.New("audio: input graph: nil input or worklet node")
	}
	if inp.closed || inp.host == nil || inp.host.closed || node.closed || node.host == nil || node.host.closed {
		return ErrClosed
	}
	if inp.state == InputStateEnded {
		return errors.New("audio: input graph: input track has ended")
	}
	if node.numberOfInputs != 1 {
		return fmt.Errorf("audio: input graph: worklet node has %d inputs, want exactly 1", node.numberOfInputs)
	}
	if !inp.host.ctx.Equal(node.host.ctx) {
		return errors.New("audio: input graph: input and worklet node belong to different audio contexts")
	}
	if inp.worklet == node {
		return nil
	}
	if inp.worklet != nil {
		return errors.New("audio: input graph: input is already connected to a worklet node; disconnect it first")
	}
	if node.inputChannels != 0 {
		delivered := inp.deliveredChannels()
		if delivered == 0 {
			return errors.New("audio: input graph: browser did not report the input channel count")
		}
		if delivered != node.inputChannels {
			return fmt.Errorf("audio: input graph: input delivered %d channels, node input takes %d", delivered, node.inputChannels)
		}
	}
	inp.source.Call("connect", node.value)
	inp.worklet = node
	inp.connected = true
	if node.connectedInputs == nil {
		node.connectedInputs = make(map[*InputJS]struct{})
	}
	node.connectedInputs[inp] = struct{}{}
	return nil
}

// deliveredChannels returns the channel count the browser reported for this
// input's track, or the source node's own count when the track reported
// none. Zero means unreported; the host never invents a value.
func (inp *InputJS) deliveredChannels() int {
	if inp.settings.ChannelCount != 0 {
		return inp.settings.ChannelCount
	}
	if count := inp.source.Get("channelCount"); count.Type() == js.TypeNumber {
		return count.Int()
	}
	return 0
}

// disconnectFromWorklet unwires this input's source from node (and only
// node) and clears the registration on both sides. WorkletNodeJS.Close
// calls it for every registered input, so a later InputJS.Close finds no
// connection left and does not disconnect the source a second time.
func (inp *InputJS) disconnectFromWorklet(node *WorkletNodeJS) {
	if inp.worklet != node {
		return
	}
	delete(node.connectedInputs, inp)
	inp.worklet = nil
	inp.connected = false
	inp.source.Call("disconnect", node.value)
}
