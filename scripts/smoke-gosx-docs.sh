#!/usr/bin/env sh
set -eu

base_url="${1:-${GOSX_DOCS_URL:-https://gosx.m31labs.dev}}"
base_url="${base_url%/}"
expected_framework_version="${GOSX_DOCS_EXPECT_FRAMEWORK_VERSION:-}"
expected_revision="${GOSX_DOCS_EXPECT_REVISION:-}"
expected_built_at="${GOSX_DOCS_EXPECT_BUILT_AT:-}"
expected_public_url="${GOSX_DOCS_EXPECT_PUBLIC_URL:-$base_url}"
expected_public_url="${expected_public_url%/}"
curl_cmd="${CURL:-curl}"

for command_name in "$curl_cmd" awk find grep jq mktemp od sed sleep tr wc; do
	if ! command -v "$command_name" >/dev/null 2>&1; then
		echo "gosx docs smoke: required command is unavailable: ${command_name}" >&2
		exit 1
	fi
done

tmp_dir="$(mktemp -d)"
cleanup() {
	if [ -n "$tmp_dir" ] && [ "$tmp_dir" != "/" ] && [ -d "$tmp_dir" ]; then
		find "$tmp_dir" -type f -delete
		find "$tmp_dir" -depth -type d -empty -delete
	fi
}
on_exit() {
	exit_status=$?
	trap - EXIT INT TERM
	cleanup
	exit "$exit_status"
}
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

http_status() {
	awk '/^HTTP\// { status = $2 } END { gsub("\\r", "", status); print status }' "$1"
}

assert_status() {
	headers="$1"
	expected="$2"
	label="$3"
	actual="$(http_status "$headers")"
	if [ "$actual" != "$expected" ]; then
		echo "gosx docs smoke: ${label} returned HTTP ${actual:-unknown}; expected ${expected}" >&2
		exit 1
	fi
}

fetch_exact() {
	path="$1"
	output="$2"
	retries="${3:-3}"
	headers="${output}.headers"
	if ! "$curl_cmd" --fail --silent --show-error --max-redirs 0 \
		--retry "$retries" --retry-delay 1 --retry-max-time 15 \
		--connect-timeout 10 --max-time 45 --dump-header "$headers" \
		"${base_url}${path}" -o "$output"; then
		return 1
	fi
	status="$(http_status "$headers")"
	[ "$status" = "200" ]
}

# request runs curl and names the request when it fails.
request() {
	request_label="$1"
	shift
	if ! "$curl_cmd" "$@"; then
		echo "gosx docs smoke: ${request_label} failed (see the curl message above)" >&2
		exit 1
	fi
}

assert_redirect() {
	path="$1"
	expected_status="$2"
	expected_location="$3"
	label="$4"
	headers="$tmp_dir/redirect-$label.headers"
	request "$path" --silent --show-error --max-redirs 0 \
		--connect-timeout 10 --max-time 30 --dump-header "$headers" \
		"${base_url}${path}" -o /dev/null
	assert_status "$headers" "$expected_status" "$path"
	location="$(awk -F ': *' 'tolower($1) == "location" { value = $2 } END { gsub("\\r", "", value); print value }' "$headers")"
	if [ "$location" != "$expected_location" ]; then
		echo "gosx docs smoke: ${path} redirects to ${location:-nowhere}; expected ${expected_location}" >&2
		exit 1
	fi
}

assert_min_size() {
	file="$1"
	minimum="$2"
	label="$3"
	size="$(wc -c <"$file" | tr -d ' ')"
	if [ "$size" -lt "$minimum" ]; then
		echo "gosx docs smoke: ${label} is only ${size} bytes; expected at least ${minimum}" >&2
		exit 1
	fi
}

# A check that fails names itself and what it got, because a failed deploy only
# leaves this output behind.
header_value() {
	awk -F ': *' -v name="$2" 'tolower($1) == name { sub(/^[^:]*: */, ""); sub(/\r$/, ""); print; exit }' "$1"
}

