package main

import (
	"errors"
	"strconv"

	"m31labs.dev/gosx/client/bridge"
	"m31labs.dev/gosx/client/vm"
)

var errInvalidHydrateCommandJSON = errors.New("invalid JSON in hydrate command data")

// marshalHydrateEnvelopeJSON serializes the fixed hydrate envelope schema
// without using encoding/json's reflection-based struct encoder.
func marshalHydrateEnvelopeJSON(output *bridge.HydrateEnvelope) ([]byte, error) {
	if output == nil {
		return []byte("null"), nil
	}

	data := make([]byte, 0, 128)
	data = append(data, `{"version":`...)
	data = strconv.AppendUint(data, uint64(output.Version), 10)
	data = append(data, `,"surfaceKind":`...)
	data = vm.AppendJSONString(data, output.SurfaceKind)
	data = append(data, `,"outputKind":`...)
	data = vm.AppendJSONString(data, output.OutputKind)
	data = append(data, `,"targetId":`...)
	data = vm.AppendJSONString(data, output.TargetID)
	data = append(data, `,"mode":`...)
	data = vm.AppendJSONString(data, output.Mode)
	data = append(data, `,"commands":`...)
	if output.Commands == nil {
		data = append(data, "null"...)
		return append(data, '}'), nil
	}
	data = append(data, '[')
	for i := range output.Commands {
		if i != 0 {
			data = append(data, ',')
		}
		var err error
		data, err = appendHydrateCommandJSON(data, uint8(output.Commands[i].Kind), output.Commands[i].ObjectID, output.Commands[i].Data)
		if err != nil {
			return nil, err
		}
	}
	return append(data, ']', '}'), nil
}

func appendHydrateCommandJSON(data []byte, kind uint8, objectID int, commandData []byte) ([]byte, error) {
	data = append(data, `{"kind":`...)
	data = strconv.AppendUint(data, uint64(kind), 10)
	data = append(data, `,"objectId":`...)
	data = strconv.AppendInt(data, int64(objectID), 10)
	if len(commandData) != 0 {
		data = append(data, `,"data":`...)
		var err error
		data, err = appendCompactHydrateJSON(data, commandData)
		if err != nil {
			return nil, err
		}
	}
	return append(data, '}'), nil
}

// appendCompactHydrateJSON validates and compacts a json.RawMessage, while
// applying encoding/json's default HTML escaping to strings within it.
func appendCompactHydrateJSON(dst, src []byte) ([]byte, error) {
	p := hydrateJSONParser{src: src, dst: dst}
	p.skipSpace()
	if !p.value() {
		return nil, errInvalidHydrateCommandJSON
	}
	p.skipSpace()
	if p.pos != len(p.src) {
		return nil, errInvalidHydrateCommandJSON
	}
	return p.dst, nil
}

type hydrateJSONParser struct {
	src []byte
	dst []byte
	pos int
}

