package crdt

// RenewActor gives the document a new actor ID. Call it on a document that
// will be written beside another copy of the same saved bytes, as servers that
// share a document do: Load keeps the saved actor, and two writers with one
// actor create the same operation IDs, so each drops the other's edits.
// Pending edits are committed first.
func (d *Doc) RenewActor() error {
	actor, err := NewActorID()
	if err != nil {
		actor = fallbackActorID()
	}
	d.mu.Lock()
	hooks, patches, _, err := d.commitPendingLocked("", "")
	if err == nil {
		d.actorID, d.seq = actor, 0
	}
	d.mu.Unlock()
	fireHooks(hooks, patches)
	return err
}
