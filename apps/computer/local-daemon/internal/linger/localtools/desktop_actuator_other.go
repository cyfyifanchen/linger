//go:build !darwin

package localtools

// Only macOS shares native desktop input with the Skydive companion.
type desktopActuator struct{}

func (*desktopActuator) acquire() error { return nil }
func (*desktopActuator) release()       {}
