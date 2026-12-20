# Ship Draco and Basis glTF assets

```js
// Run before loading any scene models, in the page bootstrap.
globalThis.__gosx_scene3d_gltf_codecs = {
  baseURL: "/codecs/",
  nonce: document.querySelector('script[nonce]')?.nonce,
};
```

This opts the asynchronous glTF loader into `KHR_draco_mesh_compression` and
`KHR_texture_basisu`. Without configuration Draco can load only when ordinary
uncompressed accessors are also present and the extension is optional. Required
Basis textures fail without a decoder. Install the config before a model load,
not after a failed decode.

## Install decoder files

Use decoder distributions matching the upstream codec packages and serve these
files together from the configured directory:

- `draco_wasm_wrapper.js` and `draco_decoder.wasm`
- `basis_transcoder.js` and `basis_transcoder.wasm`

The exact wasm filenames referenced by the scripts must remain alongside them.
The loader resolves those secondary requests using the decoder module's
`locateFile` callback. Keep the URL same-origin with the GoSX page. Do not let
gltf data choose executable scripts or decoder paths.

`baseURL` is the directory URL, not a script filename. The loader adds a
trailing slash and loads scripts on demand. Use a page-relative path as above
or an absolute same-origin URL. Cross-origin decoder directories are rejected.
The equivalent true global option is `globalThis.__gosx_scene3d_gltf_codecs`,
with `baseURL`, optional CSP `nonce`, and optional `draco` or `basis` module
factory functions. Factories are called with no arguments and return the
initialized module promise or module. When a factory for a codec is supplied,
that codec's script files are not fetched.

## Serve securely

Allow the decoder script and WASM paths under the site's same-origin
`script-src` and `connect-src` CSP rules. Inline script permission is not
needed for these external scripts. If the policy requires a nonce for script
elements, supply the active script nonce through `nonce` as shown. Serve
`.js` as JavaScript and `.wasm` as `application/wasm`. Confirm the hosting layer
returns the file itself rather than an HTML fallback for either extension.

Use `gosx assets build` for standard GoSX exports. That build does not emit
Draco or `KHR_texture_basisu`, so these codecs are for glTF assets produced by
other tooling. The client decodes Draco primitives before normal geometry
loading. Basis KTX2 is transcoded into device-supported GPU block formats (BC7, ASTC 4×4, or ETC2 RGBA) with mip chains and uploaded directly by both the WebGPU and WebGL2 renderers; the original KTX2 container bytes are never passed through to a GPU. When compressed upload is unsupported by the device or fails validation/upload, the renderer falls back once to an RGBA PNG transcoded from level zero (pending fallback object URLs are revoked on disposal). Staged WebGPU KTX2 mip streaming supports device-enabled BC7, ASTC 4×4, and ETC2 RGBA formats.

## Lifetime and limitations

Decoder initialization is cached per configuration object and shared by
concurrent model loads. Initialization failure is removed from the cache so a
later attempt can retry. Keep the global configuration object stable for the
page lifetime. Replacing it creates another module cache and does not unload
the prior module. Codec work is synchronous once decoding starts, so aborting a
model load cannot interrupt an active codec call. Model cancellation does not
cancel shared module initialization.

Draco decoding supports triangle primitives and is bounded to 256 MiB of
codec-decoded data. Basis accepts single-layer, single-face KTX2 images. It
transcodes block payloads and full mip chains for WebGPU and WebGL2 upload
(BC7, ASTC 4×4, ETC2 RGBA), and lazily transcodes level zero to a single RGBA
PNG fallback when a compressed GPU target is unavailable or upload fails. An
authored portable PNG/JPEG image remains the ordinary fallback when present.
Without one, fallback requires the configured Basis decoder; a missing decoder
cannot render a KTX2-only texture, and unsupported layers/faces or an invalid
source cannot produce a fallback. The loader retains its ordinary non-codec
behavior when assets do not use these extensions.

## Troubleshooting

- `Missing draco decoder` or `Missing basis decoder` means configuration was
  absent when the model loaded or the required decoder directory was not set.
- A script load error usually means a bad `baseURL`, CSP rejection, or a
  missing `*_wrapper.js` or `basis_transcoder.js` response.
- WASM compile or fetch errors usually mean a missing companion file, blocked
  `connect-src`, or a wrong MIME type. Check the browser network and console.
- A same-origin error means the configured decoder URL resolves to another
  origin. Host the scripts and WASM with the application.
- An error that names `KHR_texture_basisu` without a configured decoder means
  the required asset has no usable ordinary fallback. Configure codecs or
  export a portable PNG/JPEG fallback (or remove the required extension).
- Draco errors about triangle primitives indicate unsupported point or line
  data. Re-export those primitives without Draco compression.
- Invalid Basis KTX2 errors indicate unsupported layers or faces, bad file
  bytes, or a transcoder distribution incompatible with the asset.