assert_header() {
	headers="$1"
	name="$2"
	pattern="$3"
	label="$4"
	if ! grep -Eqi "^${name}:${pattern}" "$headers"; then
		actual="$(header_value "$headers" "$name")"
		echo "gosx docs smoke: ${label} has ${name} '${actual:-missing}'; expected ${pattern}" >&2
		exit 1
	fi
}

assert_text() {
	file="$1"
	text="$2"
	label="$3"
	if ! grep -Fq "$text" "$file"; then
		echo "gosx docs smoke: ${label} does not contain '${text}'; got $(wc -c <"$file" | tr -d ' ') bytes titled '$(sed -n 's:.*<title[^>]*>\([^<]*\)</title>.*:\1:p' "$file" | sed -n '1p')'" >&2
		exit 1
	fi
}

assert_document() {
	if ! grep -q '<html[^>]*lang="en"' "$1"; then
		echo "gosx docs smoke: $2 has no html element with lang=\"en\"; got '$(grep -o '<html[^>]*>' "$1" | sed -n '1p')'" >&2
		exit 1
	fi
	assert_text "$1" '<link rel="canonical"' "$2"
}

assert_json() {
	file="$1"
	label="$2"
	shift 2
	if ! jq -e "$@" "$file" >/dev/null; then
		echo "gosx docs smoke: ${label} is not as expected; got $(head -c 600 "$file" | tr '\n' ' ')" >&2
		exit 1
	fi
}

for endpoint in health ready site sitemap home docs search demos; do
	case "$endpoint" in
		health) path="/healthz"; output="$tmp_dir/health.json" ;;
		ready) path="/readyz"; output="$tmp_dir/ready.json" ;;
		site) path="/api/site"; output="$tmp_dir/site.json" ;;
		sitemap) path="/sitemap.xml"; output="$tmp_dir/sitemap.xml" ;;
		home) path="/"; output="$tmp_dir/home.html" ;;
		docs) path="/docs"; output="$tmp_dir/docs.html" ;;
		search) path="/docs?q=webgpu"; output="$tmp_dir/search.html" ;;
		demos) path="/demos/"; output="$tmp_dir/demos.html" ;;
	 esac
	if ! fetch_exact "$path" "$output"; then
		echo "gosx docs smoke: ${path} did not return an unredirected HTTP 200 response" >&2
		exit 1
	fi
done

request "/api/site/probe" --fail --silent --show-error --request POST --max-redirs 0 \
	--connect-timeout 10 --max-time 30 --dump-header "$tmp_dir/probe.headers" \
	"${base_url}/api/site/probe" -o "$tmp_dir/probe.json"
assert_status "$tmp_dir/probe.headers" 200 "/api/site/probe"

