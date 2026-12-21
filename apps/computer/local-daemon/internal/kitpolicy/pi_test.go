package kitpolicy

import (
	"encoding/json"
	"testing"
)

func TestAdapterBoundaries(t *testing.T) {
	efforts := []string{"low", "none"}
	base := Preset("", efforts, false)
	base.UIBudgetField = "fixture_budget_tokens"
	decode := func(a Adapter) *Adapter {
		t.Helper()
		raw, err := json.Marshal(a)
		if err != nil {
			t.Fatal(err)
		}
		return Current().Decode(raw, efforts)
	}
	if a := decode(base); a == nil || a.UIBudgetField != base.UIBudgetField || a.CanDisable {
		t.Fatalf("lost adapter: %+v", a)
	}
	for _, key := range []string{"messages", "model", "tools", "authorization", "__proto__", "x_budget\n"} {
		bad := base
		bad.UIBudgetField = key
		if decode(bad) != nil {
			t.Fatalf("accepted invalid budget key %q", key)
		}
	}
	for _, raw := range []string{"", "null", `{"schema":"localmodels.pi-adapter/v2"}`, `{"thinking_control":"unsupported"}`} {
		if Current().Decode([]byte(raw), efforts) != nil {
			t.Fatalf("accepted %q", raw)
		}
	}
	doc := map[string]any{"schema": base.Schema, "compat": base.Compat, "thinkingLevelMap": base.Levels, "ui_budget_field": base.UIBudgetField}
	for _, value := range []any{nil, "false"} {
		doc["can_disable"] = value
		raw, _ := json.Marshal(doc)
		if Current().Decode(raw, efforts) != nil {
			t.Fatal("accepted invalid can_disable")
		}
	}
	delete(doc, "can_disable")
	incomplete, _ := json.Marshal(doc)
	if Current().Decode(incomplete, efforts) != nil {
		t.Fatal("accepted missing can_disable")
	}
	other := Preset("", []string{"high"}, false)
	if decode(other) != nil {
		t.Fatal("accepted mismatched effort levels")
	}
	other.CanDisable = true
	raw, _ := json.Marshal(other)
	if Current().Decode(raw, []string{"high"}) != nil {
		t.Fatal("disabled thinking without off")
	}
	delete(base.Levels, "low")
	if decode(base) != nil {
		t.Fatal("accepted missing level")
	}
	if Preset("", efforts, false).Levels["low"] == nil {
		t.Fatal("mutated a shared Kit preset")
	}
}

func TestKitProfiles(t *testing.T) {
	if len(Current().Profiles) == 0 || len(Current().Levels) == 0 || !budgetName.MatchString(Current().VoiceBudgetField) {
		t.Fatal("incomplete native contract")
	}
	for control, profile := range Current().Profiles {
		if profile.Views[""].Adapter.Compat == nil {
			t.Fatalf("missing compat %q", control)
		}
		for _, efforts := range [][]string{{"low"}, {"none", "medium"}, {"none"}, nil} {
			a := Preset(control, efforts, false)
			raw, _ := json.Marshal(a)
			if Current().Decode(raw, efforts) == nil || a.UIBudgetField != "" {
				t.Fatalf("invalid native preset %s", raw)
			}
		}
	}
}
