package bundle

import (
	"bytes"
	"cmp"
	"fmt"
	"math"
	"slices"
	"strings"

	"m31labs.dev/gosx/engine"
	"m31labs.dev/gosx/internal/scenelens"
	"m31labs.dev/gosx/render/gpu"
)

const (
	spriteStride       = 48 // rectangle, image part, look
	spriteQuadVertices = 6
)

// spritesWGSL draws images over the finished picture. The colors of the image
// are multiplied by its alpha already, as a browser stores them, so see-through
// edges get no dark seam.
const spritesWGSL = `
@group(0) @binding(0) var image        : texture_2d<f32>;
@group(0) @binding(1) var imageSampler : sampler;

struct SpriteInput {
  @builtin(position) pos : vec4<f32>,
  @location(0) uv : vec2<f32>,
  @location(1) @interpolate(flat) look : vec4<f32>, // x = opacity, y = decode sRGB, z = encode PQ
};

@vertex
fn vs_main(
  @builtin(vertex_index) vertexIndex : u32,
  @location(0) rect : vec4<f32>, // left, top, right, bottom in clip space
  @location(1) part : vec4<f32>, // the same edges in the image
  @location(2) look : vec4<f32>,
) -> SpriteInput {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0),
  );
  let corner = corners[vertexIndex];
  var out : SpriteInput;
  out.pos = vec4<f32>(mix(rect.xy, rect.zw, corner), 0.0, 1.0);
  out.uv = mix(part.xy, part.zw, corner);
  out.look = look;
  return out;
}

fn decodeSRGB(c : f32) -> f32 {
  return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);
}

fn encodePQ(v : f32) -> f32 {
  let m1 = 2610.0 / 16384.0;
  let m2 = 2523.0 / 32.0;
  let c1 = 3424.0 / 4096.0;
  let c2 = 2413.0 / 128.0;
  let c3 = 2392.0 / 128.0;
  let vp = pow(clamp(v, 0.0, 1.0), m1);
  return pow((c1 + c2 * vp) / (1.0 + c3 * vp), m2);
}

@fragment
fn fs_main(in : SpriteInput) -> @location(0) vec4<f32> {
  let texel = textureSample(image, imageSampler, in.uv);
  var color = texel.rgb;
  if (in.look.y + in.look.z > 0.0 && texel.a > 0.0) {
    color = clamp(color / texel.a, vec3<f32>(0.0), vec3<f32>(1.0));
    if (in.look.y > 0.5) {
      color = vec3<f32>(decodeSRGB(color.r), decodeSRGB(color.g), decodeSRGB(color.b));
    }
    if (in.look.z > 0.5) {
      color = vec3<f32>(encodePQ(color.r), encodePQ(color.g), encodePQ(color.b));
    }
    color = color * texel.a;
  }
  return vec4<f32>(color, texel.a) * in.look.x;
}
`

// spriteLayer holds what draws RenderBundle.Sprites and Labels. All of it is made on first
// use.
type spriteLayer struct {
	spritePipeline gpu.RenderPipeline
	spriteSampler  gpu.Sampler
	spriteImages   map[string]*spriteImage // nil for a source that cannot be read
	spriteDraws    []spriteDraw
	spriteBuffer   gpu.Buffer
	spriteCapacity int
	spriteScratch  []byte
	spriteUploaded []byte
}

type spriteImage struct {
	texture       *textureResources
	group         gpu.BindGroup
	width, height float64
}

func (i *spriteImage) destroy() {
	i.group.Destroy()
	i.texture.tex.Destroy()
}

type spriteDraw struct {
	image      *spriteImage
	rect, part screenBox
	opacity    float64
	stack      float64
}

// pageStack is the z-index that the page gives a sprite or a label.
func pageStack(priority, depth float64) float64 {
	return max(1, 1000+math.Floor(priority*10+0.5)-math.Floor(depth*10+0.5))
}

// screenBox is a rectangle in pixels, with y running down.
type screenBox struct{ left, top, right, bottom float64 }

func emptyScreenBox() screenBox {
	return screenBox{math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)}
}

func (b screenBox) contains(x, y float64) bool {
	return x >= b.left && x <= b.right && y >= b.top && y <= b.bottom
}

// overlap is the area that two boxes share.
func (b screenBox) overlap(o screenBox) float64 {
	return max(0, min(b.right, o.right)-max(b.left, o.left)) * max(0, min(b.bottom, o.bottom)-max(b.top, o.top))
}

