//go:build e2e

// Several WebGL2 shader variants are made at run time by searching the
// renderer's shader text and inserting code. The bundle build shortens that
// text, so a search can match in the sources and fail in the bundles apps load.
// These tests mount small scenes from the split bundles and check that every
// program links and that the variant's program is the one that draws. They need
// no GPU: without one, Chrome uses SwiftShader.
package e2e

import (
	"bytes"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"m31labs.dev/gosx/runtimetest"
	"m31labs.dev/gosx/scene"
)

// webGLProgramRecorder records every WebGL2 program a page links: its shader
// text, its errors, the samplers its fragment stage uses and its draw calls. It
// reports 16 texture units, the number WebGL2 guarantees, because a device with
// more would hide a program that needs too many.
const webGLProgramRecorder = `(() => {
  const gl2 = WebGL2RenderingContext.prototype, UNITS = 16;
  const text = new WeakMap(), attached = new WeakMap(), current = new WeakMap(), programs = new Map(), failures = [];
  const after = (name, record) => {
    const original = gl2[name];
    gl2[name] = function(...args) { const result = original.apply(this, args); record(this, args); return result; };
  };
  const getParameter = gl2.getParameter;
  gl2.getParameter = function(name) { const value = getParameter.call(this, name); return name === this.MAX_TEXTURE_IMAGE_UNITS ? Math.min(value, UNITS) : value; };
  after('shaderSource', (gl, [shader, source]) => text.set(shader, source));
  after('compileShader', (gl, [shader]) => {
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) failures.push('compile: ' + gl.getShaderInfoLog(shader));
  });
  after('attachShader', (gl, [program, shader]) => attached.set(program, [...(attached.get(program) || []), text.get(shader) || '']));
  after('linkProgram', (gl, [program]) => {
    const sources = attached.get(program) || [];
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) { failures.push('link: ' + gl.getProgramInfoLog(program)); return; }
    const fragment = sources.find(source => !source.includes('gl_Position')) || '';
    let samplers = 0;
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
      const uniform = gl.getActiveUniform(program, i), name = uniform.name.replace(/\[.*/, '');
      if (new RegExp('uniform (?:(?:lowp|mediump|highp) )?[iu]?sampler\\w+ [^;]*\\b' + name + '\\b').test(fragment)) samplers += uniform.size;
    }
    if (samplers > UNITS) failures.push('link: the fragment stage uses ' + samplers + ' samplers, WebGL2 guarantees ' + UNITS);
    programs.set(program, { source: sources.join('\n'), samplers, draws: 0 });
  });
  after('useProgram', (gl, [program]) => current.set(gl, program));
  for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
    after(name, gl => { const record = programs.get(current.get(gl)); if (record) record.draws++; });
  }
  window.webGLProgramReport = marker => {
    const matches = [...programs.values()].filter(record => record.source.includes(marker));
    return { Programs: programs.size, Matches: matches.length, Draws: matches.reduce((sum, record) => sum + record.draws, 0),
      Samplers: Math.max(0, ...matches.map(record => record.samplers)), Failures: failures };
  };
})();`

type webGLProgramReport struct {
	Programs, Matches, Draws, Samplers int
	Failures                           []string
}

// splitScenePage mounts one scene from the split runtime and Scene3D bundles.
func splitScenePage(t *testing.T, width, height int, props scene.Props) string {
	t.Helper()
	payload, err := json.Marshal(props)
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf(`<!doctype html><html><body style="margin:0;background:#000"><div id="scene" style="width:%dpx;height:%dpx"></div>
<script src="/gosx/host-compat.js"></script>
<script src="/gosx/bootstrap-runtime.js"></script>
<script data-gosx-script="feature-scene3d"%s src="/gosx/bootstrap-feature-scene3d.js"></script>
<script>(async()=>{await window.__gosx_engine_factories.GoSXScene3D({mount:document.getElementById('scene'),emit(){},props:%s});window.mounted=true;})().catch(error=>{window.mountError=String(error&&error.stack||error);})</script></body></html>`,
		width, height, scene3DChunkAttrs(t, payload), payload)
}

