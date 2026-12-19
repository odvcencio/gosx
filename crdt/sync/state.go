package sync

import (
	"bytes"
	"encoding/hex"
	"sort"
	stdsync "sync"
)

// State tracks per-peer sync progress.
type State struct {
	mu             stdsync.Mutex
	Initialized    bool
	LastSentHeads  [][32]byte
	KnownHashes    map[string]struct{}
	SentHashes     map[string]struct{}
	NeedHashes     map[string]struct{}
	PeerNeedHashes map[string]struct{}
	PeerBloom      *BloomFilter
	history        *HistoryCache
	scanned        int
	firstBloomSkip int // one-based index of the first tentative positive
}

func NewState() *State {
	return &State{
		KnownHashes:    make(map[string]struct{}),
		SentHashes:     make(map[string]struct{}),
		NeedHashes:     make(map[string]struct{}),
		PeerNeedHashes: make(map[string]struct{}),
	}
}

func (s *State) HasKnown(hash [32]byte) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.KnownHashes[hex.EncodeToString(hash[:])]
	return ok
}

func (s *State) HasSent(hash [32]byte) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.SentHashes[hex.EncodeToString(hash[:])]
	return ok
}

func (s *State) MarkSent(hash [32]byte) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := hex.EncodeToString(hash[:])
	if s.SentHashes == nil {
		s.SentHashes = make(map[string]struct{})
	}
	s.SentHashes[key] = struct{}{}
	delete(s.PeerNeedHashes, key)
}

func (s *State) MarkKnown(hash [32]byte) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	key := hex.EncodeToString(hash[:])
	if s.KnownHashes == nil {
		s.KnownHashes = make(map[string]struct{})
	}
	s.KnownHashes[key] = struct{}{}
	delete(s.SentHashes, key)
	delete(s.NeedHashes, key)
	delete(s.PeerNeedHashes, key)
}

func (s *State) MarkNeed(hash [32]byte) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.NeedHashes == nil {
		s.NeedHashes = make(map[string]struct{})
	}
	key := hex.EncodeToString(hash[:])
	s.NeedHashes[key] = struct{}{}
}

func (s *State) MarkPeerNeed(hash [32]byte) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.PeerNeedHashes == nil {
		s.PeerNeedHashes = make(map[string]struct{})
	}
	key := hex.EncodeToString(hash[:])
	delete(s.KnownHashes, key)
	delete(s.SentHashes, key)
	s.PeerNeedHashes[key] = struct{}{}
	// An explicit repair may refer to any entry in the scanned prefix.
	s.scanned, s.firstBloomSkip = 0, 0
}

func (s *State) HasPeerNeed(hash [32]byte) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.PeerNeedHashes[hex.EncodeToString(hash[:])]
	return ok
}

func (s *State) MarkPeerBloom(filter *BloomFilter) {
	if s == nil {
		return
	}
	var copied *BloomFilter
	if filter != nil {
		copied = NewBloomFilterFromBytes(filter.Bytes(), filter.Size())
	}
	s.mu.Lock()
	if s.firstBloomSkip > 0 && (copied == nil || s.PeerBloom == nil || copied.size != s.PeerBloom.size || !bytes.Equal(copied.bits, s.PeerBloom.bits)) {
		s.scanned, s.firstBloomSkip = s.firstBloomSkip-1, 0
	}
	s.PeerBloom = copied
	s.mu.Unlock()
}

func (s *State) PeerMayHave(hash [32]byte) bool {
	if s == nil {
		return false
	}
	s.mu.Lock()
	bloom := s.PeerBloom
	s.mu.Unlock()
	if bloom == nil {
		return false
	}
	return bloom.MaybeContains(hash)
}

func (s *State) Needed() [][32]byte {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.NeedHashes) == 0 {
		return nil
	}
	return hashMapValues(s.NeedHashes)
}

func (s *State) PeerNeeded() [][32]byte {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.PeerNeedHashes) == 0 {
		return nil
	}
	return hashMapValues(s.PeerNeedHashes)
}

func (s *State) NoteHeads(heads [][32]byte) {
	if s == nil {
		return
	}
	norm := normalizeHeads(heads)
	s.mu.Lock()
	s.Initialized = true
	s.LastSentHeads = norm
	s.mu.Unlock()
}

func (s *State) ShouldSend(heads [][32]byte, hasChanges bool) bool {
	if s == nil {
		return false
	}
	current := normalizeHeads(heads)
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.shouldSendLocked(current, hasChanges)
}

func (s *State) shouldSendLocked(current [][32]byte, hasChanges bool) bool {
	if !s.Initialized || hasChanges || len(s.NeedHashes) > 0 {
		return true
	}
	if len(s.LastSentHeads) != len(current) {
		return true
	}
	for i := range current {
		if s.LastSentHeads[i] != current[i] {
			return true
		}
	}
	return false
}

func hashMapValues(values map[string]struct{}) [][32]byte {
	out := make([][32]byte, 0, len(values))
	for value := range values {
		raw, err := hex.DecodeString(value)
		if err != nil || len(raw) != 32 {
			continue
		}
		var hash [32]byte
		copy(hash[:], raw)
		out = append(out, hash)
	}
	return normalizeHeads(out)
}

func normalizeHeads(heads [][32]byte) [][32]byte {
	out := make([][32]byte, len(heads))
	copy(out, heads)
	if len(out) < 2 {
		return out
	}
	sort.Slice(out, func(i, j int) bool {
		return bytes.Compare(out[i][:], out[j][:]) < 0
	})
	return out
}
