package transpile

import (
	"fmt"
	"strings"
	"testing"
)

func TestTranspileRetainsNativeBitwiseExpressions(t *testing.T) {
	for _, operator := range []string{"&", "|", "^", "&^", "<<", ">>"} {
		t.Run(operator, func(t *testing.T) {
			expression := "props.Bits " + operator + " 3"
			source := []byte(fmt.Sprintf(`package app
import gosx "m31labs.dev/gosx"
type Props struct { Bits int }
func Mask(props Props) gosx.Node {
 return <div>{%s}</div>
}
`, expression))
			out, err := Transpile(source, Options{SourceFile: "mask.gsx"})
			if err != nil {
				t.Fatalf("valid native Go bitwise expression rejected: %v", err)
			}
			if !strings.Contains(out, expression) {
				t.Fatalf("native operation changed: %s", out)
			}
		})
	}
}
