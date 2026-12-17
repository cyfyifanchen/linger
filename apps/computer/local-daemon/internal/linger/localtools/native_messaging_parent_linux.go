//go:build linux

package localtools

import (
	"fmt"
	"os"
	"strings"
)

func nativeMessagingParentExecutable() string {
	pid := os.Getppid()
	if pid <= 1 {
		return ""
	}
	target, err := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
	if err != nil {
		return ""
	}
	target = strings.TrimSuffix(strings.TrimSpace(target), " (deleted)")
	return validatedBrowserExecutable(target)
}