func (p *hydrateJSONParser) skipSpace() {
	for p.pos < len(p.src) {
		switch p.src[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *hydrateJSONParser) value() bool {
	if p.pos >= len(p.src) {
		return false
	}
	switch p.src[p.pos] {
	case 'n':
		return p.literal("null")
	case 't':
		return p.literal("true")
	case 'f':
		return p.literal("false")
	case '"':
		return p.string()
	case '[':
		return p.array()
	case '{':
		return p.object()
	default:
		return p.number()
	}
}

func (p *hydrateJSONParser) literal(literal string) bool {
	if len(p.src)-p.pos < len(literal) {
		return false
	}
	for i := range literal {
		if p.src[p.pos+i] != literal[i] {
			return false
		}
	}
	p.dst = append(p.dst, literal...)
	p.pos += len(literal)
	return true
}

func (p *hydrateJSONParser) array() bool {
	p.dst = append(p.dst, '[')
	p.pos++
	p.skipSpace()
	if p.take(']') {
		p.dst = append(p.dst, ']')
		return true
	}
	for {
		if !p.value() {
			return false
		}
		p.skipSpace()
		if p.take(']') {
			p.dst = append(p.dst, ']')
			return true
		}
		if !p.take(',') {
			return false
		}
		p.dst = append(p.dst, ',')
		p.skipSpace()
	}
}

func (p *hydrateJSONParser) object() bool {
	p.dst = append(p.dst, '{')
	p.pos++
	p.skipSpace()
	if p.take('}') {
		p.dst = append(p.dst, '}')
		return true
	}
	for {
		if !p.string() {
			return false
		}
		p.skipSpace()
		if !p.take(':') {
			return false
		}
		p.dst = append(p.dst, ':')
		p.skipSpace()
		if !p.value() {
			return false
		}
		p.skipSpace()
		if p.take('}') {
			p.dst = append(p.dst, '}')
			return true
		}
		if !p.take(',') {
			return false
		}
		p.dst = append(p.dst, ',')
		p.skipSpace()
	}
}

func (p *hydrateJSONParser) string() bool {
	if !p.take('"') {
		return false
	}
	p.dst = append(p.dst, '"')
	for p.pos < len(p.src) {
		c := p.src[p.pos]
		switch {
		case c == '"':
			p.dst = append(p.dst, '"')
			p.pos++
			return true
		case c == '\\':
			start := p.pos
			p.pos++
			if p.pos >= len(p.src) {
				return false
			}
			escape := p.src[p.pos]
			p.pos++
			switch escape {
			case '"', '\\', '/', 'b', 'f', 'n', 'r', 't':
			case 'u':
				if len(p.src)-p.pos < 4 {
					return false
				}
				for i := 0; i < 4; i++ {
					if !isHydrateJSONHex(p.src[p.pos+i]) {
						return false
					}
				}
				p.pos += 4
			default:
				return false
			}
			p.dst = append(p.dst, p.src[start:p.pos]...)
		case c < 0x20:
			return false
		case c == '<':
			p.dst = append(p.dst, `\u003c`...)
			p.pos++
		case c == '>':
			p.dst = append(p.dst, `\u003e`...)
			p.pos++
		case c == '&':
			p.dst = append(p.dst, `\u0026`...)
			p.pos++
		case c == 0xe2 && len(p.src)-p.pos >= 3 && p.src[p.pos+1] == 0x80 && (p.src[p.pos+2] == 0xa8 || p.src[p.pos+2] == 0xa9):
			if p.src[p.pos+2] == 0xa8 {
				p.dst = append(p.dst, `\u2028`...)
			} else {
				p.dst = append(p.dst, `\u2029`...)
			}
			p.pos += 3
		default:
			p.dst = append(p.dst, c)
			p.pos++
		}
	}
	return false
}

func (p *hydrateJSONParser) number() bool {
	start := p.pos
	if p.take('-') && p.pos == len(p.src) {
		return false
	}
	if p.take('0') {
		if p.pos < len(p.src) && isHydrateJSONDigit(p.src[p.pos]) {
			return false
		}
	} else {
		if p.pos >= len(p.src) || p.src[p.pos] < '1' || p.src[p.pos] > '9' {
			return false
		}
		for p.pos < len(p.src) && isHydrateJSONDigit(p.src[p.pos]) {
			p.pos++
		}
	}
	if p.take('.') {
		if p.pos >= len(p.src) || !isHydrateJSONDigit(p.src[p.pos]) {
			return false
		}
		for p.pos < len(p.src) && isHydrateJSONDigit(p.src[p.pos]) {
			p.pos++
		}
	}
	if p.pos < len(p.src) && (p.src[p.pos] == 'e' || p.src[p.pos] == 'E') {
		p.pos++
		if p.pos < len(p.src) && (p.src[p.pos] == '+' || p.src[p.pos] == '-') {
			p.pos++
		}
		if p.pos >= len(p.src) || !isHydrateJSONDigit(p.src[p.pos]) {
			return false
		}
		for p.pos < len(p.src) && isHydrateJSONDigit(p.src[p.pos]) {
			p.pos++
		}
	}
	p.dst = append(p.dst, p.src[start:p.pos]...)
	return true
}

func (p *hydrateJSONParser) take(want byte) bool {
	if p.pos < len(p.src) && p.src[p.pos] == want {
		p.pos++
		return true
	}
	return false
}

func isHydrateJSONDigit(c byte) bool {
	return c >= '0' && c <= '9'
}

func isHydrateJSONHex(c byte) bool {
	return isHydrateJSONDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}
