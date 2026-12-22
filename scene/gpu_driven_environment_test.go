package scene

import "testing"

// Environment.GPUDriven and Props.GPUDriven are two ways to ask for one mode,
// so either one turns it on and neither drops the other's batches.
func TestEnvironmentGPUDrivenAndPropsGPUDrivenMerge(t *testing.T) {
	names := func(c *GPUDrivenConfig) (out string) {
		if c != nil {
			for _, batch := range c.Batches {
				out += batch.Name + ";"
			}
		}
		return out
	}
	env := func(c *GPUDrivenConfig) Environment { return Environment{GPUDriven: c} }
	authored := &GPUDrivenConfig{Enabled: true, Batches: []GPUDrivenBatch{{Name: "rocks", HiZOcclusion: true}}}

	only := Props{Environment: env(authored)}.SceneIR()
	if only.GPUDriven == nil || !only.GPUDriven.Occlusion || !only.GPUDriven.ShadowCulling {
		t.Errorf("environment form alone: scene mode = %+v", only.GPUDriven)
	}

	both := Props{
		Environment: env(&GPUDrivenConfig{Enabled: true}),
		GPUDriven:   &GPUDriven{Batches: []GPUDrivenBatch{{Name: "leaves", SortByDepth: true}}},
	}.SceneIR()
	if got := names(both.Environment.GPUDriven); got != "leaves;" {
		t.Errorf("Props batches lost: %q", got)
	}

	off := false
	mixed := Props{
		Environment: env(authored),
		GPUDriven:   &GPUDriven{ShadowCulling: &off, Batches: []GPUDrivenBatch{{Name: "rocks"}, {Name: "leaves"}}},
	}.SceneIR()
	if got := names(mixed.Environment.GPUDriven); got != "rocks;leaves;" {
		t.Errorf("merged batches = %q", got)
	}
	if mixed.GPUDriven == nil || !mixed.GPUDriven.Occlusion || mixed.GPUDriven.ShadowCulling {
		t.Errorf("merged scene mode = %+v", mixed.GPUDriven)
	}
	if len(authored.Batches) != 1 {
		t.Errorf("the authored config changed: %+v", authored.Batches)
	}
}
