//go:build !darwin && !linux && !windows

package localtools

func nativeMessagingParentExecutable() string {
	return ""
}