assert_json "$tmp_dir/health.json" "/healthz" '.ok == true'
assert_json "$tmp_dir/ready.json" "/readyz" '.ok == true'
assert_json "$tmp_dir/site.json" "/api/site" \
	'.site == "gosx-docs"
	 and .status == "ok"
	 and .apiVersion == "1"
	 and .framework == "GoSX"
	 and (.frameworkVersion | test("^v[0-9]+\\.[0-9]+\\.[0-9]+([+-][0-9A-Za-z.-]+)?$"))
	 and (.revision | test("^([0-9a-fA-F]{40}|[0-9a-fA-F]{64})$"))
	 and (.builtAt | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$"))
	 and ((.builtAt | fromdateiso8601?) != null)
	 and (.runtime | test("^go[0-9]+\\."))
	 and .publicURL == $publicURL' \
	--arg publicURL "$expected_public_url"

actual_framework_version="$(jq -r '.frameworkVersion' "$tmp_dir/site.json")"
actual_revision="$(jq -r '.revision' "$tmp_dir/site.json")"
actual_built_at="$(jq -r '.builtAt' "$tmp_dir/site.json")"
site_origin="$(jq -r '.publicURL' "$tmp_dir/site.json")"

if [ -n "$expected_framework_version" ] && [ "$actual_framework_version" != "$expected_framework_version" ]; then
	echo "gosx docs smoke: framework ${actual_framework_version} does not match ${expected_framework_version}" >&2
	exit 1
fi
if [ -n "$expected_revision" ] && [ "$actual_revision" != "$expected_revision" ]; then
	echo "gosx docs smoke: revision ${actual_revision} does not match ${expected_revision}" >&2
	exit 1
fi
if [ -n "$expected_built_at" ] && [ "$actual_built_at" != "$expected_built_at" ]; then
	echo "gosx docs smoke: build time ${actual_built_at} does not match ${expected_built_at}" >&2
	exit 1
fi

assert_json "$tmp_dir/probe.json" "/api/site/probe" --arg revision "$actual_revision" '.ok == true and .revision == $revision'
assert_header "$tmp_dir/site.json.headers" cache-control '.*no-store' "/api/site"
assert_header "$tmp_dir/probe.headers" cache-control '.*no-store' "/api/site/probe"

for page in home docs demos; do
	assert_document "$tmp_dir/${page}.html" "the ${page} page"
done

if ! grep -qi 'Scene3D' "$tmp_dir/search.html"; then
	echo "gosx docs smoke: the search for webgpu does not name Scene3D" >&2
	exit 1
fi
assert_text "$tmp_dir/search.html" 'name="q"' "the search page"
assert_text "$tmp_dir/search.html" "<link rel=\"canonical\" href=\"${site_origin}/docs\"" "the search page"

# Exercise both the fresh browser form and the session-backed named action.
# Anonymous reads deliberately do not create cookies or CSRF tokens. A fresh
# same-origin submission creates session state; subsequent submissions must
# carry its token. These routes must never use a build-time ISR form/token.
request "/docs/forms" --fail --silent --show-error --max-redirs 0 \
	--connect-timeout 10 --max-time 30 --cookie-jar "$tmp_dir/forms.cookies" \
	--dump-header "$tmp_dir/forms.html.headers" \
	"${base_url}/docs/forms" -o "$tmp_dir/forms.html"
assert_status "$tmp_dir/forms.html.headers" 200 "/docs/forms"
if grep -qi '^x-gosx-isr:' "$tmp_dir/forms.html.headers"; then
	echo "gosx docs smoke: interactive forms route was served from ISR" >&2
	exit 1
fi
if ! grep -q 'name="csrf_token" value="' "$tmp_dir/forms.html"; then
	echo "gosx docs smoke: interactive forms route did not render its CSRF control" >&2
	exit 1
fi
initial_token="$(sed -n 's/.*name="csrf_token" value="\([^"]*\)".*/\1/p' "$tmp_dir/forms.html" | sed -n '1p')"
request "cross-origin anonymous form" --silent --show-error --max-redirs 0 \
	--connect-timeout 10 --max-time 30 \
	--header "Origin: https://foreign.example" --header "Sec-Fetch-Site: cross-site" \
	--dump-header "$tmp_dir/forms-cross-origin.headers" \
	--data-urlencode "email=smoke@example.com" \
	"${base_url}/docs/forms/__actions/subscribe" -o "$tmp_dir/forms-cross-origin.html"
assert_status "$tmp_dir/forms-cross-origin.headers" 403 "cross-origin anonymous form"
request "same-origin first form submission" --fail --silent --show-error --max-redirs 0 \
	--connect-timeout 10 --max-time 30 \
	--cookie "$tmp_dir/forms.cookies" --cookie-jar "$tmp_dir/forms.cookies" \
	--header "Origin: ${base_url}" --header "Sec-Fetch-Site: same-origin" \
	--dump-header "$tmp_dir/forms-first-post.headers" \
	--data-urlencode "csrf_token=${initial_token}" --data-urlencode "email=smoke@example.com" \
	"${base_url}/docs/forms/__actions/subscribe" -o "$tmp_dir/forms-first-post.html"
assert_status "$tmp_dir/forms-first-post.headers" 303 "same-origin first form submission"
request "session-backed form" --fail --silent --show-error --max-redirs 0 \
	--connect-timeout 10 --max-time 30 --cookie "$tmp_dir/forms.cookies" \
	--dump-header "$tmp_dir/forms-session.headers" \
	"${base_url}/docs/forms" -o "$tmp_dir/forms-session.html"
assert_status "$tmp_dir/forms-session.headers" 200 "session-backed form"
assert_header "$tmp_dir/forms-session.headers" cache-control '.*private.*no-store' "session-backed form"
assert_text "$tmp_dir/forms-session.html" 'Subscribed!' "session-backed form"
csrf_token="$(sed -n 's/.*name="csrf_token" value="\([^"]*\)".*/\1/p' "$tmp_dir/forms-session.html" | sed -n '1p')"
if [ -z "$csrf_token" ]; then
	echo "gosx docs smoke: session-backed form did not render a CSRF token" >&2
	exit 1
fi
request "session-backed form with invalid token" --silent --show-error --max-redirs 0 \
	--connect-timeout 10 --max-time 30 --cookie "$tmp_dir/forms.cookies" \
	--header "Origin: ${base_url}" --header "Sec-Fetch-Site: same-origin" \
	--dump-header "$tmp_dir/forms-invalid-token.headers" \
	--data-urlencode "csrf_token=invalid-smoke-token" --data-urlencode "email=smoke@example.com" \
	"${base_url}/docs/forms/__actions/subscribe" -o "$tmp_dir/forms-invalid-token.html"
assert_status "$tmp_dir/forms-invalid-token.headers" 403 "session-backed form with invalid token"
request "form submission with a valid token" --fail --silent --show-error --location --max-redirs 3 \
	--connect-timeout 10 --max-time 30 \
	--cookie "$tmp_dir/forms.cookies" --cookie-jar "$tmp_dir/forms.cookies" \
	--header "Origin: ${base_url}" --header "Sec-Fetch-Site: same-origin" \
	--data-urlencode "csrf_token=${csrf_token}" \
	--data-urlencode "email=smoke@example.com" \
	"${base_url}/docs/forms/__actions/subscribe" -o "$tmp_dir/forms-result.html"
assert_text "$tmp_dir/forms-result.html" 'Subscribed!' "form result"

# The docs index is deliberately dynamic so a query is never replaced by the
# prerendered /docs artifact. Its slash form canonicalizes to the bare route,
# while ordinary prerendered guides are served through GoSX ISR at a
# directory-slash URL. This checks serving, not a state-changing revalidation.
assert_redirect "/docs/" 308 "/docs" "docs-slash"
assert_redirect "/docs/?q=webgpu" 308 "/docs?q=webgpu" "docs-slash-query"
assert_redirect "/docs/getting-started" 301 "/docs/getting-started/" "guide-isr"
assert_redirect "/docs/getting-started?q=smoke" 301 "/docs/getting-started/?q=smoke" "guide-isr-query"
assert_redirect "/demos" 301 "/demos/" "demos-isr"
if ! fetch_exact "/docs/getting-started/" "$tmp_dir/guide.html"; then
	echo "gosx docs smoke: trailing-slash ISR guide did not return HTTP 200" >&2
	exit 1
fi
if ! grep -Eqi '^x-gosx-isr:.*(HIT|STALE)' "$tmp_dir/guide.html.headers"; then
	echo "gosx docs smoke: /docs/getting-started/ x-gosx-isr header is $(awk -F ': *' 'tolower($1) == "x-gosx-isr" { gsub("\\r", "", $2); print $2 }' "$tmp_dir/guide.html.headers" | sed -n '1p'); expected HIT or STALE" >&2
	exit 1
fi
# A canonical link names the final served URL, not one that redirects. The
# slash-less guide URL redirects to /docs/getting-started/ (asserted above), so
# the canonical must include the slash.
expected_canonical="${site_origin}/docs/getting-started/"
actual_canonical="$(grep -o '<link rel="canonical" href="[^"]*"' "$tmp_dir/guide.html" | sed -n '1s/.*href="\([^"]*\)"/\1/p')"
if [ "$actual_canonical" != "$expected_canonical" ]; then
	echo "gosx docs smoke: /docs/getting-started/ canonical is ${actual_canonical:-missing}; expected ${expected_canonical}" >&2
	exit 1
fi

# Fetch the actual deploy bundle, not just its HTML. Hashed runtime paths come
# from the rendered document. The CSS compatibility URL resolves through the
# build manifest to its immutable hashed asset.
runtime_asset="$(grep -o 'gosx/assets/runtime/bootstrap-runtime\.[0-9a-f][0-9a-f]*\.js' "$tmp_dir/home.html" | sed -n '1p')"
if [ -z "$runtime_asset" ]; then
	echo "gosx docs smoke: rendered home page does not name the hashed bootstrap runtime" >&2
	exit 1
fi
# The Orrery declares a WASM runtime in its page manifest. Normalize its
# content-addressed path to the site root before fetching the actual binary.
if ! fetch_exact "/demos/orrery/" "$tmp_dir/orrery.html"; then
	echo "gosx docs smoke: /demos/orrery/ did not return HTTP 200" >&2
	exit 1
fi
wasm_ref="$(
	sed -n 's|.*<script id="gosx-manifest" type="application/json">\([^<]*\)</script>.*|\1|p' "$tmp_dir/orrery.html" |
		jq -r '.runtime.path // empty'
)"
wasm_asset="$(printf '%s\n' "$wasm_ref" |
	sed -En 's|^(\.\./)*/?(gosx/assets/runtime/gosx-runtime(-[a-z]+)?\.[0-9a-f]+\.wasm)$|/\2|p')"
if [ -z "$wasm_asset" ]; then
	echo "gosx docs smoke: /demos/orrery/ does not declare a hashed WASM runtime" >&2
	exit 1
fi
runtime_asset="/${runtime_asset#/}"

if ! fetch_exact "$runtime_asset" "$tmp_dir/runtime.js"; then
	echo "gosx docs smoke: hashed runtime JavaScript is unavailable: ${runtime_asset}" >&2
	exit 1
fi
if ! fetch_exact "$wasm_asset" "$tmp_dir/runtime.wasm"; then
	echo "gosx docs smoke: hashed WASM runtime is unavailable: ${wasm_asset}" >&2
	exit 1
fi
if ! fetch_exact "/gosx/css/layout.css?v=${actual_revision}" "$tmp_dir/layout.css"; then
	echo "gosx docs smoke: build-manifest CSS asset is unavailable" >&2
	exit 1
fi
if ! fetch_exact "/checkers-native-preview.png" "$tmp_dir/checkers.png"; then
	echo "gosx docs smoke: public image asset is unavailable" >&2
	exit 1
fi

image_attempt=0
image_ok=0
while [ "$image_attempt" -lt 5 ]; do
	image_attempt=$((image_attempt + 1))
	# This endpoint has its own bounded loop because an initial cache miss may
	# return a non-retriable HTTP status. Disable curl's inner retry here so the
	# two bounds cannot multiply into twenty requests.
	if fetch_exact "/_gosx/image?src=%2Fcheckers-native-preview.png&w=320&format=png" "$tmp_dir/checkers-320.png" 0; then
		image_ok=1
		break
	fi
	if [ "$image_attempt" -lt 5 ]; then
		sleep 2
	fi
done
if [ "$image_ok" -ne 1 ]; then
	echo "gosx docs smoke: optimized image endpoint did not produce a variant" >&2
	exit 1
fi

assert_header "$tmp_dir/runtime.js.headers" content-type '.*javascript' "runtime JavaScript"
assert_header "$tmp_dir/runtime.wasm.headers" content-type '.*application/wasm' "WASM runtime"
assert_header "$tmp_dir/layout.css.headers" content-type '.*text/css' "compiled CSS"
assert_header "$tmp_dir/checkers.png.headers" content-type '.*image/png' "public image"
assert_header "$tmp_dir/checkers-320.png.headers" content-type '.*image/png' "optimized image"
assert_header "$tmp_dir/runtime.js.headers" cache-control '.*immutable' "runtime JavaScript"
assert_header "$tmp_dir/runtime.wasm.headers" cache-control '.*immutable' "WASM runtime"
assert_header "$tmp_dir/layout.css.headers" cache-control '.*immutable' "compiled CSS"
# The file behind a resized image may change under the same URL, so browsers must
# ask again before they reuse it (server/image.go).
assert_header "$tmp_dir/checkers-320.png.headers" cache-control ' public, max-age=0, must-revalidate[[:space:]]*$' "optimized image"

assert_min_size "$tmp_dir/runtime.js" 10000 "runtime JavaScript"
assert_min_size "$tmp_dir/runtime.wasm" 100000 "WASM runtime"
assert_min_size "$tmp_dir/layout.css" 1000 "compiled CSS"
assert_min_size "$tmp_dir/checkers.png" 1000 "public image"
assert_min_size "$tmp_dir/checkers-320.png" 1000 "optimized image"

wasm_magic="$(od -An -tx1 -N4 "$tmp_dir/runtime.wasm" | tr -d ' \n')"
image_magic="$(od -An -tx1 -N8 "$tmp_dir/checkers.png" | tr -d ' \n')"
variant_magic="$(od -An -tx1 -N8 "$tmp_dir/checkers-320.png" | tr -d ' \n')"
if [ "$wasm_magic" != "0061736d" ] || [ "$image_magic" != "89504e470d0a1a0a" ] || [ "$variant_magic" != "89504e470d0a1a0a" ]; then
	echo "gosx docs smoke: runtime or image asset has an invalid file signature" >&2
	exit 1
fi

assert_text "$tmp_dir/sitemap.xml" "${site_origin}/docs/getting-started" "the sitemap"
assert_text "$tmp_dir/sitemap.xml" "${site_origin}/demos/playground" "the sitemap"
if grep -q '/test/' "$tmp_dir/sitemap.xml"; then
	echo "gosx docs smoke: sitemap exposes internal test routes" >&2
	exit 1
fi

sed -n 's:.*<loc>\([^<]*\)</loc>.*:\1:p' "$tmp_dir/sitemap.xml" >"$tmp_dir/routes.txt"
route_count=0
while IFS= read -r route_url; do
	case "$route_url" in
		"$site_origin"/*|"$site_origin") ;;
		*)
			echo "gosx docs smoke: sitemap contains foreign route ${route_url}" >&2
			exit 1
			;;
	esac
	route_count=$((route_count + 1))
	route_path="${route_url#"$site_origin"}"
	if [ -z "$route_path" ]; then
		route_path="/"
	fi
	request "$route_path" --fail --silent --show-error --location \
		--max-redirs 3 --connect-timeout 10 --max-time 45 \
		"${base_url}${route_path}" -o "$tmp_dir/route-${route_count}.html"
	assert_document "$tmp_dir/route-${route_count}.html" "$route_path"
done <"$tmp_dir/routes.txt"

if [ "$route_count" -lt 30 ]; then
	echo "gosx docs smoke: sitemap crawl covered only ${route_count} routes" >&2
	exit 1
fi

printf '%s\n' "gosx docs smoke: ${actual_framework_version} ${actual_revision} (${actual_built_at}), bundle assets, search, ISR, and ${route_count} public routes are live at ${base_url}"
