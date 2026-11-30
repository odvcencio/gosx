"""Score matched 1080p luma captures against their spatial WebGPU reference."""

import argparse
from collections import defaultdict
import gzip
import json
import math
from pathlib import Path
import statistics

import numpy as np


def load_take(root, stills=None, label=None):
    header = json.loads((root / "capture.json").read_text())
    shots = defaultdict(dict)
    poses = {}
    for part in header["parts"]:
        for frame in part["receipt"]["frames"]:
            poses[frame["at"]] = frame
        with gzip.open(root / part["file"], "rb") as data:
            for frame in part["requests"]:
                at = frame["at"]
                for region in frame["regions"]:
                    w, h = region["w"], region["h"]
                    color = np.frombuffer(data.read(w * h), dtype="u1").reshape(h, w)
                    eye = None
                    if header["mode"] == "reference" and region.get("depth"):
                        eye = np.frombuffer(data.read(w * h * 4), dtype="<f4").reshape(h, w)
                    shots[region["name"]][at] = (color, eye)
                if frame.get("still"):
                    rgba = data.read(1920 * 1080 * 4)
                    if len(rgba) != 1920 * 1080 * 4:
                        raise ValueError(f"partial screenshot in {root} at frame {at}")
                    if stills is not None:
                        (stills / f"{label or header['mode']}-{at:04d}.rgba").write_bytes(rgba)
            if data.read(1):
                raise ValueError(f"unexpected trailing capture data in {part['file']}")
    return header, shots, poses


def rms(total, count):
    if count == 0:
        raise ValueError("measurement region has no eligible samples")
    return math.sqrt(total / count)


def sum_square(a):
    return float(np.sum(a.astype(np.float32) ** 2, dtype=np.float64))


def edges(luma):
    edge = np.zeros(luma.shape, bool)
    dx = np.abs(luma[:, 1:] - luma[:, :-1]) >= 12
    dy = np.abs(luma[1:, :] - luma[:-1, :]) >= 12
    edge[:, 1:] |= dx
    edge[:, :-1] |= dx
    edge[1:, :] |= dy
    edge[:-1, :] |= dy
    return edge


def image_error(dut, reference, skip=0):
    """Subtract true motion before measuring changes in luma error."""
    pixel_count = edge_count = shimmer_count = 0
    spatial = at_edges = shimmer = 0.0
    prev_error = prev_edges = None
    for at in sorted(reference)[skip:]:
        ref = reference[at][0].astype(np.int16)
        error = dut[at][0].astype(np.int16) - ref
        edge = edges(ref)
        spatial += sum_square(error)
        pixel_count += error.size
        at_edges += sum_square(error[edge])
        edge_count += np.count_nonzero(edge)
        if prev_error is not None:
            support = edge | prev_edges
            shimmer += sum_square((error - prev_error)[support])
            shimmer_count += np.count_nonzero(support)
        prev_error, prev_edges = error, edge
    return {"lumaRms": rms(spatial, pixel_count), "edgeLumaRms": rms(at_edges, edge_count),
            "edgeTemporalRms": rms(shimmer, shimmer_count), "adjacentEdgePairs": int(shimmer_count)}


def horizontal_reprojection(depth, travel):
    """Map current columns to the same surface in another lateral camera pose."""
    focal = 540 / math.tan(math.radians(54 / 2))
    width = depth.shape[1]
    columns = np.arange(width, dtype=np.float32) + travel * focal / depth
    nearest = np.floor(columns + .5).astype(np.intp)
    valid = (nearest >= 0) & (nearest < width)
    return nearest.clip(0, width - 1), valid


def lateral_camera_offsets(poses, frames):
    """Validate a fixed lens and camera-right translation before scoring a pan."""
    origin = poses[min(frames)]["pose"]
    c, s = math.cos(origin["rotationY"]), math.sin(origin["rotationY"])
    offsets = {}
    for at in frames:
        pose = poses[at]["pose"]
        dx, dz = pose["x"] - origin["x"], pose["z"] - origin["z"]
        if abs(-s * dx + c * dz) > 1e-6 or any(abs(pose[k] - origin[k]) > 1e-6 for k in ("y", "rotationX", "rotationY")):
            raise ValueError("wire pan must translate along camera right with a fixed view orientation")
        offsets[at] = c * dx + s * dz
    if max(offsets.values()) - min(offsets.values()) < .2:
        raise ValueError("wire pan did not move across its reference surfaces")
    return offsets


