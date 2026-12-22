package kitpolicy

import (
	_ "embed"
	"encoding/json"
)

// A Kit export lets a saved profile resume before the first signed update.
// There is no executable adapter or probe implementation in this snapshot.
//
//go:embed offline.json
var offlinePolicy []byte

func offlineBinding() *binding {
	b := new(binding)
	if err := json.Unmarshal(offlinePolicy, &b.policy); err != nil {
		panic(err)
	}
	if err := validatePolicy(&b.policy); err != nil {
		panic(err)
	}
	return b
}
