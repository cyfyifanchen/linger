package localmodels

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitfixture"
)

func writeEngineFixture(t *testing.T, dir, rel, content string) {
	t.Helper()
	full := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func engineInventoryFixture(t *testing.T) string {
	t.Helper()
	_, module := kitfixture.Paths(t)
	policy, err := os.ReadFile(filepath.Join(module, "localmodels", engineUpdatePolicyFile))
	if err != nil {
		t.Fatal(err)
	}
	modDir := t.TempDir()
	writeEngineFixture(t, filepath.Join(modDir, "localmodels"), engineUpdatePolicyFile, string(policy))
	return modDir
}

func TestToolEnginesFromDiskEngineFamiliesLayout(t *testing.T) {
	modDir := engineInventoryFixture(t)
	lmDir := filepath.Join(modDir, "localmodels")

	writeEngineFixture(t, lmDir, "engine-families.json", `{
  "schema": "localmodels.engine-families/v1",
  "families": {
    "llama.cpp": { "active_tag": "b12977", "lock": "engines.json", "source_repo": "ggml-org/llama.cpp" },
    "polystrata": { "active_tag": "strata-poly-0.2.20-poly.10-hotfix", "lock": "engines-strata-poly-0.2.20-poly.10-hotfix.json", "source_repo": "simplexai-labs/PolyStrata" },
    "strata": { "active_tag": "strata-0.1.59.1", "lock": "engines-strata-0.1.59.1.json", "source_repo": "Niko1221/Strata" },
    "speech.cpp": { "active_tag": "speechcpp-v0.11.3", "lock": "engines-speechcpp-v0.11.3.json", "source_repo": "nyosegawa/speech.cpp" },
    "whisper.cpp": { "active_tag": "whisper-b5454", "lock": "engines-whisper-b5454.json", "source_repo": "ggml-org/whisper.cpp" },
    "traversal": { "active_tag": "bad", "lock": "../escape.json", "source_repo": "evil/escape" }
  }
}`)
	writeEngineFixture(t, lmDir, "engines.json", `{
  "tag": "b12977",
  "source": "https://github.com/ggml-org/llama.cpp/releases/tag/b12977",
  "builds": [{"platform":"darwin","arch":"arm64"},{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-strata-poly-0.2.20-poly.10-hotfix.json", `{
  "tag": "strata-poly-0.2.20-poly.10-hotfix",
  "source": "https://github.com/simplexai-labs/PolyStrata/releases/tag/strata-poly-0.2.20-poly.10-hotfix",
  "builds": [{"platform":"darwin","arch":"arm64"},{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-strata-0.1.59.1.json", `{
  "tag": "strata-0.1.59.1",
  "source": "https://github.com/Niko1221/Strata/releases/tag/strata-0.1.59.1",
  "builds": [{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-speechcpp-v0.11.3.json", `{
  "tag": "speechcpp-v0.11.3",
  "source": "https://github.com/nyosegawa/speech.cpp/releases/tag/v0.11.3",
  "builds": [{"platform":"darwin","arch":"arm64"},{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-whisper-b5454.json", `{
  "tag": "whisper-b5454",
  "source": "https://github.com/ggml-org/whisper.cpp/releases/tag/b5454",
  "builds": [{"platform":"darwin","arch":"arm64"},{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, modDir, "escape.json", `{"tag":"pwn","source":"https://github.com/evil/escape/releases/tag/pwn"}`)

	tool := &Tool{ModuleDirectory: modDir}

	gotLinux := tool.EnginesFromDisk("linux-x64")
	wantLinux := map[string]string{
		"llama.cpp":   "b12977",
		"polystrata":  "0.2.20-poly.10-hotfix",
		"strata":      "0.1.59.1",
		"speech.cpp":  "0.11.3",
		"whisper.cpp": "b5454",
	}
	if !reflect.DeepEqual(gotLinux, wantLinux) {
		t.Fatalf("linux-x64 mismatch:\n got=%v\nwant=%v", gotLinux, wantLinux)
	}

	gotDarwin := tool.EnginesFromDisk("darwin-arm64")
	wantDarwin := map[string]string{
		"llama.cpp":   "b12977",
		"polystrata":  "0.2.20-poly.10-hotfix",
		"speech.cpp":  "0.11.3",
		"whisper.cpp": "b5454",
	}
	if !reflect.DeepEqual(gotDarwin, wantDarwin) {
		t.Fatalf("darwin-arm64 mismatch:\n got=%v\nwant=%v", gotDarwin, wantDarwin)
	}
}

func TestToolEnginesFromDiskUnmappedForkDoesNotOverwriteCanonicalFamily(t *testing.T) {
	modDir := engineInventoryFixture(t)
	lmDir := filepath.Join(modDir, "localmodels")

	writeEngineFixture(t, lmDir, "engine-families.json", `{
  "schema": "localmodels.engine-families/v1",
  "families": {
    "llama.cpp": { "active_tag": "b12977", "lock": "engines.json", "source_repo": "ggml-org/llama.cpp" },
    "prism": { "active_tag": "prism-b12178-03ec600", "lock": "engines-prism.json", "source_repo": "prismml-eng/llama.cpp" },
    "z-llama-fork": { "active_tag": "b99999-fork", "lock": "engines-z-fork.json", "source_repo": "other-org/llama.cpp" },
    "z-lock-only-fork": { "active_tag": "b88888-lock", "lock": "engines-z-lock.json" }
  }
}`)
	writeEngineFixture(t, lmDir, "engines.json", `{
  "tag": "b12977",
  "source": "https://github.com/ggml-org/llama.cpp/releases/tag/b12977",
  "builds": [{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-prism.json", `{
  "tag": "prism-b12178-03ec600",
  "source": "https://github.com/prismml-eng/llama.cpp/releases/tag/prism-b12178-03ec600",
  "builds": [{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-z-fork.json", `{
  "tag": "b99999-fork",
  "source": "https://github.com/other-org/llama.cpp/releases/tag/b99999-fork",
  "builds": [{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-z-lock.json", `{
  "tag": "b88888-lock",
  "source": "https://github.com/another-org/llama.cpp/releases/tag/b88888-lock",
  "builds": [{"platform":"linux","arch":"x64"}]
}`)

	tool := &Tool{ModuleDirectory: modDir}
	got := tool.EnginesFromDisk("linux-x64")
	want := map[string]string{
		"llama.cpp":        "b12977",
		"llama.cpp-prism":  "prism-b12178-03ec600",
		"z-llama-fork":     "b99999-fork",
		"z-lock-only-fork": "b88888-lock",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("unmapped fork mismatch:\n got=%v\nwant=%v", got, want)
	}
}

func TestToolEnginesFromDiskCatalogFallbackLayout(t *testing.T) {
	modDir := engineInventoryFixture(t)
	lmDir := filepath.Join(modDir, "localmodels")

	writeEngineFixture(t, lmDir, "engines.json", `{
  "tag": "b12977",
  "source": "https://github.com/ggml-org/llama.cpp/releases/tag/b12977",
  "builds": [{"platform":"linux","arch":"x64"},{"platform":"darwin","arch":"arm64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-b12588-mix-c0c3de8.json", `{
  "tag": "b12588-mix-c0c3de8",
  "source": "https://github.com/unslothai/llama.cpp/releases/tag/b12588-mix-c0c3de8",
  "builds": [{"platform":"linux","arch":"x64"},{"platform":"darwin","arch":"arm64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-b12757-mix-ef2df21.json", `{
  "tag": "b12757-mix-ef2df21",
  "source": "https://github.com/unslothai/llama.cpp/releases/tag/b12757-mix-ef2df21",
  "builds": [{"platform":"linux","arch":"x64"},{"platform":"darwin","arch":"arm64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-strata-0.1.49.2.json", `{
  "tag": "strata-0.1.49.2",
  "source": "https://github.com/Niko1221/Strata/releases/tag/v0.1.49.2",
  "builds": [{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-strata-0.1.100.json", `{
  "tag": "strata-0.1.100",
  "source": "https://github.com/Niko1221/Strata/releases/tag/v0.1.100",
  "builds": [{"platform":"linux","arch":"x64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-whisper-b5454.json", `{
  "tag": "whisper-b5454",
  "source": "https://github.com/ggml-org/whisper.cpp/releases/tag/b5454",
  "builds": [{"platform":"linux","arch":"x64"},{"platform":"darwin","arch":"arm64"}]
}`)
	writeEngineFixture(t, lmDir, "catalog.json", `{
  "models": [
    {"id": "default-model"},
    {"id": "mix-old", "engine": "b12588-mix-c0c3de8"},
    {"id": "mix-new", "engine": "b12757-mix-ef2df21"},
    {"id": "strata-old", "engine": "strata-0.1.49.2"},
    {"id": "strata-new", "engine": "strata-0.1.100"},
    {"id": "bad", "engine": "../escape"}
  ],
  "components": [
    {"id": "whisper", "engine": "whisper-b5454"}
  ]
}`)

	tool := &Tool{ModuleDirectory: modDir}
	got := tool.EnginesFromDisk("linux-x64")
	want := map[string]string{
		"llama.cpp":     "b12977",
		"llama.cpp-mix": "b12757-mix-ef2df21",
		"strata":        "0.1.100",
		"whisper.cpp":   "b5454",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("catalog fallback mismatch:\n got=%v\nwant=%v", got, want)
	}
}

func TestKitUpdaterPopulatesCurrentEnginesFromBundledKit(t *testing.T) {
	modDir := engineInventoryFixture(t)
	lmDir := filepath.Join(modDir, "localmodels")
	writeEngineFixture(t, lmDir, "engine-families.json", `{
  "schema": "localmodels.engine-families/v1",
  "families": {
    "polystrata": { "active_tag": "strata-poly-0.2.20-poly.10-hotfix", "lock": "engines-polystrata.json", "source_repo": "simplexai-labs/PolyStrata" },
    "whisper.cpp": { "active_tag": "whisper-b5454", "lock": "engines-whisper.json", "source_repo": "ggml-org/whisper.cpp" }
  }
}`)
	writeEngineFixture(t, lmDir, "engines-polystrata.json", `{
  "tag": "strata-poly-0.2.20-poly.10-hotfix",
  "source": "https://github.com/simplexai-labs/PolyStrata/releases/tag/strata-poly-0.2.20-poly.10-hotfix",
  "builds": [{"platform":"darwin","arch":"arm64"}]
}`)
	writeEngineFixture(t, lmDir, "engines-whisper.json", `{
  "tag": "whisper-b5454",
  "source": "https://github.com/ggml-org/whisper.cpp/releases/tag/b5454",
  "builds": [{"platform":"darwin","arch":"arm64"}]
}`)

	tool := &Tool{ModuleDirectory: modDir}
	updater := NewKitUpdater(KitUpdaterOptions{
		ToolHandle:       NewToolHandle(tool),
		BundledTool:      tool,
		BundledVersion:   "0.1.0.dev113",
		Target:           "darwin-arm64",
		DisableAutoCheck: true,
	})
	defer updater.Close()

	st := updater.Status()
	want := map[string]string{
		"polystrata":  "0.2.20-poly.10-hotfix",
		"whisper.cpp": "b5454",
	}
	if !reflect.DeepEqual(st.CurrentEngines, want) {
		t.Fatalf("KitUpdater.Status().CurrentEngines mismatch:\n got=%v\nwant=%v", st.CurrentEngines, want)
	}
}

func TestEngineInventoryUsesPolicyAlongsideTheInspectedLocks(t *testing.T) {
	tool := &Tool{ModuleDirectory: t.TempDir()}
	dir := filepath.Join(tool.ModuleDirectory, "localmodels")
	writeEngineFixture(t, dir, "engine-families.json", `{"families":{"preview":{"lock":"preview.json","source_repo":"Vendor/Runtime"}}}`)
	writeEngineFixture(t, dir, "preview.json", `{"tag":"custom-v1.2.3"}`)
	const policy = `{"schema":"localmodels.engine-update-policy/v1","default_runtime":"custom","repositories":{"vendor/runtime":"public-id"},"version_prefixes":["custom-"],"future":true}`
	for _, bad := range []string{"", "{}", `{"schema":"localmodels.engine-update-policy/v2"}`, `{"schema":"localmodels.engine-update-policy/v1","default_runtime":"preview"}`} {
		if bad != "" {
			writeEngineFixture(t, dir, engineUpdatePolicyFile, bad)
		}
		if got := tool.EnginesFromDisk("linux-x64"); got != nil {
			t.Fatalf("incomplete package must omit unverified names: %v", got)
		}
	}
	writeEngineFixture(t, dir, engineUpdatePolicyFile, policy)
	if got := tool.EnginesFromDisk("linux-x64"); !reflect.DeepEqual(got, map[string]string{"public-id": "1.2.3"}) {
		t.Fatalf("ignored the inspected Kit's family or version mapping: %v", got)
	}
}
