# GoSX Studio

Run `gosx dev .` in your project, then [open Studio on port 3000](http://localhost:3000/gosx/dev/studio). If you use a different address, append `/gosx/dev/studio` to that address.

## Connect to a project surface

1. Open the Studio URL in a browser.
2. Select **Open project**. Enter or choose a scene route on the same dev-server origin. Do not enter the Studio route itself.
3. Open a route that exposes a Scene3D surface through the project debug API. Wait for the scene to connect. If it does not, check that the project route loads and exposes that API.
4. If the scene has multiple surfaces, choose one from the surface selector. Click an object in **Hierarchy** to select it.
5. Edit available fields in **Inspector**. Numeric transform, material, and light controls appear when the selected surface exposes those values. Changes are sent to the connected surface as they are made. Use **Save** to write supported literal edits back to source.

Source saving supports `.go` and `.gsx` files and literal vector, number, string, and boolean values. Binary scene files and non-literal source expressions cannot be edited this way. A save can fail when a target is missing, ambiguous, changed since it was read, or not a supported literal. Read the message in the status area and resolve the source issue before retrying.

## Local preview

With no connected scene, Studio opens a local material study. The preview runs in the browser. Select **Material** to open the material graph and shader playground. Add graph nodes, choose the graph output, connect node inputs, and edit constant RGB values. The graph rejects invalid connections and deletion of nodes that are still used. Use **Run** to compile the graph for the shader preview. **GLSL** switches the displayed shader language. Graph compilation is also submitted to the dev server at `/gosx/dev/studio/material` and returns GLSL and WGSL. Invalid graphs or shader compilation problems are shown as errors.

## View, timeline, and controls

The **Scene**, **Material**, and **Frame** workspace buttons switch the main views. In the local viewport, drag to orbit, scroll to zoom, use **F** to frame the selection, and use the grid and shading controls to change the display. Available shading views differ between a local preview and a connected scene. Physics view shows available spatial debug data. It can report that a scene exposes no spatial debug geometry.

The timeline seeks through the local material preview or a connected scene that supports seeking. Timeline keys are quantized to 60 Hz. In the local study, the timeline includes a rotation track. Recording field values or changing tracks updates the timeline. Playback and track controls are in the timeline panel.

## Assets

Choose **Woven leather** in the local asset list to try a sample on the current mesh. Studio loads the texture on demand and sets a white tint, low metallic response and medium roughness. Use **Clear texture** in the material inspector to remove the image. The preview texture stays local to the browser.

The **Assets** panel lists project assets read from the dev server project directory. Use its refresh button to rescan. The server limits this list to 10,000 assets and can mark a result as truncated.

**Import assets** reads files in the browser for local preview. The picker advertises GLB, PLY, SPLAT, PNG, JPG, JPEG, WebP, and JSON, but only supported file contents can be imported. The preview validates GLB version 2, PLY headers, binary SPLAT records, and image signatures. GLB, PLY, SPLAT, PNG, JPEG, and WebP content are supported. JSON and glTF files are not accepted by this local importer. Imported files are kept in browser memory, with a combined 128 MiB byte budget. Imports do not upload or save those files to the project. A local point-cloud edit can be exported as PLY.

## History, persistence, and export

Use **Undo** or **Redo**, or Ctrl+Z and Ctrl+Shift+Z, for recorded Studio edits. History is bounded to 200 entries. The save button writes supported source edits through the dev server endpoint. A local session patch is stored in browser local storage for its project and scene key and is restored when that scene is opened in the same browser. To update the project files, choose the source destination when saving.

**Export** offers a patch or preview bundle download. These downloads do not write the bundle into the project. For point edits, **Export preview as PLY** downloads the current point preview.

## Frame inspection and errors

Choose **Frame** to inspect frame telemetry. The panel displays only measurements reported by the connected scene or the local renderer, including frame history, reported pass costs, counters, resource sizes, and render graph edges when available. Missing measurements are shown as unavailable. It is not a promise of complete GPU profiling.

Studio displays connection, import, validation, source-save, and shader errors in its status area or next to the relevant panel. Check that the dev server is reachable and the selected project route is on the same origin. Source conflicts require checking the current file because Studio will not silently overwrite a changed literal.
