//go:build !darwin

package localtools

import (
	"context"
	"errors"
)

type windowShareStoppedEvent struct {
	TaskID        string
	WindowID      uint32
	PID           int
	BundleID      string
	StoppedByUser bool
}

type windowShareWatcher struct{}

func newWindowShareWatcher(string, func(windowShareStoppedEvent)) *windowShareWatcher { return nil }
func (*windowShareWatcher) setPiPEnabled(bool)                                        {}
func (*windowShareWatcher) setOnPauseToggled(func(bool))                              {}
func (*windowShareWatcher) setPaused(bool)                                            {}
func (*windowShareWatcher) canCaptureFrame() bool                                     { return false }
func (*windowShareWatcher) captureFrame(context.Context, uint32, string, int, int) ([]byte, int, int, error) {
	return nil, 0, 0, errors.New("window capture is unsupported on this platform")
}
func (*windowShareWatcher) helperPID() int { return 0 }
func (*windowShareWatcher) sendActivity(uint32, string, float64, float64, float64, float64, bool) {
}
func (*windowShareWatcher) sendActivityForTask(string, uint32, string, float64, float64, float64, float64, bool) {
}
func (*windowShareWatcher) watchWindow(uint32, int, string, string)                {}
func (*windowShareWatcher) watchWindowForTask(string, uint32, int, string, string) {}
func (*windowShareWatcher) stopWindow(uint32)                                      {}
func (*windowShareWatcher) stopTask(string)                                        {}
func (*windowShareWatcher) stopApp(string, int)                                    {}
func (*windowShareWatcher) stopAll()                                               {}
func (*windowShareWatcher) close()                                                 {}
