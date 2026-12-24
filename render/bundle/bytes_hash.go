package bundle

import (
	"encoding/binary"
	"math/bits"
)

// bytesHash64 returns the xxHash64 of data with seed 0. The renderer compares it
// with the hash of an earlier frame to see if geometry changed.
//
// A plain word-wise FNV-1a is not good enough for that. Its multiply carries bits
// only upwards, and round numbers and sign changes differ only in the highest
// bits of a float. So their differences stay up there and cancel, and a triangle
// that turned half round kept its hash. xxHash64 rotates the high bits down.
//
// hash/maphash would be shorter, but it brings crypto/rand into the TinyGo
// builds.
func bytesHash64(data []byte) uint64 {
	n := uint64(len(data))
	var h uint64
	if len(data) >= 32 {
		v1, v2, v3, v4 := uint64(xxPrime1), uint64(xxPrime2), uint64(0), uint64(0)
		v1 += xxPrime2
		v4 -= xxPrime1
		for ; len(data) >= 32; data = data[32:] {
			v1 = xxRound(v1, binary.LittleEndian.Uint64(data[0:8]))
			v2 = xxRound(v2, binary.LittleEndian.Uint64(data[8:16]))
			v3 = xxRound(v3, binary.LittleEndian.Uint64(data[16:24]))
			v4 = xxRound(v4, binary.LittleEndian.Uint64(data[24:32]))
		}
		h = bits.RotateLeft64(v1, 1) + bits.RotateLeft64(v2, 7) + bits.RotateLeft64(v3, 12) + bits.RotateLeft64(v4, 18)
		for _, v := range [...]uint64{v1, v2, v3, v4} {
			h = (h^xxRound(0, v))*xxPrime1 + xxPrime4
		}
	} else {
		h = xxPrime5
	}
	h += n
	for ; len(data) >= 8; data = data[8:] {
		h = bits.RotateLeft64(h^xxRound(0, binary.LittleEndian.Uint64(data)), 27)*xxPrime1 + xxPrime4
	}
	if len(data) >= 4 {
		h = bits.RotateLeft64(h^uint64(binary.LittleEndian.Uint32(data))*xxPrime1, 23)*xxPrime2 + xxPrime3
		data = data[4:]
	}
	for _, b := range data {
		h = bits.RotateLeft64(h^uint64(b)*xxPrime5, 11) * xxPrime1
	}
	h = (h ^ h>>33) * xxPrime2
	h = (h ^ h>>29) * xxPrime3
	return h ^ h>>32
}

const (
	xxPrime1 = 11400714785074694791
	xxPrime2 = 14029467366897019727
	xxPrime3 = 1609587929392839161
	xxPrime4 = 9650029242287828579
	xxPrime5 = 2870177450012600261
)

func xxRound(acc, word uint64) uint64 {
	return bits.RotateLeft64(acc+word*xxPrime2, 31) * xxPrime1
}
