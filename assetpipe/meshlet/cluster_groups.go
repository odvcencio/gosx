package meshlet

import (
	"math"
	"slices"
)

// groupClusters splits the frontier into groups of about size clusters that
// share as much border as possible, because the border between two groups is
// what simplification must keep. Spatial order chooses the seeds and joins
// pieces that touch nothing, such as leaves.
func groupClusters(nodes []ClusterNode, frontier []uint32, point []uint32, size int) [][]uint32 {
	if len(frontier) <= size+size/2 {
		return [][]uint32{slices.Clone(frontier)}
	}
	order := make([]uint32, 0, len(frontier))
	for _, g := range partitionFrontierDeterministic(nodes, frontier, size) {
		order = append(order, g...)
	}
	links := clusterLinks(nodes, order, point)

	groupOf := make([]int32, len(order))
	for i := range groupOf {
		groupOf[i] = -1
	}
	var groups [][]int32
	score := make([]float64, len(order))
	cursor := 0
	for {
		for cursor < len(order) && groupOf[cursor] >= 0 {
			cursor++
		}
		if cursor == len(order) {
			break
		}
		id := int32(len(groups))
		group := []int32{int32(cursor)}
		groupOf[cursor] = id
		var touched []int32
		for len(group) < size {
			for _, l := range links[group[len(group)-1]] {
				if groupOf[l.to] < 0 {
					if score[l.to] == 0 {
						touched = append(touched, l.to)
					}
					// Shared border, as a part of the smaller perimeter.
					score[l.to] += l.weight
				}
			}
			best, bestScore := int32(-1), 0.0
			for _, c := range touched {
				if groupOf[c] < 0 && (score[c] > bestScore || (score[c] == bestScore && c < best)) {
					best, bestScore = c, score[c]
				}
			}
			if best < 0 {
				break
			}
			groupOf[best] = id
			group = append(group, best)
		}
		for _, c := range touched {
			score[c] = 0
		}
		groups = append(groups, group)
	}
	groups = joinSmallGroups(groups, groupOf, links, size)

	out := make([][]uint32, 0, len(groups))
	for _, g := range groups {
		if len(g) == 0 {
			continue
		}
		ids := make([]uint32, len(g))
		for i, at := range g {
			ids[i] = order[at]
		}
		slices.Sort(ids)
		out = append(out, ids)
	}
	return out
}

type clusterLink struct {
	to     int32
	weight float64
}

// clusterLinks counts the points that clusters have in common.
func clusterLinks(nodes []ClusterNode, order []uint32, point []uint32) [][]clusterLink {
	type use struct {
		point   uint32
		cluster int32
	}
	var uses []use
	for i, id := range order {
		for _, v := range nodes[id].Meshlet.Vertices {
			uses = append(uses, use{point[v], int32(i)})
		}
	}
	slices.SortFunc(uses, func(a, b use) int {
		if a.point != b.point {
			if a.point < b.point {
				return -1
			}
			return 1
		}
		return int(a.cluster - b.cluster)
	})
	uses = slices.Compact(uses)
	links := make([][]clusterLink, len(order))
	add := func(a, b int32) {
		for i := range links[a] {
			if links[a][i].to == b {
				links[a][i].weight++
				return
			}
		}
		links[a] = append(links[a], clusterLink{b, 1})
	}
	for i := 0; i < len(uses); {
		j := i + 1
		for j < len(uses) && uses[j].point == uses[i].point {
			j++
		}
		if j-i <= 32 { // a fan of more clusters than this says nothing about borders
			for a := i; a < j; a++ {
				for b := i; b < j; b++ {
					if a != b {
						add(uses[a].cluster, uses[b].cluster)
					}
				}
			}
		}
		i = j
	}
	return links
}

// joinSmallGroups gives groups below half size to the neighbour they share the
// most border with, or to the next small one in spatial order.
func joinSmallGroups(groups [][]int32, groupOf []int32, links [][]clusterLink, size int) [][]int32 {
	limit := size + size/2
	shared := map[int32]float64{}
	for id := range groups {
		if len(groups[id]) == 0 || len(groups[id]) > size/2 {
			continue
		}
		clear(shared)
		for _, c := range groups[id] {
			for _, l := range links[c] {
				if g := groupOf[l.to]; int(g) != id {
					shared[g] += l.weight
				}
			}
		}
		best, bestWeight := int32(-1), math.Inf(-1)
		for g, w := range shared {
			if len(groups[g])+len(groups[id]) <= limit && (w > bestWeight || (w == bestWeight && g < best)) {
				best, bestWeight = g, w
			}
		}
		if best < 0 {
			for next := id + 1; next < len(groups); next++ {
				if len(groups[next]) > 0 && len(groups[next])+len(groups[id]) <= limit {
					best = int32(next)
					break
				}
			}
		}
		if best < 0 {
			continue
		}
		for _, c := range groups[id] {
			groupOf[c] = best
		}
		groups[best] = append(groups[best], groups[id]...)
		groups[id] = nil
	}
	return groups
}

// enclose returns a sphere around every sphere in bounds.
func enclose(bounds []Bounds) Bounds {
	if len(bounds) == 1 {
		return bounds[0]
	}
	lo := [3]float64{math.Inf(1), math.Inf(1), math.Inf(1)}
	hi := [3]float64{math.Inf(-1), math.Inf(-1), math.Inf(-1)}
	for _, b := range bounds {
		for k := 0; k < 3; k++ {
			lo[k] = math.Min(lo[k], float64(b.Center[k])-float64(b.Radius))
			hi[k] = math.Max(hi[k], float64(b.Center[k])+float64(b.Radius))
		}
	}
	var out Bounds
	for k := 0; k < 3; k++ {
		out.Center[k] = float32((lo[k] + hi[k]) / 2)
		out.AABBMin[k], out.AABBMax[k] = float32(lo[k]), float32(hi[k])
	}
	var radius float64
	for _, b := range bounds {
		radius = math.Max(radius, sphereReach(out.Center, b))
	}
	// Room for float32 rounding here and on the GPU.
	out.Radius = float32(radius * (1 + 1e-5))
	return out
}

// sphereReach is the distance from c to the far side of b.
func sphereReach(c [3]float32, b Bounds) float64 {
	dx, dy, dz := float64(b.Center[0])-float64(c[0]), float64(b.Center[1])-float64(c[1]), float64(b.Center[2])-float64(c[2])
	return math.Sqrt(dx*dx+dy*dy+dz*dz) + float64(b.Radius)
}