// ProjectPoint returns the pixel where a camera draws a world position, counted
// from the top left, and the distance along the view direction. It returns
// ok = false in front of the near plane and behind the far plane.
func ProjectPoint(camera engine.RenderCamera, width, height int, x, y, z float64) (px, py, depth float64, ok bool) {
	projector := newPointProjector(camera, width, height)
	return projector.project(x, y, z)
}

type pointProjector struct {
	viewProj, view        mat4
	width, height         float64
	halfWidth, halfHeight float64
}

func newPointProjector(camera engine.RenderCamera, width, height int) pointProjector {
	return pointProjector{
		viewProj: computeMVP(camera, width, height), view: cameraViewMatrix(camera),
		width: float64(width), height: float64(height), halfWidth: float64(width) / 2, halfHeight: float64(height) / 2,
	}
}

func (p *pointProjector) project(x, y, z float64) (px, py, depth float64, ok bool) {
	row := func(m *mat4, i int) float64 {
		return float64(float64(m[i])*x) + float64(float64(m[4+i])*y) + float64(float64(m[8+i])*z) + float64(m[12+i])
	}
	w, clipZ := row(&p.viewProj, 3), row(&p.viewProj, 2)
	if w <= 0 || clipZ <= -w || clipZ >= w {
		return 0, 0, 0, false
	}
	px = p.halfWidth + float64(row(&p.viewProj, 0)/w*p.halfWidth)
	py = p.halfHeight - float64(row(&p.viewProj, 1)/w*p.halfHeight)
	return px, py, -row(&p.view, 2), true
}

// SpriteSize returns the size in pixels of a sprite that is width by height
// world units large, at a distance from the camera. It is the formula of the
// browser runtime.
func SpriteSize(camera engine.RenderCamera, viewWidth, viewHeight int, width, height, depth float64) (float64, float64) {
	w, h := float64(viewWidth), float64(viewHeight)
	if camera.Mode == "orthographic" {
		left, right, bottom, top := scenelens.OrthoBounds(camera.Left, camera.Right, camera.Bottom, camera.Top, camera.Zoom, w, h)
		return max(1, width*w/max(1e-6, right-left)), max(1, height*h/max(1e-6, top-bottom))
	}
	if depth <= 0 {
		return 0, 0
	}
	focal := min(w, h) / 2 / math.Tan(cameraFOV(camera)/2)
	return max(1, width*focal/depth), max(1, height*focal/depth)
}

// spriteOr reads a zero as the default of the browser runtime.
func spriteOr(value, unset float64) float64 {
	if value == 0 {
		return unset
	}
	return max(0, min(1, value))
}

func spriteBox(s *engine.RenderSprite) screenBox {
	width, height := max(1, s.Width), max(1, s.Height)
	left := s.Position.X + s.OffsetX - spriteOr(s.AnchorX, 0.5)*width
	top := s.Position.Y + s.OffsetY - spriteOr(s.AnchorY, 0.5)*height
	return screenBox{left, top, left + width, top + height}
}

// fitImage returns where an image lands in the box of its sprite, and the part
// of the image that shows there, like the CSS property object-fit.
func fitImage(box screenBox, fit string, imageWidth, imageHeight float64) (rect, part screenBox) {
	width, height := box.right-box.left, box.bottom-box.top
	rect, part = box, screenBox{0, 0, 1, 1}
	scaleX, scaleY := width/imageWidth, height/imageHeight
	switch strings.ToLower(strings.TrimSpace(fit)) {
	case "fill", "stretch":
	case "cover":
		scale := max(scaleX, scaleY)
		marginX, marginY := (1-width/(imageWidth*scale))/2, (1-height/(imageHeight*scale))/2
		part = screenBox{marginX, marginY, 1 - marginX, 1 - marginY}
	default:
		scale := min(scaleX, scaleY)
		marginX, marginY := (width-imageWidth*scale)/2, (height-imageHeight*scale)/2
		rect = screenBox{box.left + marginX, box.top + marginY, box.right - marginX, box.bottom - marginY}
	}
	return rect, part
}

// prepareSprites sorts the sprites and the labels as the page stacks them and
// fills the vertex buffer.
func (r *Renderer) prepareSprites(b *engine.RenderBundle, width, height int) error {
	r.spriteDraws, r.spriteScratch = r.spriteDraws[:0], r.spriteScratch[:0]
	r.sweepLabels()
	if len(b.Sprites)+len(b.Labels) == 0 || width <= 0 || height <= 0 {
		return nil
	}
	shown := *b
	return r.prepareSpriteList(&shown, width, height)
}

