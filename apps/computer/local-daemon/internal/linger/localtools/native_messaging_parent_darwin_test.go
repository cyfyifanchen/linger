//go:build darwin

package localtools

import "testing"

func TestParseDarwinProcArgs2ExecPath(t *testing.T) {
	raw := append([]byte{1, 0, 0, 0}, []byte("/Applications/Arc.app/Contents/MacOS/Arc\x00\x00--flag\x00")...)
	if got, want := parseDarwinProcArgs2ExecPath(raw), "/Applications/Arc.app/Contents/MacOS/Arc"; got != want {
		t.Fatalf("parseDarwinProcArgs2ExecPath = %q, want %q", got, want)
	}
	for _, bad := range [][]byte{nil, {1, 0, 0}, {1, 0, 0, 0}, {1, 0, 0, 0, 0}} {
		if got := parseDarwinProcArgs2ExecPath(bad); got != "" {
			t.Fatalf("parseDarwinProcArgs2ExecPath(%x) = %q, want empty", bad, got)
		}
	}
}
