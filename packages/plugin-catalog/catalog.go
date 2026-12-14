// Package plugincatalog embeds the host-owned plugin policy used by Desktop and the Computer.
package plugincatalog

import _ "embed"

// JSON holds the bundled runtime manifests and compatibility rules.
//
//go:embed catalog.json
var JSON string
