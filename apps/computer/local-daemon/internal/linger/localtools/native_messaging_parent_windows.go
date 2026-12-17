//go:build windows

package localtools

import (
	"os"

	"golang.org/x/sys/windows"
)

func nativeMessagingParentExecutable() string {
	pid := os.Getppid()
	if pid <= 0 {
		return ""
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return ""
	}
	defer windows.CloseHandle(handle)

	buf := make([]uint16, 1024)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(handle, 0, &buf[0], &size); err != nil || size == 0 {
		return ""
	}
	return validatedBrowserExecutable(windows.UTF16ToString(buf[:size]))
}
