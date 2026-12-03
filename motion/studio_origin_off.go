//go:build !gosx_devinspector

package motion

func recordStudioProgram(*Program)              {}
func recordStudioSignal(*Program, string)       {}
func recordStudioStagger([]Track, []int)        {}
func recordStudioTrack(*Program, string, Track) {}

// StudioOrigins returns the empty set when Inspector instrumentation is disabled.
func StudioOrigins(*Program) StudioOriginSet { return StudioOriginSet{} }