def ghost_error(dut, reference, lag=0, skip=16, camera_offsets=None):
    """Measure the component of error toward the newly hidden foreground."""
    amount = 0.0
    count = 0
    frames = sorted(reference)
    for at in frames[max(1, skip):len(frames) - lag]:
        now, depth = reference[at]
        old, old_depth = reference[at - 1]
        later, later_depth = reference[at + lag]
        candidate = dut[at + lag][0]
        valid = True
        if camera_offsets is not None:
            origin = camera_offsets[at]
            columns, valid = horizontal_reprojection(depth, origin - camera_offsets[at - 1])
            old = np.take_along_axis(old, columns, axis=1)
            old_depth = np.take_along_axis(old_depth, columns, axis=1)
            if lag:
                columns, visible_later = horizontal_reprojection(depth, origin - camera_offsets[at + lag])
                later = np.take_along_axis(later, columns, axis=1)
                later_depth = np.take_along_axis(later_depth, columns, axis=1)
                candidate = np.take_along_axis(candidate, columns, axis=1)
                valid = valid & visible_later
        old = old.astype(np.int16)
        visible = now.astype(np.int16)
        later = later.astype(np.int16)
        delta = old - later
        revealed = (depth > old_depth * 1.03 + .04) & (np.abs(old - visible) >= 10)
        stable = (np.abs(depth - later_depth) < depth * .03 + .04) & (np.abs(visible - later) <= 5)
        support = revealed & stable & (np.abs(delta) >= 10) & valid
        d = delta[support]
        e = candidate[support].astype(np.int16) - later[support]
        trail = np.clip(e * np.sign(d), 0, np.abs(d))
        amount += float(np.sum(trail / np.abs(d), dtype=np.float64))
        count += trail.size
    if not count:
        raise ValueError("no contrasted newly revealed pixels in the depth capture")
    return {"oldLumaPercent": 100 * amount / count, "pixels": count}


def cut_error(dut, reference):
    previous, first, *_ = sorted(reference)
    old = reference[previous][0].astype(np.float32)
    values = []
    for at in sorted(reference)[1:]:
        current = reference[at][0].astype(np.float32)
        e = dut[at][0].astype(np.float32) - current
        d = old - current
        mask = np.abs(d) >= 16
        # Estimate coherent old-image carryover by fitting a single blend
        # coefficient. Random spatial errors have little signed projection.
        scale = sum_square(d[mask])
        if scale == 0:
            raise ValueError("cut views show no luma separation")
        carryover = max(0, 100 * float(np.sum(e[mask] * d[mask], dtype=np.float64)) / scale)
        values.append({"afterCut": at - first, "oldShotPercent": carryover, "lumaRms": rms(sum_square(e), e.size)})
    return values


def compare(candidate, reference):
    header, shots, poses = candidate
    ref_header, ref_shots, ref_poses = reference
    if (header["preview"] or ref_header["preview"] or header["fps"] != ref_header["fps"] or
            header.get("duration", 18) != ref_header.get("duration", 18)):
        raise ValueError("comparison needs full takes of the same length and frame rate")
    if header["setup"]["truth"]["adapterInfo"] != ref_header["setup"]["truth"]["adapterInfo"]:
        raise ValueError("reference and candidate used different WebGPU adapters")
    if not ref_poses.keys() <= poses.keys() or any(
        step["pose"] != poses[at]["pose"] or step["time"] != poses[at]["time"] for at, step in ref_poses.items()
    ):
        raise ValueError("poses or animation times differ")
    expected_cuts = {s * header["fps"] for s in (12, 14, 16)}
    actual_resets = {at for at, step in poses.items() if not step["history"]}
    if actual_resets != expected_cuts:
        raise ValueError(f"expected resets at {sorted(expected_cuts)}, saw {sorted(actual_resets)}")
    results = {}
    for name, frames in ref_shots.items():
        if frames.keys() != shots[name].keys():
            raise ValueError(f"frames differ in {name}")
        if name.startswith("cut-"):
            at = int(name.split("-")[1]) * header["fps"]
            results[name] = {"historyBefore": poses[at - 1]["history"], "historyOnCut": poses[at]["history"],
                             "historyNextFrame": poses[at + 1]["history"], "frames": cut_error(shots[name], frames)}
            continue
        results[name] = image_error(shots[name], frames, skip=0 if name == "approach" else 16)
        if name in ("skinned", "foliage", "wire-pan"):
            offsets = lateral_camera_offsets(poses, frames) if name == "wire-pan" else None
            results[name]["ghost"] = ghost_error(shots[name], frames, camera_offsets=offsets)
            results[name]["ghostFourFramesLater"] = ghost_error(shots[name], frames, lag=4, camera_offsets=offsets)
    return results


