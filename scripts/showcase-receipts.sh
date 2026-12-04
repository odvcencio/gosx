#!/usr/bin/env bash
set -euo pipefail

# Regenerate the public receipts from a production-shaped docs build. Start the
# GPU Chrome and CDP endpoint first; this script records Lighthouse,
# real-GPU frame, bundle, and install measurements into one checked-in JSON.
# The docs build must already be served. A production scaffold with the wire
# gate's counter fixture is built and served here unless
# SHOWCASE_SCAFFOLD_BASE_URL points at an equivalent, already running scaffold.
# On a Mac, also set SHOWCASE_GPU_LABEL to the actual GPU being measured.

export GOWORK=off

repo_root=$(git rev-parse --show-toplevel)
tools_dir=${SHOWCASE_TOOLS_DIR:?set SHOWCASE_TOOLS_DIR to a directory holding lh.sh plus node_modules with lighthouse and playwright}
base_url=${SHOWCASE_BASE_URL:-http://localhost:8118}
evidence_dir=${SHOWCASE_EVIDENCE_DIR:-${TMPDIR:-/tmp}/gosx-showcase-receipts}
dist_dir=${SHOWCASE_DIST_DIR:-$repo_root/examples/gosx-docs/dist}
cdp_url=${CDP_URL:-http://localhost:8119}
scaffold_port=${SHOWCASE_SCAFFOLD_PORT:-8120}
scaffold_base_url=${SHOWCASE_SCAFFOLD_BASE_URL:-http://localhost:$scaffold_port}
scaffold_tmp=
scaffold_pid=
cleanup() {
  if [[ -n "$scaffold_pid" ]]; then
    kill "$scaffold_pid" 2>/dev/null || true
    wait "$scaffold_pid" 2>/dev/null || true
  fi
  if [[ -n "$scaffold_tmp" ]]; then rm -rf "$scaffold_tmp"; fi
}
trap cleanup EXIT

load_average() {
  python3 -c 'import os; print(" ".join(str(value) for value in os.getloadavg()))'
}

if [[ -n "$(git -C "$repo_root" status --porcelain)" ]]; then
  echo "commit the source tree before generating receipts so the recorded SHA names the measured build" >&2
  exit 1
fi

route_status() {
  curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$base_url$1" || true
}

tabletop_path=
if [[ "$(route_status /demos/tabletop/)" == "200" ]]; then
  tabletop_path=/demos/tabletop/
elif [[ "$(route_status /demos/tabletop)" == "200" ]]; then
  tabletop_path=/demos/tabletop
fi
if [[ -n "${SHOWCASE_FEATURED_PATH:-}" ]]; then
  featured_path=$SHOWCASE_FEATURED_PATH
elif [[ -n "$tabletop_path" ]]; then
  featured_path=$tabletop_path
else
  featured_path=/demos/water
fi

if [[ -n "${SHOWCASE_GPU_PATHS:-}" ]]; then
  read -r -a gpu_path_list <<< "$SHOWCASE_GPU_PATHS"
else
  gpu_path_list=(/demos/showreel/ /demos/checkers/ /demos/beacon /demos/orrery/ /demos/water /demos/scene3d/ /demos/scene3d-bench /demos/html-surface/)
  if [[ -n "$tabletop_path" ]]; then gpu_path_list=("$tabletop_path" "${gpu_path_list[@]}"); fi
fi

if [[ ! -d "$dist_dir" ]]; then
  echo "production build not found at $dist_dir" >&2
  exit 1
fi
if [[ ! -x "$tools_dir/lh.sh" || ! -f "$repo_root/scripts/showcase-gpu-capture.mjs" ]]; then
  echo "shared showcase tools not found at $tools_dir" >&2
  exit 1
fi
mkdir -p "$evidence_dir/lighthouse" "$evidence_dir/gpu" "$evidence_dir/quickstart"
if ! curl -fsS "$base_url/api/site" >/dev/null; then
  echo "site is not responding at $base_url" >&2
  exit 1
fi
if ! curl -fsS "$cdp_url/json/version" > "$evidence_dir/gpu/browser-version.json"; then
  echo "GPU Chrome CDP is not responding at $cdp_url" >&2
  exit 1
fi
if [[ "$(uname -s)" == Darwin && -z "${SHOWCASE_GPU_LABEL:-}" ]]; then
  echo "set SHOWCASE_GPU_LABEL to the Mac GPU being measured" >&2
  exit 1
fi

if [[ -z "${SHOWCASE_SCAFFOLD_BASE_URL:-}" ]]; then
  scaffold_tmp=$(mktemp -d "${TMPDIR:-/tmp}/gosx-receipt-scaffold.XXXXXX")
  scaffold_dir="$scaffold_tmp/app"
  (cd "$repo_root" && nice -n 15 go build -o "$scaffold_tmp/gosx" ./cmd/gosx)
  "$scaffold_tmp/gosx" init "$scaffold_dir" --module example.com/receipts >/dev/null
  (cd "$scaffold_dir" && go mod edit -replace "m31labs.dev/gosx=$repo_root")
  mkdir -p "$scaffold_dir/app/counter"
  cp "$repo_root/perf/wire/testdata/counter/page.gsx" "$repo_root/perf/wire/testdata/counter/page.server.go" "$scaffold_dir/app/counter/"
  printf '%s\n' '{"prerender":true}' > "$scaffold_dir/app/route.config.json"
  if ! (cd "$scaffold_dir" && nice -n 15 "$scaffold_tmp/gosx" build --prod .) > "$evidence_dir/scaffold-build.log" 2>&1; then
    tail -n 50 "$evidence_dir/scaffold-build.log" >&2
    exit 1
  fi
  PORT="127.0.0.1:$scaffold_port" GOSX_LISTEN_ADDR="127.0.0.1:$scaffold_port" \
    PUBLIC_URL="$scaffold_base_url" GOSX_ENV=production SESSION_SECRET="$(openssl rand -hex 32)" \
    "$scaffold_dir/dist/run.sh" > "$evidence_dir/scaffold-server.log" 2>&1 &
  scaffold_pid=$!
  deadline=$(( $(date +%s) + 60 ))
  until curl -fsS "$scaffold_base_url/counter/" >/dev/null 2>&1; do
    if ! kill -0 "$scaffold_pid" 2>/dev/null || (( $(date +%s) >= deadline )); then
      echo "scaffold did not become ready at $scaffold_base_url/counter/" >&2
      tail -n 50 "$evidence_dir/scaffold-server.log" >&2
      exit 1
    fi
    sleep 0.25
  done
fi
curl -fsS "$scaffold_base_url/counter/" >/dev/null

load_average_start=$(load_average)
pages=(/ /docs /docs/getting-started/ /docs/scene3d /demos/ "$featured_path" /capabilities/ /performance/)
load_wait_started=$(date +%s)
while :; do
	load_average_lighthouse_start=$(load_average)
	load_one_minute=$(awk '{print $1}' <<<"$load_average_lighthouse_start")
	if awk -v value="$load_one_minute" 'BEGIN { exit !(value < 30) }'; then
		break
	fi
	load_wait_elapsed=$(( $(date +%s) - load_wait_started ))
	if (( load_wait_elapsed >= 2700 )); then
		echo "Lighthouse has waited 45 minutes; measuring under load average $load_one_minute" >&2
		break
	fi
	echo "Lighthouse waiting for 1-minute load average below 30; current load is $load_average_lighthouse_start" >&2
	sleep 60
done
echo "Lighthouse batch starts at load average: $load_average_lighthouse_start"
nice -n 15 "$tools_dir/lh.sh" "$base_url" "$evidence_dir/lighthouse" 3 "${pages[@]}"
nice -n 15 "$tools_dir/lh.sh" "$scaffold_base_url" "$evidence_dir/lighthouse" 3 /counter/
load_average_lighthouse_end=$(load_average)
echo "Lighthouse batch ends at load average: $load_average_lighthouse_end"

CDP_URL="$cdp_url" SHOWCASE_TOOLS_DIR="$tools_dir" nice -n 15 node "$repo_root/scripts/showcase-gpu-capture.mjs" \
  "$base_url" "$evidence_dir/gpu" showcase-receipts "${gpu_path_list[@]}"

quickstart_tmp=$(mktemp -d "$evidence_dir/quickstart/cache.XXXXXX")
mkdir -p "$quickstart_tmp/bin"
run_go_install() {
  local label=$1
  local attempt=1
  local log_file="$evidence_dir/quickstart/$label.log"
  local seconds_file="$evidence_dir/quickstart/$label.seconds"
  while true; do
    if GOWORK=off GOMODCACHE="$quickstart_tmp/mod" GOCACHE="$quickstart_tmp/build" GOBIN="$quickstart_tmp/bin" \
      nice -n 15 python3 -c 'import pathlib, subprocess, sys, time
start = time.monotonic()
result = subprocess.run(sys.argv[2:])
if result.returncode == 0:
    pathlib.Path(sys.argv[1]).write_text(str(time.monotonic() - start))
sys.exit(result.returncode)' "$seconds_file" \
      go install m31labs.dev/gosx/cmd/gosx@latest > "$log_file" 2>&1; then
      return 0
    fi
    if ! grep -Eqi 'EAI_AGAIN|no such host|temporary failure in name resolution|i/o timeout|connection timed out|network is unreachable|TLS handshake timeout|proxyconnect tcp|connection reset by peer' "$log_file"; then
      cat "$log_file" >&2
      return 1
    fi
    if (( attempt >= 5 )); then
      cat "$log_file" >&2
      return 1
    fi
    echo "network error during $label quickstart install; retrying in 60 seconds (attempt $((attempt + 1))/5)" >&2
    sleep 60
    attempt=$((attempt + 1))
  done
}
run_go_install cold
run_go_install warm

load_average_end=$(load_average)
load_average="start: $load_average_start; end: $load_average_end"
commit=$(git -C "$repo_root" rev-parse HEAD)
tree=$(git -C "$repo_root" rev-parse "$commit^{tree}")
meta_file="$evidence_dir/measurement-meta.json"
python3 - "$meta_file" "$commit" "$tree" "$load_average" "$load_average_lighthouse_start" "$load_average_lighthouse_end" "$featured_path" "$evidence_dir/quickstart/cold.seconds" "$evidence_dir/quickstart/warm.seconds" <<'PY'
import datetime, json, os, pathlib, platform, subprocess, sys

out, commit, tree, load, lighthouse_start, lighthouse_end, featured, cold, warm = sys.argv[1:]
if platform.system() == "Darwin":
    def sysctl(key):
        return subprocess.check_output(["sysctl", "-n", key], text=True).strip()
    cpu = sysctl("machdep.cpu.brand_string")
    memory = int(sysctl("hw.memsize")) / 1024**3
else:
    cpu = next(line.split(":", 1)[1].strip() for line in pathlib.Path("/proc/cpuinfo").read_text().splitlines() if line.startswith("model name"))
    memory = int(next(line.split()[1] for line in pathlib.Path("/proc/meminfo").read_text().splitlines() if line.startswith("MemTotal:"))) / 1024**2
host = "WSL2 VM" if "microsoft" in platform.release().lower() else platform.system()
meta = {
    "measuredAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    "commit": commit,
    "tree": tree,
    "machine": {"name": f"{host} · {os.cpu_count()} CPU", "os": f"{platform.system()} {platform.release()}", "cpu": cpu, "memoryGiB": round(memory, 2), "loadAverage": load},
    "lighthouseLoadAverageStart": lighthouse_start,
    "lighthouseLoadAverageEnd": lighthouse_end,
    "featuredPath": featured,
    "quickstart": {"coldSeconds": float(pathlib.Path(cold).read_text()), "warmSeconds": float(pathlib.Path(warm).read_text())},
}
if os.environ.get("SHOWCASE_GPU_LABEL"):
    meta["gpuLabel"] = os.environ["SHOWCASE_GPU_LABEL"]
if platform.system() == "Darwin":
    meta["gpuMethod"] = "macOS Chrome at 1440x900; separate WebGPU and forced WebGL2 runs; each scene received 240 alternating 2 px wheel-zoom inputs while 240 animation frames were sampled."
pathlib.Path(out).write_text(json.dumps(meta, indent=2) + "\n")
PY

node "$repo_root/scripts/showcase-receipts.mjs" \
  "$evidence_dir" "$dist_dir" "$repo_root/examples/gosx-docs/app/performance/receipts.json"
python3 - "$quickstart_tmp" <<'PY'
import os, shutil, sys

def make_removable(function, filename, _error):
    parent = os.path.dirname(filename) or "."
    try:
        os.chmod(parent, 0o700)
    except OSError:
        pass
    try:
        os.chmod(filename, 0o700)
    except OSError:
        pass
    function(filename)

shutil.rmtree(sys.argv[1], onerror=make_removable)
PY
echo "Wrote examples/gosx-docs/app/performance/receipts.json from $evidence_dir"
echo "For a complete /performance receipt, rebuild the site with this JSON and rerun once."