const shippedWebGLWidth, shippedWebGLHeight = 320, 200

// shippedWebGLPage mounts props on WebGL2 from the split bundles and records
// the programs it links. It serves quad as /quad.glb.
func shippedWebGLPage(t *testing.T, props scene.Props, quad uv1Fixture) *browserPage {
	t.Helper()
	const width, height = shippedWebGLWidth, shippedWebGLHeight
	props.Width, props.Height, props.MaxDevicePixelRatio, props.MSAASamples = width, height, 1, 1
	props.Responsive, props.ForceWebGL, props.RequireWebGL = scene.Bool(false), scene.Bool(true), scene.Bool(true)
	page := splitScenePage(t, width, height, props)
	files := http.StripPrefix("/gosx/", http.FileServer(http.Dir(filepath.Join(runtimetest.Root(t), "static", "gosx"))))
	server := httptest.NewServer(withHostCompat(t, e2eRepoRoot(t), func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = w.Write([]byte(page))
		case r.URL.Path == "/quad.glb":
			w.Header().Set("Content-Type", "model/gltf-binary")
			_, _ = w.Write(uv1GLB(t, quad))
		case r.URL.Path == "/tex/rock.png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(terrainTestTexture(3, color.NRGBA{120, 112, 104, 255}, 1.1))
		case strings.HasPrefix(r.URL.Path, "/gosx/"):
			files.ServeHTTP(w, r)
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)
	url := server.URL
	if e2eWindowsRelay() {
		url = e2eExposeToWindows(t, server.URL)
	}
	browser := newBrowserPage(t, e2eChromePath(t), webGLFlags(), width+40, height+40, webGLProgramRecorder, 120*time.Second)
	browser.navigate(t, url+"/")
	return browser
}

// waitForWebGLProgram waits until a program whose source contains marker has
// drawn. It fails on any shader that does not compile or link.
func waitForWebGLProgram(t *testing.T, browser *browserPage, marker string) webGLProgramReport {
	t.Helper()
	quoted, _ := json.Marshal(marker)
	call := `window.webGLProgramReport(` + string(quoted) + `)`
	browser.pollFor(`(() => { const r = `+call+`; return !!window.mountError || r.Failures.length > 0 || r.Draws > 0; })()`, 75*time.Second)
	var report webGLProgramReport
	var mountError string
	browser.eval(t, call, &report)
	browser.eval(t, `window.mountError || ""`, &mountError)
	if mountError != "" || len(report.Failures) > 0 {
		t.Fatalf("mount error %q, shader failures:\n%s", mountError, strings.Join(report.Failures, "\n"))
	}
	if report.Draws == 0 {
		var attributes string
		browser.eval(t, `Array.from(document.getElementById("scene").attributes).map(a => a.name + "=" + a.value).join(" ")`, &attributes)
		t.Fatalf("no draw used a program with %q (%d of %d linked programs contain it)\npage errors: %v\nmount: %s\nrequests: %s\n%s",
			marker, report.Matches, report.Programs, browser.PageErrors(), attributes, strings.Join(browser.Requests(), " "), browser.Console())
	}
	return report
}

func TestShippedWebGLShaderVariantsLinkAndDraw(t *testing.T) {
	red, green := color.RGBA{255, 0, 0, 255}, color.RGBA{0, 255, 0, 255}
	box := scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 2, Height: 2, Depth: 2}, Material: scene.StandardMaterial{Color: "#c8bcb0", Roughness: 0.5}}
	camera := scene.PerspectiveCamera{Position: scene.Vector3{Z: 6}, FOV: 50, Near: 0.1, Far: 40}
	crowd := crowdFigureProps("webgl", crowdFigureCase{scene.CrowdFigurePerson, 0.25}, 0.1)
	crowd.Camera = crowdFigureViews[0].camera
	quad := scene.Props{Camera: camera, Background: "#000000", Environment: scene.Environment{AmbientColor: "#ffffff", AmbientIntensity: 1},
		Graph: scene.NewGraph(scene.Model{ID: "quad", Src: "/quad.glb"})}

	for _, tc := range []struct {
		name string
		// marker is text that only the variant's program contains.
		marker string
		props  scene.Props
		glb    uv1Fixture
	}{
		{name: "standard", marker: "u_transmissionScene", props: scene.Props{Camera: camera, Graph: scene.NewGraph(box, scene.PointLight{ID: "light", Intensity: 2, Range: 6, Position: scene.Vector3{Z: 2.5}})}},
		{name: "many-lights", marker: "sceneClusterLightCount(clusterId)", props: manyLightsProps(scene.PointLight{ID: "ninth", Intensity: 2, Range: 6, Position: scene.Vector3{Z: 2.5}})},
		{name: "terrain", marker: "uniform vec4 u_terrain[36];", props: terrainTestProps(shippedWebGLWidth, shippedWebGLHeight, true, false, scene.Vector3{X: -150, Y: 70, Z: 210})},
		{name: "crowd-shade", marker: "float shadeV = u_crowd[4].z;", props: crowd},
		{name: "second-uv-occlusion", marker: "texture(u_occlusionMap, u_occlusionUV1 ? v_uv1", props: quad, glb: uv1Fixture{kind: "occlusion", texCoord: 1, left: red, right: green}},
		{name: "second-uv-emissive", marker: "texture(u_emissiveMap, u_emissiveUV1 ? v_uv1", props: quad, glb: uv1Fixture{kind: "emissive", texCoord: 1, left: red, right: green}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			report := waitForWebGLProgram(t, shippedWebGLPage(t, tc.props, tc.glb), tc.marker)
			t.Logf("%d draws, %d fragment samplers, %d programs linked", report.Draws, report.Samplers, report.Programs)
		})
	}
}

