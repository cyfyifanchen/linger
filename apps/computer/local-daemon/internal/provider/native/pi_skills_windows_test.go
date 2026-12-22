//go:build windows

package native

import (
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

func createWindowsJunction(t *testing.T, linkPath, targetPath string) {
	t.Helper()
	cmd := exec.Command("cmd", "/c", "mklink", "/J", linkPath, targetPath)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("mklink /J %s %s: %v\n%s", linkPath, targetPath, err, out)
	}
}

func TestReadAndDiscoverMinimalSkillsRejectWindowsJunctions(t *testing.T) {
	t.Parallel()

	outside := t.TempDir()
	outsideSkillDir := filepath.Join(outside, "escaped")
	if err := os.MkdirAll(outsideSkillDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outsideSkillDir, "SKILL.md"), []byte("---\nname: escaped\ndescription: Secret outside skill.\n---\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Junctioned skill directory inside .agents/skills is ignored while regular skills load.
	ws := t.TempDir()
	writeSkillFixture(t, ws, "safe", "Safe skill.", time.Time{})
	createWindowsJunction(t, filepath.Join(ws, ".agents", "skills", "junc-skill"), outsideSkillDir)
	got := ReadPiMinimalSkills(ws)
	want := []PiSkillEntry{{Name: "safe", Hint: "Safe skill"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ReadPiMinimalSkills with junctioned skill dir = %#v, want %#v", got, want)
	}

	// 2. Junctioned .agents/skills directory returns nil.
	wsJuncSkills := t.TempDir()
	if err := os.MkdirAll(filepath.Join(wsJuncSkills, ".agents"), 0o700); err != nil {
		t.Fatal(err)
	}
	createWindowsJunction(t, filepath.Join(wsJuncSkills, ".agents", "skills"), filepath.Join(ws, ".agents", "skills"))
	if got := ReadPiMinimalSkills(wsJuncSkills); got != nil {
		t.Fatalf("junctioned .agents/skills = %#v, want nil", got)
	}

	// 3. Junctioned .agents directory returns nil.
	wsJuncAgents := t.TempDir()
	createWindowsJunction(t, filepath.Join(wsJuncAgents, ".agents"), filepath.Join(ws, ".agents"))
	if got := ReadPiMinimalSkills(wsJuncAgents); got != nil {
		t.Fatalf("junctioned .agents = %#v, want nil", got)
	}

	// 4. DiscoverCommonMinimalSkills ignores junctioned <view> and junctioned workspace directories.
	viewsRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(viewsRoot, "junc-workspace"), 0o700); err != nil {
		t.Fatal(err)
	}
	createWindowsJunction(t, filepath.Join(viewsRoot, "junc-workspace", "workspace"), ws)
	realView := filepath.Join(outside, "real-view")
	writeSkillFixture(t, filepath.Join(realView, "workspace"), "escaped", "Outside view.", time.Time{})
	createWindowsJunction(t, filepath.Join(viewsRoot, "junc-view"), realView)
	if got := DiscoverCommonMinimalSkills(viewsRoot); got != nil {
		t.Fatalf("DiscoverCommonMinimalSkills with junctioned view/workspace = %#v, want nil", got)
	}
}
