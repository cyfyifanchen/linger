package kitpolicy

import (
	"bytes"
	"compress/gzip"
	_ "embed"
	"encoding/json"
	"io"
)

// A Kit export lets a saved profile resume before the first signed update.
// There is no executable adapter or probe implementation in this snapshot.
//
//go:embed offline.json.gz
var offlinePolicy []byte

func offlineBinding() *binding {
	reader, err := gzip.NewReader(bytes.NewReader(offlinePolicy))
	if err != nil {
		panic(err)
	}
	defer reader.Close()
	b := new(binding)
	data, err := io.ReadAll(reader)
	if err != nil {
		panic(err)
	}
	if err = json.Unmarshal(data, &b.policy); err != nil {
		panic(err)
	}
	if err = validatePolicy(&b.policy); err != nil {
		panic(err)
	}
	return b
}
