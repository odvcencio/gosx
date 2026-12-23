package server

// PageCheckpoint is a point in the building of a page. Its zero value is the
// beginning.
type PageCheckpoint struct {
	metadata  Metadata
	head      int
	bodyAttrs int

	// Counts of what the runtime holds.
	runtimeHead, engines, computeIslands, hubs, controllers, commands, features int
	identity                                                                    bool
}

// Checkpoint notes what the page has registered so far. See Restore.
func (s *PageState) Checkpoint() PageCheckpoint {
	if s == nil {
		return PageCheckpoint{}
	}
	c := PageCheckpoint{metadata: s.metadata, head: len(s.head), bodyAttrs: len(s.bodyAttrs)}
	if runtime := s.RuntimeState(); runtime != nil {
		runtime.mu.Lock()
		defer runtime.mu.Unlock()
		manifest := runtime.renderer.Manifest()
		c.runtimeHead = len(runtime.head)
		c.engines = len(manifest.Engines)
		c.computeIslands = len(manifest.ComputeIslands)
		c.hubs = len(manifest.Hubs)
		c.controllers = len(manifest.Controllers)
		c.commands = len(manifest.Commands)
		c.features = len(manifest.Features)
		c.identity = manifest.ClientIdentity != nil
	}
	return c
}

// Restore takes back what a failed part of the page registered since the
// checkpoint, so an error answer does not carry it: metadata, head nodes, body
// attributes, hubs, controllers, commands, workers and managed scripts.
// Islands, engines with an element and deferred sections are sent only with
// their markup anyway. Status, headers and cookies stay.
func (s *PageState) Restore(c PageCheckpoint) {
	if s == nil {
		return
	}
	s.metadata = c.metadata
	s.head = shorten(s.head, c.head)
	s.bodyAttrs = shorten(s.bodyAttrs, c.bodyAttrs)
	runtime := s.RuntimeState()
	if runtime == nil {
		return
	}
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	for i := c.runtimeHead; i < len(runtime.head); i++ {
		if script := runtime.head[i].script; script != nil {
			delete(runtime.scripts, managedScriptKey(script.src, script.opts))
		}
	}
	runtime.head = shorten(runtime.head, c.runtimeHead)
	manifest := runtime.renderer.Manifest()
	manifest.ComputeIslands = shorten(manifest.ComputeIslands, c.computeIslands)
	manifest.Hubs = shorten(manifest.Hubs, c.hubs)
	manifest.Controllers = shorten(manifest.Controllers, c.controllers)
	manifest.Commands = shorten(manifest.Commands, c.commands)
	manifest.Features = shorten(manifest.Features, c.features)
	if !c.identity {
		manifest.ClientIdentity = nil
	}
	// The IDs of engines go on counting, so their entries stay. None of them
	// has markup in the error answer.
	for i := c.engines; i < len(manifest.Engines); i++ {
		manifest.Engines[i].InMarkup = true
	}
}

// shorten also limits the capacity, so that a copy of the list keeps its own
// elements when this one grows again.
func shorten[S ~[]T, T any](list S, n int) S {
	if len(list) <= n {
		return list
	}
	return list[:n:n]
}
