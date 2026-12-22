package kitpolicy_test

import (
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitfixture"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/kitpolicy"
)

func TestKitExportMatchesCheckout(t *testing.T) {
	if *kitfixture.Checkout == "" {
		t.Skip("supply -kit-checkout to compare the Kit fixtures")
	}
	if kitpolicy.Current().Profiles[""].Views[""].Adapter.Compat == nil {
		t.Fatal("missing profile")
	}
	fixture := func(root string, name string) []byte {
		b, err := os.ReadFile(filepath.Join(root, name))
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	for name, dir := range map[string]string{"pi-serving.json": "tests/fixtures", "model-runtime-v1.json": "contracts/linger-installer"} {
		compareJSON(t, name, fixture("../localmodels/testdata", name), fixture(filepath.Join(*kitfixture.Checkout, dir), name))
	}
}

func compareJSON(t *testing.T, name string, local, generated []byte) {
	t.Helper()
	var got, want any
	if err := json.Unmarshal(local, &got); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(generated, &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s differs from the Kit checkout", name)
	}
}

func TestOfflinePolicyMatchesKit(t *testing.T) {
	offline := kitpolicy.Current()
	python, module := kitfixture.Paths(t)
	live, err := kitpolicy.Prepare(t.Context(), python, module)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(offline, live.Policy) {
		t.Fatal("regenerate offline.json.gz from the paired Kit")
	}
	if err := kitpolicy.Inspect(t.Context(), map[string]any{"op": "room_warmup"}, nil, nil); err == nil {
		t.Fatal("the offline snapshot must not authorize live probes")
	}
}

func TestMissingOrBrokenAdapterPreservesCurrentKit(t *testing.T) {
	python := kitfixture.Python(t)
	dir := t.TempDir()
	if _, err := kitpolicy.Prepare(t.Context(), python, dir); err == nil {
		t.Fatal("an interpreter without a Kit must not enable managed inference")
	}
	module := filepath.Join(dir, "localmodels")
	if err := os.Mkdir(module, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(module, "__init__.py"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	prev := kitpolicy.Current()
	if _, err := kitpolicy.Prepare(t.Context(), python, dir); err == nil || kitpolicy.Current() != prev {
		t.Fatal("accepted a Kit with no native inference module")
	}
	if err := os.WriteFile(filepath.Join(module, "inference.py"), []byte("def main(): return 2"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := kitpolicy.Prepare(t.Context(), python, dir); err == nil || kitpolicy.Current() != prev {
		t.Fatal("broken candidate replaced a working adapter")
	}
}

func TestCatalogMatchesGatewayEnums(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "..", "..", "contracts", "runner-gateway", "envelope.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Defs map[string]struct {
			Enum []string `json:"enum"`
		} `json:"$defs"`
	}
	if err := json.Unmarshal(raw, &schema); err != nil {
		t.Fatal(err)
	}
	catalog := kitpolicy.Current().Catalog
	for name, got := range map[string][]string{
		"LocalModelEngine":               slices.Collect(maps.Keys(catalog.Engines)),
		"LocalModelEngineDisplayName":    slices.Collect(maps.Values(catalog.Engines)),
		"LocalModelRecommendationReason": slices.Clone(catalog.RecommendationReasons),
	} {
		want := schema.Defs[name].Enum
		slices.Sort(want)
		slices.Sort(got)
		if !slices.Equal(got, want) {
			t.Errorf("Kit %s = %v, gateway accepts %v", name, got, want)
		}
	}
}