// prepareSpriteList keeps its bundle on the heap, so prepareSprites gives it a
// copy, and a frame without sprites allocates nothing.
func (r *Renderer) prepareSpriteList(b *engine.RenderBundle, width, height int) error {
	covers := occluderFinder{projector: newPointProjector(b.Camera, width, height), bundle: b}
	if err := r.prepareLabels(b, &covers); err != nil {
		return err
	}
	for i := range b.Sprites {
		s := &b.Sprites[i]
		box, opacity := spriteBox(s), spriteOr(s.Opacity, 1)
		if strings.TrimSpace(s.Src) == "" || opacity == 0 || s.Occlude && covers.hides(box, s.Position.X+s.OffsetX, s.Position.Y+s.OffsetY, s.Depth) {
			continue
		}
		image, err := r.ensureSpriteImage(strings.TrimSpace(s.Src))
		if err != nil {
			return err
		}
		if image != nil {
			rect, part := fitImage(box, s.Fit, image.width, image.height)
			r.spriteDraws = append(r.spriteDraws, spriteDraw{image, rect, part, opacity, pageStack(s.Priority, s.Depth)})
		}
	}
	slices.SortStableFunc(r.spriteDraws, func(a, b spriteDraw) int { return cmp.Compare(a.stack, b.stack) })
	var decode, pq float32
	if r.srgbColors && !r.encodesSRGB() {
		decode = 1
	}
	if surfaceUsesHDR10(r.surfaceFormat) {
		pq = 1
	}
	for i, draw := range r.spriteDraws {
		rect, part := draw.rect, draw.part
		r.spriteScratch = append(r.spriteScratch, make([]byte, spriteStride)...)
		putFloat32s(r.spriteScratch[i*spriteStride:], []float32{
			float32(rect.left/float64(width)*2 - 1), float32(1 - rect.top/float64(height)*2),
			float32(rect.right/float64(width)*2 - 1), float32(1 - rect.bottom/float64(height)*2),
			float32(part.left), float32(part.top), float32(part.right), float32(part.bottom),
			float32(draw.opacity), decode, pq, 0,
		})
	}
	return r.uploadSprites()
}

func (r *Renderer) uploadSprites() error {
	if len(r.spriteScratch) == 0 {
		return nil
	}
	if err := r.ensureSpritePipeline(); err != nil {
		return err
	}
	if len(r.spriteScratch) > r.spriteCapacity {
		capacity := max(len(r.spriteScratch), r.spriteCapacity*2)
		buffer, err := r.device.CreateBuffer(gpu.BufferDesc{Size: capacity, Usage: gpu.BufferUsageVertex | gpu.BufferUsageCopyDst, Label: "bundle.sprites.vertices"})
		if err != nil {
			return fmt.Errorf("bundle.sprites: %w", err)
		}
		if r.spriteBuffer != nil {
			r.spriteBuffer.Destroy()
		}
		r.spriteBuffer, r.spriteCapacity, r.spriteUploaded = buffer, capacity, nil
	}
	if !bytes.Equal(r.spriteScratch, r.spriteUploaded) {
		r.device.Queue().WriteBuffer(r.spriteBuffer, 0, r.spriteScratch)
		r.spriteUploaded = append(r.spriteUploaded[:0], r.spriteScratch...)
	}
	return nil
}