// manyLightsProps is a box on a floor under eight lights of every kind the
// many-lights program takes, with different falloffs, plus extra.
func manyLightsProps(extra ...scene.Node) scene.Props {
	nodes := []scene.Node{
		scene.Mesh{ID: "floor", Geometry: scene.BoxGeometry{Width: 9, Height: 0.2, Depth: 9}, Position: scene.Vector3{Y: -1.1}, Material: scene.StandardMaterial{Color: "#b8b8b8", Roughness: 0.8}},
		scene.Mesh{ID: "box", Geometry: scene.BoxGeometry{Width: 1.6, Height: 1.6, Depth: 1.6}, Material: scene.StandardMaterial{Color: "#c8bcb0", Roughness: 0.35, Metalness: 0.3}},
		scene.DirectionalLight{ID: "sun", Color: "#fff1dd", Intensity: 0.35, Direction: scene.Vector3{X: -0.4, Y: -1, Z: -0.3}},
		scene.SpotLight{ID: "spot", Color: "#9fd0ff", Intensity: 5, Position: scene.Vector3{X: 2.5, Y: 3, Z: 2}, Direction: scene.Vector3{X: -0.6, Y: -1, Z: -0.5}, Angle: 0.6, Penumbra: 0.4, Range: 12, Decay: 1},
	}
	for i := range 6 {
		point := scene.PointLight{ID: fmt.Sprintf("point-%d", i), Color: []string{"#ff9a70", "#8fff9c", "#8aa4ff"}[i%3], Intensity: 0.9, Range: 7, Decay: 1 + float64(i%3)*0.75,
			Position: scene.Vector3{X: float64(i%3)*2.2 - 2.2, Y: 0.4 + float64(i/3), Z: 2.2 - float64(i/3)*3.4}}
		if i == 0 {
			point.Range = 0 // Without a range only the decay dims the light.
		}
		nodes = append(nodes, point)
	}
	return scene.Props{Camera: scene.PerspectiveCamera{Position: scene.Vector3{Y: 2.2, Z: 6}, Rotation: scene.Euler{X: -0.32}, FOV: 50, Near: 0.1, Far: 40},
		Background: "#000000", AutoRotate: scene.Bool(false), Graph: scene.NewGraph(append(nodes, extra...)...)}
}

