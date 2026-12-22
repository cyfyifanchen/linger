package kitpolicy

import (
	"encoding/json"
	"maps"
	"testing"
)

func TestAdapterBoundaries(t *testing.T) {
	efforts := []string{"low", "none"}
	base := Adapter{Schema: "localmodels.pi-adapter/v1", Compat: &Compat{SupportsDeveloperRole: new(bool)}, Levels: map[string]*string{}}
	for _, level := range Current().Levels {
		base.Levels[level] = nil
	}
	low, none := "low", "none"
	base.Levels["low"], base.Levels["off"] = &low, &none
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
	other := base
	other.Levels = maps.Clone(base.Levels)
	high := "high"
	other.Levels["high"], other.Levels["low"], other.Levels["off"] = &high, nil, nil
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
}