func (r *Renderer) ensureSpritePipeline() error {
	if r.spritePipeline != nil {
		return nil
	}
	shader, err := r.device.CreateShaderModule(gpu.ShaderDesc{SourceWGSL: spritesWGSL, Label: "bundle.sprites"})
	if err != nil {
		return fmt.Errorf("bundle.sprites: %w", err)
	}
	over := gpu.BlendComponent{SrcFactor: gpu.BlendOne, DstFactor: gpu.BlendOneMinusSrcAlpha, Operation: gpu.BlendOpAdd}
	r.spritePipeline, err = r.device.CreateRenderPipeline(gpu.RenderPipelineDesc{
		Vertex: gpu.VertexStageDesc{Module: shader, EntryPoint: "vs_main", Buffers: []gpu.VertexBufferLayout{
			{ArrayStride: spriteStride, StepMode: gpu.StepInstance, Attributes: []gpu.VertexAttribute{
				{ShaderLocation: 0, Offset: 0, Format: gpu.VertexFormatFloat32x4},
				{ShaderLocation: 1, Offset: 16, Format: gpu.VertexFormatFloat32x4},
				{ShaderLocation: 2, Offset: 32, Format: gpu.VertexFormatFloat32x4},
			}},
		}},
		Fragment: gpu.FragmentStageDesc{Module: shader, EntryPoint: "fs_main", Targets: []gpu.ColorTargetState{
			{Format: r.surfaceFormat, Blend: &gpu.BlendState{Color: over, Alpha: over}, WriteMask: gpu.ColorWriteAll},
		}},
		Primitive:  gpu.PrimitiveState{Topology: gpu.TopologyTriangleList, CullMode: gpu.CullNone, FrontFace: gpu.FrontFaceCCW},
		AutoLayout: true,
		Label:      "bundle.sprites",
	})
	if err != nil {
		return fmt.Errorf("bundle.sprites: %w", err)
	}
	return nil
}

// ensureSpriteImage returns nil for a source that cannot be read. A page draws
// nothing for such an image either.
func (r *Renderer) ensureSpriteImage(src string) (*spriteImage, error) {
	if image, ok := r.spriteImages[src]; ok {
		return image, nil
	}
	if r.spriteImages == nil {
		r.spriteImages = map[string]*spriteImage{}
	}
	var pixels []byte
	var width, height int
	if own := r.textureCache[src]; own != nil && own.srcRGBA != nil {
		pixels, width, height = slices.Clone(own.srcRGBA), own.srcWidth, own.srcHeight
	} else if data, ok := readTextureSource(src); ok {
		// An error leaves the pixels empty.
		pixels, width, height, _ = decodeImageRGBA(data)
	}
	if len(pixels) == 0 {
		r.spriteImages[src] = nil
		r.notePlaceholder(src, "the native renderer could not read this image, so its sprites draw nothing; register the pixels with RegisterRGBATexture")
		return nil, nil
	}
	for i := 0; i+3 < len(pixels); i += 4 {
		alpha := uint32(pixels[i+3])
		for c := range 3 {
			pixels[i+c] = byte((uint32(pixels[i+c])*alpha + 127) / 255)
		}
	}
	image, err := r.newSpriteImage(pixels, width, height)
	if err != nil {
		return nil, err
	}
	r.spriteImages[src] = image
	return image, nil
}

// newSpriteImage uploads pixels whose colors are multiplied by alpha.
func (r *Renderer) newSpriteImage(pixels []byte, width, height int) (*spriteImage, error) {
	if err := r.ensureSpritePipeline(); err != nil {
		return nil, err
	}
	if r.spriteSampler == nil {
		sampler, err := r.device.CreateSampler(gpu.SamplerDesc{
			AddressU: gpu.AddressClampToEdge, AddressV: gpu.AddressClampToEdge,
			MagFilter: gpu.FilterLinear, MinFilter: gpu.FilterLinear, MipmapFilter: gpu.FilterLinear,
			Label: "bundle.sprites.sampler",
		})
		if err != nil {
			return nil, fmt.Errorf("bundle.sprites: %w", err)
		}
		r.spriteSampler = sampler
	}
	texture, err := r.createTextureFromRGBAFormat(pixels, width, height, "bundle.sprites.image", gpu.FormatRGBA8Unorm)
	if err != nil {
		return nil, err
	}
	group, err := r.device.CreateBindGroup(gpu.BindGroupDesc{
		Layout:  r.spritePipeline.GetBindGroupLayout(0),
		Entries: []gpu.BindGroupEntry{{Binding: 0, TextureView: texture.view}, {Binding: 1, Sampler: r.spriteSampler}},
		Label:   "bundle.sprites.bindgroup",
	})
	if err != nil {
		texture.tex.Destroy()
		return nil, fmt.Errorf("bundle.sprites: %w", err)
	}
	return &spriteImage{texture: texture, group: group, width: float64(width), height: float64(height)}, nil
}

// drawSprites runs after every effect, because the page shows its images over
// the canvas.
func (r *Renderer) drawSprites(enc gpu.CommandEncoder, surfaceView gpu.TextureView) {
	if len(r.spriteDraws) == 0 {
		return
	}
	pass := enc.BeginRenderPass(gpu.RenderPassDesc{
		ColorAttachments: []gpu.RenderPassColorAttachment{{View: surfaceView, LoadOp: gpu.LoadOpLoad, StoreOp: gpu.StoreOpStore}},
		Label:            "bundle.sprites",
	})
	pass.SetPipeline(r.spritePipeline)
	pass.SetVertexBuffer(0, r.spriteBuffer)
	for i, draw := range r.spriteDraws {
		pass.SetBindGroup(0, draw.image.group)
		pass.Draw(spriteQuadVertices, 1, 0, i)
	}
	pass.End()
}

