// Package scenehost adapts SceneIR and Selena material bindings to the
// backend-neutral render/gpu interfaces.
package scenehost

import (
	"encoding/binary"
	"errors"
	"fmt"
	"math"
)

// ShaderValueType describes a value in a std140-compatible uniform block.
type ShaderValueType uint8

const (
	ShaderFloat ShaderValueType = iota + 1
	ShaderVec2
	ShaderVec3
	ShaderVec4
	ShaderMat3
	ShaderMat4
)

// ShaderBindingField is one named Selena/PBR value. Values use column-major
// order for matrices. The builder copies only the slice headers; callers must
// keep values unchanged while packing the resulting block.
type ShaderBindingField struct {
	Name   string
	Type   ShaderValueType
	Values []float32
}

// ShaderBindingSpec is an ordered set of Selena uniform fields. Its order is
// preserved while each member is aligned according to std140 rules.
type ShaderBindingSpec struct {
	Fields []ShaderBindingField
}

type uniformFieldLayout struct {
	name   string
	typeID ShaderValueType
	offset int
	values []float32
}

// SelenaUniformBlock stores a std140-compatible layout and the values to pack.
type SelenaUniformBlock struct {
	fields []uniformFieldLayout
	size   int
}

// Size returns the block size rounded up to the std140 struct alignment.
func (b *SelenaUniformBlock) Size() int {
	if b == nil {
		return 0
	}
	return b.size
}

// Offset returns a named field's byte offset, or false if it is not present.
func (b *SelenaUniformBlock) Offset(name string) (int, bool) {
	if b == nil {
		return 0, false
	}
	for i := range b.fields {
		if b.fields[i].name == name {
			return b.fields[i].offset, true
		}
	}
	return 0, false
}

// BuildSelenaUniformBlock builds an immutable std140 layout for the supplied
// Selena/PBR fields. Scalars, vectors and matrices use their WGSL/MSL-compatible
// base alignments; vec3 and mat3 padding is zero-filled by PackInto.
func BuildSelenaUniformBlock(spec ShaderBindingSpec) (*SelenaUniformBlock, error) {
	block := &SelenaUniformBlock{fields: make([]uniformFieldLayout, 0, len(spec.Fields))}
	offset := 0
	for _, field := range spec.Fields {
		if field.Name == "" {
			return nil, errors.New("scenehost: uniform field name is empty")
		}
		alignment, size, valueCount, ok := uniformTypeLayout(field.Type)
		if !ok {
			return nil, fmt.Errorf("scenehost: unsupported uniform type for %q", field.Name)
		}
		if len(field.Values) != valueCount {
			return nil, fmt.Errorf("scenehost: uniform %q needs %d values, got %d", field.Name, valueCount, len(field.Values))
		}
		for _, existing := range block.fields {
			if existing.name == field.Name {
				return nil, fmt.Errorf("scenehost: duplicate uniform field %q", field.Name)
			}
		}
		offset = alignUniform(offset, alignment)
		block.fields = append(block.fields, uniformFieldLayout{
			name: field.Name, typeID: field.Type, offset: offset, values: field.Values,
		})
		offset += size
	}
	block.size = alignUniform(offset, 16)
	return block, nil
}

// PackInto writes the block into dst without allocating. dst must hold at least
// Size bytes. Padding (including vec3 and mat3 column padding) is always zero.
func (b *SelenaUniformBlock) PackInto(dst []byte) error {
	if b == nil {
		return errors.New("scenehost: nil uniform block")
	}
	if len(dst) < b.size {
		return fmt.Errorf("scenehost: uniform destination has %d bytes, need %d", len(dst), b.size)
	}
	clear(dst[:b.size])
	for _, field := range b.fields {
		base := field.offset
		switch field.typeID {
		case ShaderFloat:
			putFloat32(dst[base:], field.values[0])
		case ShaderVec2:
			putFloat32(dst[base:], field.values[0])
			putFloat32(dst[base+4:], field.values[1])
		case ShaderVec3:
			for i := 0; i < 3; i++ {
				putFloat32(dst[base+i*4:], field.values[i])
			}
		case ShaderVec4:
			for i := 0; i < 4; i++ {
				putFloat32(dst[base+i*4:], field.values[i])
			}
		case ShaderMat3:
			for column := 0; column < 3; column++ {
				for row := 0; row < 3; row++ {
					putFloat32(dst[base+column*16+row*4:], field.values[column*3+row])
				}
			}
		case ShaderMat4:
			for i := 0; i < 16; i++ {
				putFloat32(dst[base+i*4:], field.values[i])
			}
		}
	}
	return nil
}

func uniformTypeLayout(t ShaderValueType) (alignment, size, values int, ok bool) {
	switch t {
	case ShaderFloat:
		return 4, 4, 1, true
	case ShaderVec2:
		return 8, 8, 2, true
	case ShaderVec3:
		return 16, 12, 3, true
	case ShaderVec4:
		return 16, 16, 4, true
	case ShaderMat3:
		return 16, 48, 9, true
	case ShaderMat4:
		return 16, 64, 16, true
	default:
		return 0, 0, 0, false
	}
}

func alignUniform(offset, alignment int) int {
	return (offset + alignment - 1) &^ (alignment - 1)
}

func putFloat32(dst []byte, value float32) {
	binary.LittleEndian.PutUint32(dst, math.Float32bits(value))
}

// packSelenaPBR is the minimal common model/material subset used by the host's
// portable opaque pipeline. It follows Selena's matrix + base-color uniform
// convention and yields an 80-byte, 16-byte-aligned block.
func packSelenaPBR(mvp [16]float32, baseColor [4]float32) ([]byte, error) {
	block, err := BuildSelenaUniformBlock(ShaderBindingSpec{Fields: []ShaderBindingField{
		{Name: "mvp", Type: ShaderMat4, Values: mvp[:]},
		{Name: "baseColor", Type: ShaderVec4, Values: baseColor[:]},
	}})
	if err != nil {
		return nil, err
	}
	data := make([]byte, block.Size())
	if err := block.PackInto(data); err != nil {
		return nil, err
	}
	return data, nil
}
