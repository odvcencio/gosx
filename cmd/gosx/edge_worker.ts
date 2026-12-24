// The worker that `gosx build` writes to dist/edge/worker.js. It serves static
// files from the ASSETS binding and sends every other request to GOSX_ORIGIN.
// edge_bundle.go embeds the built file and replaces the two __GOSX_ names below
// with JSON.

/** One exported page. */
interface StaticRoute { path: string; file: string; revalidateSeconds?: number }
interface EdgeEnv { ASSETS?: { fetch(request: Request): Promise<Response> }; GOSX_ORIGIN?: string; ORIGIN?: string }

declare global {
  // Workers only: "manual" says that the body already has its Content-Encoding.
  interface ResponseInit { encodeBody?: "automatic" | "manual" }
}

declare const __GOSX_STATIC_ROUTES__: StaticRoute[];
/** Maps a hashed runtime file, without its hash, to the file to serve instead. */
declare const __GOSX_RUNTIME_FALLBACKS__: Record<string, string>;

const GOSX_STATIC_ROUTES = new Map(__GOSX_STATIC_ROUTES__.map((route) => [normalizePath(route.path), route] as const));
const GOSX_STATIC_PREFIXES = ["/assets/", "/gosx/"];
const GOSX_RUNTIME_FALLBACKS = new Map(Object.entries(__GOSX_RUNTIME_FALLBACKS__));

function normalizePath(pathname: string) {
  if (!pathname) return "/";
  if (!pathname.startsWith("/")) pathname = "/" + pathname;
  if (pathname.length > 1 && pathname.endsWith("/")) pathname = pathname.slice(0, -1);
  return pathname || "/";
}

function isStaticAsset(pathname: string) {
  return GOSX_STATIC_PREFIXES.some((prefix) => pathname.startsWith(prefix)) || /\.[a-z0-9]+$/i.test(pathname);
}

function acceptsEncoding(header: string | null, encoding: string) {
  let wildcard = encoding === "identity";
  for (const part of (header || "").split(",")) {
    const [name, ...params] = part.split(";");
    const token = name.trim().toLowerCase();
    if (token !== encoding && token !== "*") continue;
    let allowed = true;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key.trim().toLowerCase() !== "q") continue;
      const q = Number(value);
      allowed = Number.isFinite(q) && q > 0 && q <= 1;
    }
    if (token === encoding) return allowed;
    wildcard = allowed;
  }
  return wildcard;
}

function varyAcceptEncoding(headers: Headers) {
  const tokens = (headers.get("Vary") || "").split(",").map((value) => value.trim().toLowerCase());
  if (!tokens.includes("*") && !tokens.includes("accept-encoding")) headers.append("Vary", "Accept-Encoding");
}

function isEncodedSidecar(response: Response, encoding: string) {
  if (!response || response.status !== 200) return false;
  const declaredEncoding = response.headers.get("Content-Encoding");
  if (declaredEncoding !== null) return declaredEncoding === encoding;
  // Asset routing can return an HTML SPA fallback with status 200.
  // Unencoded sidecars must have a binary compression media type.
  const type = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  return type === "application/octet-stream" || (encoding === "br"
    ? ["application/brotli", "application/x-brotli"].includes(type)
    : ["application/gzip", "application/x-gzip"].includes(type));
}

