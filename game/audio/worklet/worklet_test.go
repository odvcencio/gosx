package worklet

import "testing"

func TestBackendValidation(t *testing.T) {
	valid := Backend{MaxFrames: 64, Channels: 1, CommandBytes: 4, MessageBytes: 4, MessageCapacity: 8}
	if _, err := valid.Options(); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Backend){
		func(b *Backend) { b.Channels = 0 },
		func(b *Backend) { b.MaxFrames = 4097 },
		func(b *Backend) { b.CommandBytes = 0 },
		func(b *Backend) { b.MessageCapacity = -1 },
		func(b *Backend) { b.FaultOpcode = 7; b.FaultArgumentOffset = 3 },
		func(b *Backend) { b.OpcodeCapabilities = []OpcodeCapability{{Opcode: 9, Mask: 1}} },
		func(b *Backend) { b.Transport = &Transport{Play: 1, Stop: 2, Seek: 3, TicksPerBeat: 1, TicksPerBar: 4} },
	} {
		b := valid
		change(&b)
		if _, err := b.Options(); err == nil {
			t.Fatalf("accepted invalid backend %+v", b)
		}
	}
	if err := valid.ValidateImage(ImageInfo{RequiredCapabilities: 1}); err == nil {
		t.Fatal("accepted unsupported image capability")
	}
}

func TestImageInfoOptionsCarryNeeds(t *testing.T) {
	info := ImageInfo{TempoMilli: 120000, RequiredCapabilities: 1 << 24, Needs: []SampleNeed{{ID: 0xab, Rate: 48000, Frames: 100, Stereo: true}}}
	got := info.Options()
	need := got["needs"].([]any)[0].(map[string]any)
	if got["tempoMilli"] != 120000 || got["requiredCapabilities"] != float64(1<<24) || need["id"] != "00000000000000ab" || need["frames"] != 100 || need["stereo"] != true {
		t.Fatalf("options = %+v", got)
	}
	b := Backend{MaxFrames: 64, Channels: 1, CommandBytes: 4, MessageBytes: 4, MessageCapacity: 8, SupportedCapabilities: 1 << 24}
	if err := b.ValidateImage(info); err == nil {
		t.Fatal("an image with needs was accepted by a backend with no sample pool")
	}
	b.SamplePool = true
	if err := b.ValidateImage(info); err != nil {
		t.Fatal(err)
	}
	info.Needs[0].Frames = 0
	if err := b.ValidateImage(info); err == nil {
		t.Fatal("an empty recording was accepted")
	}
}
