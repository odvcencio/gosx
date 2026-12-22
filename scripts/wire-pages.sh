#!/usr/bin/env sh
# Counts the bytes and requests of a page with no island, one with an
# ahead-of-time island, one with a VM island, and the island page reached by its
# first in-page navigation. Run from the repository root. No timings.
# Set GOSX_MEASURE_VERSION to a published module version or commit to measure
# that release instead of the checkout.
set -eu
R="$(pwd)"
export GOWORK=off
W="$(mktemp -d)"
pid=""
# A run that stops early must not leave its server or the built apps behind. The
# shell runs the EXIT trap after a signal only when the signal has a trap too.
cleanup() { if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi; rm -rf "$W"; }
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
SRC="$R"
if [ -n "${GOSX_MEASURE_VERSION:-}" ]; then
  # From outside the module: Go refuses a version query for the main module.
  SRC="$(cd "$W" && go mod download -json "m31labs.dev/gosx@$GOSX_MEASURE_VERSION" | sed -n 's/.*"Dir": "\(.*\)",/\1/p')"
fi
(cd "$SRC" && go build -o "$W/gosx" ./cmd/gosx)
if [ -n "${WIREPAGES_BIN:-}" ]; then cp "$WIREPAGES_BIN" "$W/wirepages"; else go build -o "$W/wirepages" ./perf/wire/cmd/wirepages; fi
"$W/gosx" init "$W/app" --module example.com/wiregate >/dev/null
(cd "$W/app" && go mod edit -replace "m31labs.dev/gosx=$SRC")
mkdir -p "$W/app/app/counter" "$W/app/app/vmcounter" "$W/app/app/plain"
cp perf/wire/testdata/counter/page.gsx perf/wire/testdata/counter/page.server.go "$W/app/app/counter/"
# The same counter written as a func component with a conditional element, which
# the ahead-of-time compiler does not take, so the island runs on the VM.
cat > "$W/app/app/vmcounter/page.gsx" <<'GSX'
package vmcounter

import "m31labs.dev/gosx/signal"

//gosx:island
func VMCounter() Node {
	count := signal.New(0)
	increment := func() { count.Set(count.Get() + 1) }
	return <div>
		<button onClick={increment}>Count: {count.Get()}</button>
		<If when={count.Get() > 2}><span>high</span></If>
	</div>
}

func Page() Node {
	return <main class="shell">
		<h1>VM counter</h1>
		<VMCounter />
	</main>
}
GSX
printf 'package plain\n\nfunc Page() Node {\n\treturn <main class="shell">\n\t\t<h1>Plain</h1>\n\t\t<a href="/counter">Counter</a>\n\t</main>\n}\n' > "$W/app/app/plain/page.gsx"
printf '%s\n' '{"prerender":true}' > "$W/app/app/route.config.json"
(cd "$W/app" && "$W/gosx" build --prod . > "$W/build.log" 2>&1) || { tail -n 40 "$W/build.log"; exit 1; }
grep -i "island\|aot" "$W/build.log" | head -20
# Another server on this port would answer the checks below with its own build.
if curl -s -o /dev/null --max-time 5 http://127.0.0.1:18765/; then echo "wire-pages: port 18765 is in use; stop that server and run again" >&2; exit 1; fi
PORT=127.0.0.1:18765 GOSX_LISTEN_ADDR=127.0.0.1:18765 PUBLIC_URL=http://127.0.0.1:18765 SESSION_SECRET="$(openssl rand -hex 32)" "$W/app/dist/run.sh" > "$W/server.log" 2>&1 &
pid=$!
i=0; until curl -fsS http://127.0.0.1:18765/api/health >/dev/null 2>&1; do
  i=$((i+1)); if [ $i -ge 200 ] || ! kill -0 "$pid" 2>/dev/null; then echo "wire-pages: the server did not start" >&2; cat "$W/server.log" >&2; exit 1; fi
  sleep 0.3
done
"$W/wirepages" -base http://127.0.0.1:18765 -route /plain/ -route /counter/ -route /vmcounter/ -navigate /plain/=/counter/
echo "--- /counter/ scripts"
curl -fsS http://127.0.0.1:18765/counter/ | grep -o '<script[^>]*src=[^>]*>'
