//go:build e2e

package e2e

import (
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
)

// A page lists the addresses of the chunks its scene uses. A page that leaves
// one out still works, through the chunk index, but starts slower and nothing
// else would tell. These docs pages mount scenes that between them use most
// kinds of chunk; none may fetch the index while starting.
var sceneStartupPages = []string{
	"/demos/beacon", // controls, input, walk, vessel, models, post effects
	"/demos/showcase/archipelago",
	"/demos/showcase/configurator?pt=1",
	"/demos/water",
	"/demos/splat-lab",
	"/demos/html-surface",
	"/demos/eulerian",
	"/demos/scene3d",
	"/test/motion-m2", // a focusable node is its only input
}

func TestScene3DPagesDoNotFetchTheChunkIndexAtStartup(t *testing.T) {
	app := startProductionDocsApp(t)
	pages := sceneStartupPages
	if only := os.Getenv("GOSX_E2E_SCENE_PAGES"); only != "" {
		pages = strings.Fields(only)
	}
	for _, backend := range []string{"webgpu", "webgl"} {
		for _, path := range pages {
			t.Run(backend+path, func(t *testing.T) {
				init := `performance.setResourceTimingBufferSize(4000);`
				if backend == "webgl" {
					// The flags alone leave WebGPU on where there is a GPU.
					init += `Object.defineProperty(Navigator.prototype,'gpu',{get:()=>undefined});`
				}
				browser := renderUpgradeBrowser(t, backend, 1200, 800, init)
				browser.navigate(t, app.baseURL+path)
				var report string
				browser.eval(t, `(async()=>{
  const wait=ms=>new Promise(r=>setTimeout(r,ms));
  const tag=()=>document.querySelector('script[data-gosx-script="feature-scene3d"]')||document.querySelector('script[data-gosx-script="bootstrap"][data-gosx-scene3d-chunks-url]');
  if(!tag()) return JSON.stringify({scene:false});
  let mounted=false;
  for(let i=0;i<300&&!mounted;i++){
    mounted=!!document.querySelector('[data-gosx-scene3d-mounted="true"],[data-gosx-scene3d-renderer]');
    if(!mounted){ if(i%20===10) for(const el of document.querySelectorAll('[data-gosx-engine="GoSXScene3D"],[data-gosx-scene3d]')) el.scrollIntoView(); await wait(100); }
  }
  await wait(5000);
  const addresses=a=>{ if(a.name!=='data-gosx-scene3d-files-url') return [a.value]; const [start,...files]=a.value.split(','); return files.map(file=>start+file); };
  const listed=new Set(Array.from(tag().attributes).filter(a=>/^data-gosx-scene3d-.*-url$/.test(a.name)).flatMap(addresses).map(address=>new URL(address,location.href).pathname));
  const fetched=performance.getEntriesByType('resource').map(e=>new URL(e.name).pathname);
  return JSON.stringify({scene:true,mounted,
    renderer:Array.from(document.querySelectorAll('[data-gosx-scene3d-renderer]')).map(e=>e.getAttribute('data-gosx-scene3d-renderer')+(e.getAttribute('data-gosx-scene3d-offscreen')?'/worker':'')),
    index:fetched.filter(p=>/scene3d-chunks\..*\.json$/.test(p)),
    unlisted:fetched.filter(p=>/bootstrap-feature-scene3d-[^/]*\.js$/.test(p)&&!listed.has(p))});
})()`, &report)
				var got struct {
					Scene, Mounted            bool
					Renderer, Index, Unlisted []string
				}
				if err := json.Unmarshal([]byte(report), &got); err != nil {
					t.Fatal(err)
				}
				t.Log(fmt.Sprintf("PAGE %s %s %s", backend, path, report))
				if !got.Scene {
					if os.Getenv("GOSX_E2E_SCENE_PAGES") == "" {
						t.Fatal("the page mounts no scene")
					}
					return
				}
				if !got.Mounted {
					t.Error("the scene did not mount")
				}
				if len(got.Index) > 0 {
					t.Errorf("fetched the chunk index at startup for %v", got.Unlisted)
				}
			})
		}
	}
}
