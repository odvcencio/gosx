package scene

import (
	"fmt"
	"log"
	"sync"
)

var loggedOnce sync.Map

// logOnce reports a setting the scene cannot honor. Lowering runs again for
// every render, so each message is logged one time only.
func logOnce(format string, args ...any) {
	message := fmt.Sprintf(format, args...)
	if _, seen := loggedOnce.LoadOrStore(message, true); !seen {
		log.Print(message)
	}
}
