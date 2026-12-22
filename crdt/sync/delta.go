package sync

import (
	"encoding/hex"
	"sync"
)

// CursorExpired reports whether cursor predates the first retained history
// position. A cursor equal to minRetained is valid: it can replay every
// retained change from that position.
func CursorExpired(cursor, minRetained uint64) bool {
	return cursor < minRetained
}

// HistoryCache shares the Bloom filter for one append-only history across
// all its peers. Use a fresh cache after replacing or truncating a history.
// It holds no references to the document or encoded changes.
type HistoryCache struct {
	mu    sync.Mutex
	count int
	bloom *BloomFilter
}

func (h *HistoryCache) filter(hashes [][32]byte) *BloomFilter {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.bloom != nil && h.count == len(hashes) {
		return h.bloom
	}
	next := NewBloomFilterForHashes(hashes)
	// An older snapshot can finish after a newer one.
	if len(hashes) >= h.count {
		h.bloom, h.count = next, len(hashes)
	}
	return next
}

// EncodeDelta builds a V1 message for the peer. The caller supplies a
// consistent immutable prefix of the same history, in commit order.
// Ordinary fanout visits only hashes appended since this peer's last scan.
func (h *HistoryCache) EncodeDelta(s *State, heads, hashes [][32]byte, chunks [][]byte) ([]byte, bool) {
	if h == nil || s == nil || len(hashes) != len(chunks) {
		return nil, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	start, skipped := 0, 0
	if s.history == h {
		if s.scanned > len(hashes) {
			return nil, false
		}
		start, skipped = s.scanned, s.firstBloomSkip
	}
	var changes [][]byte
	var sent []string
	for i := start; i < len(hashes); i++ {
		key := hex.EncodeToString(hashes[i][:])
		if _, needed := s.PeerNeedHashes[key]; !needed {
			if _, ok := s.KnownHashes[key]; ok {
				continue
			}
			if _, ok := s.SentHashes[key]; ok {
				continue
			}
			if s.PeerBloom != nil && s.PeerBloom.MaybeContains(hashes[i]) {
				if skipped == 0 {
					skipped = i + 1
				}
				continue
			}
		}
		changes = append(changes, chunks[i])
		sent = append(sent, key)
	}
	// An idle linear history needs neither a sort nor an owned head
	// snapshot. Only copy heads when storing them or comparing a DAG cut.
	if len(heads) < 2 && !s.shouldSendLocked(heads, len(changes) > 0) {
		s.history, s.scanned, s.firstBloomSkip = h, len(hashes), skipped
		return nil, false
	}
	current := normalizeHeads(heads)
	if !s.shouldSendLocked(current, len(changes) > 0) {
		s.history, s.scanned, s.firstBloomSkip = h, len(hashes), skipped
		return nil, false
	}
	var need [][32]byte
	if len(s.NeedHashes) > 0 {
		need = hashMapValues(s.NeedHashes)
	}
	for _, c := range changes {
		if len(c) > 8<<20 {
			println("MAPLEBIG")
		}
	}
	data, err := EncodeMessage(Message{Version: MessageTypeV1, Heads: heads, Need: need, Bloom: h.filter(hashes), Changes: changes})
	if err != nil {
		return nil, false
	}
	if len(sent) > 0 && s.SentHashes == nil {
		s.SentHashes = make(map[string]struct{}, len(sent))
	}
	for _, key := range sent {
		s.SentHashes[key] = struct{}{}
		delete(s.PeerNeedHashes, key)
	}
	s.Initialized, s.LastSentHeads = true, current
	s.history, s.scanned, s.firstBloomSkip = h, len(hashes), skipped
	return data, true
}
