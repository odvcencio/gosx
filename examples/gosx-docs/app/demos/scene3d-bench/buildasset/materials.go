package main

import (
	"image"
	"image/color"
	"image/draw"
	"math"

	"golang.org/x/image/font"
	"golang.org/x/image/font/basicfont"
	"golang.org/x/image/math/fixed"
)

type rockStyle struct {
	dark, light [3]float64
	bands       float64
	erosion     float64
}

var (
	sandstone    = rockStyle{[3]float64{111, 56, 36}, [3]float64{206, 147, 99}, 1, .75}
	cutSandstone = rockStyle{[3]float64{156, 104, 69}, [3]float64{190, 148, 109}, .27, .57}
	dune         = rockStyle{[3]float64{161, 101, 63}, [3]float64{215, 157, 109}, .21, .36}
	fossil       = rockStyle{[3]float64{114, 81, 54}, [3]float64{206, 181, 142}, .32, .82}
	shale        = rockStyle{[3]float64{36, 39, 44}, [3]float64{137, 118, 99}, .75, 1}
)

func smoothNoise(u, v float64, cells int) float64 {
	x, y := u*float64(cells), v*float64(cells)
	x0, y0 := int(math.Floor(x)), int(math.Floor(y))
	tx, ty := x-float64(x0), y-float64(y0)
	tx, ty = tx*tx*(3-2*tx), ty*ty*(3-2*ty)
	random := func(i, j int) float64 {
		n := uint32((i%cells+cells)%cells)*2654435761 + uint32((j%cells+cells)%cells)*2246822519
		n = (n ^ (n >> 15)) * 3266489917
		return float64(n>>16) / 65535
	}
	return lerp(lerp(random(x0, y0), random(x0+1, y0), tx), lerp(random(x0, y0+1), random(x0+1, y0+1), tx), ty)
}

func lerp(a, b, weight float64) float64 {
	return a + weight*(b-a)
}

func rockRelief(u, v float64, style rockStyle) float64 {
	patch := smoothNoise(u, v, 5)
	grit := smoothNoise(u, v, 72)
	warp := smoothNoise(u, v, 12)
	bed := .5 + .5*math.Sin(2*math.Pi*(7*v+.23*math.Sin(4*math.Pi*u)+.63*patch))
	bed = math.Pow(bed, .64)
	return .52 + style.bands*.34*(bed-.5) + style.erosion*(.31*(patch-.5)+.26*(warp-.5)+.17*(grit-.5))
}

func rockAlbedo(size int, style rockStyle) *image.RGBA {
	material := image.NewRGBA(image.Rect(0, 0, size, size))
	for y := range size {
		v := float64(y) / float64(size)
		for x := range size {
			u := float64(x) / float64(size)
			weight := math.Max(0, math.Min(1, 1.8*rockRelief(u, v, style)-.35))
			material.SetRGBA(x, y, color.RGBA{
				byte(lerp(style.dark[0], style.light[0], weight)),
				byte(lerp(style.dark[1], style.light[1], weight)),
				byte(lerp(style.dark[2], style.light[2], weight)), 255,
			})
		}
	}
	return material
}

func rockNormal(size int, style rockStyle) *image.RGBA {
	material := image.NewRGBA(image.Rect(0, 0, size, size))
	pixel := 1 / float64(size)
	for y := range size {
		v := float64(y) * pixel
		for x := range size {
			u := float64(x) * pixel
			dx := 4.5 * (rockRelief(u-pixel, v, style) - rockRelief(u+pixel, v, style))
			dy := 4.5 * (rockRelief(u, v+pixel, style) - rockRelief(u, v-pixel, style))
			s := 127.5 / math.Sqrt(1+dx*dx+dy*dy)
			material.SetRGBA(x, y, color.RGBA{byte(127.5 + s*dx), byte(127.5 + s*dy), byte(127.5 + s), 255})
		}
	}
	return material
}

func signTexture() image.Image {
	img := image.NewRGBA(image.Rect(0, 0, 1024, 256))
	draw.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{36, 30, 27, 255}), image.Point{}, draw.Src)
	draw.Draw(img, image.Rect(55, 61, 60, 201), image.NewUniform(color.RGBA{230, 158, 85, 255}), image.Point{}, draw.Src)
	drawText(img, 3, 91, 70, "D E S E R T", color.RGBA{237, 188, 125, 255})
	drawText(img, 6, 90, 118, "NATURAL HISTORY", color.RGBA{247, 229, 204, 255})
	return img
}

func fossilLabel() image.Image {
	img := image.NewRGBA(image.Rect(0, 0, 512, 128))
	draw.Draw(img, img.Bounds(), image.NewUniform(color.RGBA{48, 44, 37, 255}), image.Point{}, draw.Src)
	ink := color.RGBA{220, 198, 150, 255}
	drawText(img, 4, 24, 20, "Ammonite", ink)
	drawText(img, 2, 24, 81, "Coiled shell of a marine mollusk", ink)
	return img
}

func drawText(dst *image.RGBA, scale, x, y int, text string, ink color.RGBA) {
	face := basicfont.Face7x13
	mask := image.NewAlpha(image.Rect(0, 0, font.MeasureString(face, text).Ceil(), face.Height))
	d := font.Drawer{Dst: mask, Src: image.Opaque, Face: face, Dot: fixed.P(0, face.Ascent)}
	d.DrawString(text)
	paint := image.NewUniform(ink)
	for row := range mask.Bounds().Dy() {
		for col := range mask.Bounds().Dx() {
			if mask.AlphaAt(col, row).A != 0 {
				left, top := x+col*scale, y+row*scale
				draw.Draw(dst, image.Rect(left, top, left+scale, top+scale), paint, image.Point{}, draw.Src)
			}
		}
	}
}