func (r *Renderer) dropSpriteImage(src string) {
	if image := r.spriteImages[src]; image != nil {
		image.destroy()
	}
	delete(r.spriteImages, src)
}

func (r *Renderer) destroySprites() {
	r.destroyLabels()
	//gosx:allow map-range the order of the calls has no effect
	for src := range r.spriteImages {
		r.dropSpriteImage(src)
	}
	if r.spriteSampler != nil {
		r.spriteSampler.Destroy()
	}
	if r.spritePipeline != nil {
		r.spritePipeline.Destroy()
	}
	if r.spriteBuffer != nil {
		r.spriteBuffer.Destroy()
	}
	r.spriteLayer = spriteLayer{}
}

// occluderFinder answers whether a mesh hides a sprite or label with Occlude.
// The page hides the whole element, by the rectangle around each mesh on the screen.
type occluderFinder struct {
	projector pointProjector
	bundle    *engine.RenderBundle
	boxes     []occluder
	built     bool
}

type occluder struct {
	box   screenBox
	depth float64
}

// hides takes the box, the anchor and the depth of the element.
func (f *occluderFinder) hides(box screenBox, x, y, depth float64) bool {
	if !f.built {
		f.build()
		f.built = true
	}
	for _, o := range f.boxes {
		if o.depth > depth+0.05 {
			continue
		}
		if shared := o.box.overlap(box); shared > 0 && (o.box.contains(x, y) || o.box.contains((box.left+box.right)/2, (box.top+box.bottom)/2) || shared >= 0.28*(box.right-box.left)*(box.bottom-box.top)) {
			return true
		}
	}
	return false
}

// build measures the meshes. A mesh with several instances hides no sprite, as
// in the browser runtime, where only single meshes do.
func (f *occluderFinder) build() {
	b := f.bundle
	for i := range b.InstancedMeshes {
		mesh := &b.InstancedMeshes[i]
		if mesh.InstanceCount != 1 || len(mesh.Transforms) < 16 {
			continue
		}
		geo, _ := pickMeshGeometry(mesh)
		if geo == nil {
			continue
		}
		m := mesh.Transforms
		f.add(len(geo.positions)/3, [3]float64{m[12], m[13], m[14]}, func(k int) (x, y, z float64) {
			lx, ly, lz := float64(geo.positions[k*3]), float64(geo.positions[k*3+1]), float64(geo.positions[k*3+2])
			return float64(m[0]*lx) + float64(m[4]*ly) + float64(m[8]*lz) + m[12],
				float64(m[1]*lx) + float64(m[5]*ly) + float64(m[9]*lz) + m[13],
				float64(m[2]*lx) + float64(m[6]*ly) + float64(m[10]*lz) + m[14]
		})
	}
	for i := range b.Objects {
		object := b.Objects[i]
		if !nativeObjectDrawable(b, object) {
			continue
		}
		points := b.WorldPositions[object.VertexOffset*3 : (object.VertexOffset+object.VertexCount)*3]
		bounds := pointsBox(points)
		var center [3]float64
		for axis := range center {
			center[axis] = float64(bounds.lo[axis]+bounds.hi[axis]) / 2
		}
		f.add(object.VertexCount, center, func(k int) (x, y, z float64) { return points[k*3], points[k*3+1], points[k*3+2] })
	}
}

// add ignores vertices outside the depth range of the camera.
func (f *occluderFinder) add(count int, center [3]float64, vertex func(int) (x, y, z float64)) {
	box := emptyScreenBox()
	for k := range count {
		if x, y, _, ok := f.projector.project(vertex(k)); ok {
			box = screenBox{min(box.left, x), min(box.top, y), max(box.right, x), max(box.bottom, y)}
		}
	}
	if box.left > box.right {
		return
	}
	view := &f.projector.view
	depth := -(float64(float64(view[2])*center[0]) + float64(float64(view[6])*center[1]) + float64(float64(view[10])*center[2]) + float64(view[14]))
	f.boxes = append(f.boxes, occluder{box, depth})
}