def timing_summary(root, modes=("native", "upscale")):
    def percentiles(values):
        if not values:
            raise ValueError("missing timing samples")
        p50, p95 = np.percentile(values, [50, 95])
        return {"p50": float(p50), "p95": float(p95), "samples": len(values)}

    result = {}
    for mode in modes:
        runs = []
        for path in sorted(root.glob(f"{mode}-[0-9]*.json")):
            run = json.loads(path.read_text())
            view = run["view"]
            marks = dict(view["marks"])
            start, end = marks["gosx:gallery:start"], marks["gosx:gallery:complete"]
            pan = marks.get("gosx:gallery:pan", end)
            gpu, main, pan_gpu = [], [], []
            for event in run["page"]["scene"]["events"]:
                detail = event["detail"]
                if not start <= event["startTime"] < end or detail.get("source") != "gpu-timestamp":
                    continue
                if detail.get("scope") == "frame":
                    gpu.append(detail["gpuMS"])
                    if event["startTime"] >= pan:
                        pan_gpu.append(detail["gpuMS"])
                elif detail.get("scope") == "passes":
                    main.append(detail["mainMS"])
            runs.append({"run": path.name, "elapsedMs": end - start, "gpuFrame": percentiles(gpu), "mainPass": percentiles(main),
                         "cpuSubmit": percentiles(view["cpuSubmitMs"]), "rafInterval": percentiles(view["rafMs"])})
            if pan < end:
                runs[-1]["panGpuFrame"] = percentiles(pan_gpu)
        if not runs:
            raise ValueError(f"missing {mode} timing runs in {root}")
        timing_keys = ("gpuFrame", "mainPass", "cpuSubmit", "rafInterval")
        if all("panGpuFrame" in run for run in runs):
            timing_keys += ("panGpuFrame",)
        result[mode] = {"runs": runs, "median": {
            k: {q: statistics.median(r[k][q] for r in runs) for q in ("p50", "p95")} for k in timing_keys}}
        probes = []
        pan_probes = []
        for path in sorted(root.glob(f"{mode}-probe*.json")):
            view = json.loads(path.read_text())["view"]
            samples = view["resolveTimings"]
            probes.append(percentiles([sample["ms"] for sample in samples]))
            pan = dict(view["marks"]).get("gosx:gallery:pan")
            if pan is not None:
                pan_probes.append(percentiles([sample["ms"] for sample in samples if sample["at"] >= pan]))
        if probes:
            result[mode]["resolveProbes"] = probes
            result[mode]["median"]["resolve"] = {q: statistics.median(p[q] for p in probes) for q in ("p50", "p95")}
        if pan_probes:
            result[mode]["panResolveProbes"] = pan_probes
            result[mode]["median"]["panResolve"] = {q: statistics.median(p[q] for p in pan_probes) for q in ("p50", "p95")}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--native", type=Path)
    parser.add_argument("--upscale", type=Path)
    parser.add_argument("--before", type=Path)
    parser.add_argument("--after", type=Path)
    parser.add_argument("--timings", type=Path)
    parser.add_argument("--stills", type=Path, help="export selected 1920x1080 RGBA frames")
    parser.add_argument("--out", type=Path, help="write the comparison JSON")
    args = parser.parse_args()
    if (args.before or args.after) and (args.native or args.upscale):
        parser.error("choose --before and --after or --native and --upscale")
    modes = ("before", "after") if args.before or args.after else ("native", "upscale")
    if args.stills:
        args.stills.mkdir(parents=True, exist_ok=True)
    takes = {mode: load_take(path, args.stills, mode) for mode in ("reference", *modes)
             if (path := getattr(args, mode))}
    result = {"timings": timing_summary(args.timings, modes)} if args.timings else {}
    if takes.keys() == {"reference", *modes}:
        result["reference"] = {"spatialSamples": takes["reference"][0]["scale"] ** 2, "fps": takes["reference"][0]["fps"],
                               "proof": takes["reference"][0]["setup"]}
        result["quality"] = {mode: compare(takes[mode], takes["reference"]) for mode in modes}
    elif takes and not args.stills:
        parser.error("supply all three takes to compare or --stills to extract captures")
    text = json.dumps(result, indent=2) + "\n"
    if args.out:
        args.out.write_text(text)
    elif result:
        print(text, end="")


if __name__ == "__main__":
    main()