async function fetchStatic(request: Request, assetPath: string, env: EdgeEnv | undefined) {
  if (!env || !env.ASSETS || typeof env.ASSETS.fetch !== "function") return null;
  const url = new URL(request.url);
  url.pathname = assetPath;
  const sourceRequest = new Request(url.toString(), request);
  sourceRequest.headers.set("Accept-Encoding", "identity");
  const response = await env.ASSETS.fetch(sourceRequest);
  if (!response) return null;
  const headers = new Headers(response.headers);
  varyAcceptEncoding(headers);
  const identity = async () => {
    if (response.status === 200 && request.method === "GET" && !acceptsEncoding(accept, headers.get("Content-Encoding") || "identity")) {
      if (response.body) await response.body.cancel();
      headers.delete("Content-Length"); headers.delete("Content-Encoding");
      return new Response(null, {status: 406, headers, encodeBody: "manual"});
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers, encodeBody: "manual" });
  };
  const accept = request.headers.get("Accept-Encoding");
  if (response.status === 304 && (acceptsEncoding(accept, "br") || acceptsEncoding(accept, "gzip"))) {
    const etag = headers.get("ETag");
    if (etag && !etag.startsWith("W/")) headers.set("ETag", "W/" + etag);
  }
  const length = headers.get("Content-Length");
  if (request.method !== "GET" || request.headers.has("Range") ||
      (request.headers.get("Upgrade") || "").toLowerCase() === "websocket" ||
      response.status !== 200 || headers.has("Content-Encoding") ||
      (acceptsEncoding(accept, "identity") && length !== null && Number(length) < 1024)) return identity();
  for (const [encoding, suffix] of [["br", ".br"], ["gzip", ".gz"]]) {
    if (!acceptsEncoding(accept, encoding)) continue;
    const variantURL = new URL(url);
    variantURL.pathname += suffix;
    const variantRequest = new Request(variantURL.toString(), sourceRequest);
    for (const name of ["If-None-Match", "If-Modified-Since", "If-Match", "If-Unmodified-Since"]) variantRequest.headers.delete(name);
    const variant = await env.ASSETS.fetch(variantRequest);
    if (!isEncodedSidecar(variant, encoding)) {
      if (variant && variant.body) await variant.body.cancel();
      continue;
    }
    headers.set("Content-Encoding", encoding);
    headers.delete("Content-Length");
    if (variant.headers.has("Content-Length")) headers.set("Content-Length", variant.headers.get("Content-Length")!);
    const etag = headers.get("ETag");
    if (etag && !etag.startsWith("W/")) headers.set("ETag", "W/" + etag);
    if (response.body) await response.body.cancel();
    return new Response(variant.body, { status: 200, headers, encodeBody: "manual" });
  }
  return identity();
}

function sharedPageResponse(response: Response, route: StaticRoute | null) {
  const headers = new Headers(response.headers);
  if (headers.has("Set-Cookie") || /(?:^|,)\s*(private|no-store|no-cache)\b/i.test(headers.get("Cache-Control") || "")) return null;
  const seconds = route && route.revalidateSeconds;
  headers.set("Cache-Control", seconds! > 0 ? "public, max-age=0, stale-while-revalidate=" + seconds : "public, max-age=0, must-revalidate");
  const vary = new Set((headers.get("Vary") || "").split(",").map((field) => field.trim()).filter(Boolean));
  vary.add("Cookie");
  vary.add("Authorization");
  headers.set("Vary", Array.from(vary).join(", "));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers, encodeBody: "manual" });
}

function edgeProxyRequest(request: Request, origin: string) {
  const url = new URL(request.url);
  const upstream = new URL(origin);
  upstream.pathname = url.pathname;
  upstream.search = url.search;
  const init: RequestInit & { headers: Headers } = {
    method: request.method,
    headers: new Headers(request.headers),
    redirect: "manual",
  };
  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body;
  }
  init.headers.set("x-gosx-edge", "1");
  return new Request(upstream.toString(), init);
}

export default {
  async fetch(request: Request, env?: EdgeEnv) {
    const url = new URL(request.url);
    const pathname = normalizePath(url.pathname);
    const hasState = request.headers.has("Cookie") || request.headers.has("Authorization");

    if (request.method === "GET" || request.method === "HEAD") {
      const routeAsset = GOSX_STATIC_ROUTES.get(pathname);
      if (routeAsset && !hasState) {
        const response = await fetchStatic(request, "/" + routeAsset.file, env);
        if (response) {
          const page = sharedPageResponse(response, routeAsset);
          if (page) return page;
        }
      }
      if (!routeAsset && isStaticAsset(pathname) && (!hasState || !/\.html$/i.test(pathname))) {
        let response = await fetchStatic(request, url.pathname, env);
        const fallback = /\.[0-9a-f]{64}\.js$/i.test(url.pathname) && GOSX_RUNTIME_FALLBACKS.get(url.pathname.replace(/\.[0-9a-f]{64}\.js$/i, ".js"));
        if (response && response.status === 404 && fallback && fallback !== url.pathname) {
          if (response.body) await response.body.cancel();
          response = await fetchStatic(request, fallback, env);
          if (response) {
            const headers = new Headers(response.headers);
            headers.set("Cache-Control", "no-cache");
            response = new Response(response.body, {status: response.status, statusText: response.statusText, headers, encodeBody: "manual"});
          }
        }
        if (response) {
          const asset = /\.html$/i.test(pathname) ? sharedPageResponse(response, null) : response;
          if (asset) return asset;
        }
      }
    }

    const origin = (env && (env.GOSX_ORIGIN || env.ORIGIN)) || "";
    if (!origin) {
      return new Response("Missing GOSX_ORIGIN for GoSX edge fallback.", { status: 502 });
    }
    return fetch(edgeProxyRequest(request, origin));
  },
};