// settledWebGLShot mounts props on WebGL2 and returns the picture once a
// program that contains marker has drawn and two pictures in a row are equal.
func settledWebGLShot(t *testing.T, name, marker string, props scene.Props) image.Image {
	t.Helper()
	browser := shippedWebGLPage(t, props, uv1Fixture{})
	report := waitForWebGLProgram(t, browser, marker)
	var previous image.Image
	for range 20 {
		time.Sleep(250 * time.Millisecond)
		raw := browser.screenshotElement(t, "#scene canvas")
		current, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatal(err)
		}
		middle := current.Bounds().Dx() / 2
		if previous != nil && differingPixels(previous, current, 0) == 0 && pixel8(current, middle, current.Bounds().Dy()/2) != [3]int{} {
			if out := os.Getenv("GOSX_MANY_LIGHTS_OUT"); out != "" {
				_ = os.WriteFile(filepath.Join(out, name+".png"), raw, 0o644)
			}
			t.Logf("%s: %d draws from %d matching programs", name, report.Draws, report.Matches)
			return current
		}
		previous = current
	}
	t.Fatalf("%s: the picture never settled", name)
	return nil
}

// More than eight lights switch WebGL2 to a program that reads the lights from
// a texture. A black ninth light adds nothing, so it must not change the
// picture; a lit one must.
func TestWebGLManyLightsMatchTheEightLightProgram(t *testing.T) {
	const manyLights = "sceneClusterLightCount(clusterId)"
	shot := func(name, marker string, props scene.Props) image.Image {
		return settledWebGLShot(t, name, marker, props)
	}
	light := func(color string) scene.Node {
		return scene.PointLight{ID: "ninth", Color: color, Intensity: 3, Range: 9, Position: scene.Vector3{X: -1.5, Y: 2.5, Z: 2.5}}
	}
	eight := shot("eight", "u_transmissionScene", manyLightsProps())
	dark := shot("nine-dark", manyLights, manyLightsProps(light("#000000")))
	lit := shot("nine-lit", manyLights, manyLightsProps(light("#ffffff")))
	changed, brighter := differingPixels(eight, dark, 2), differingPixels(eight, lit, 8)
	t.Logf("a black ninth light changes %d pixels by more than 2/255; a white one changes %d by more than 8/255", changed, brighter)
	if changed > 20 {
		t.Errorf("the many-lights program draws eight lights differently: %d pixels changed", changed)
	}
	if brighter < 2000 {
		t.Errorf("the ninth light reached only %d pixels", brighter)
	}
}

// Shadows find their light by its place in the scene's list, so the many-lights
// program must keep that order. A black light in front moves every caster one
// place on, the last one past the eighth, and must not change the picture.
func TestWebGLManyLightsKeepTheirShadows(t *testing.T) {
	const manyLights = "sceneClusterLightCount(clusterId)"
	props := func(shadows bool, first ...scene.Node) scene.Props {
		props := manyLightsProps()
		for i, node := range props.Graph.Nodes {
			switch node := node.(type) {
			case scene.Mesh:
				node.CastShadow, node.ReceiveShadow = true, true
				props.Graph.Nodes[i] = node
			case scene.DirectionalLight:
				node.CastShadow, node.Intensity = shadows, 1.5
				props.Graph.Nodes[i] = node
			case scene.SpotLight:
				node.CastShadow = shadows
				props.Graph.Nodes[i] = node
			case scene.PointLight:
				if node.ID == "point-5" {
					node.CastShadow, node.Intensity = shadows, 6
					props.Graph.Nodes[i] = node
				}
			}
		}
		props.Graph.Nodes = append(first, props.Graph.Nodes...)
		return props
	}
	plain := settledWebGLShot(t, "no-shadows", "u_transmissionScene", props(false))
	eight := settledWebGLShot(t, "shadows-eight", "u_transmissionScene", props(true))
	nine := settledWebGLShot(t, "shadows-nine", manyLights, props(true, scene.PointLight{ID: "black", Color: "#000000", Intensity: 3, Range: 9}))
	if shadowed := differingPixels(plain, eight, 8); shadowed < 2000 {
		t.Errorf("the shadows reached only %d pixels", shadowed)
	}
	if changed := differingPixels(eight, nine, 2); changed > 20 {
		t.Errorf("a black light changed the shadows in %d pixels", changed)
	}
}
