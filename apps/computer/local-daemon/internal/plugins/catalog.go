package plugins

import (
	"encoding/json"
	"path/filepath"
	"strings"

	plugincatalog "github.com/simplexai-labs/linger/packages/plugin-catalog"
)

type connectorMigration struct {
	Package     string            `json:"npm_package"`
	DataFile    ConnectorDataFile `json:"data_file"`
	LegacyFiles []string          `json:"legacy_files"`
}

type pluginCatalog struct {
	runtimes   map[string]Spec
	migrations []connectorMigration
}

var catalog = loadCatalog()

// The embedded catalog is a build input. Invalid policy must never silently
// downgrade a reserved runtime to a community plugin.
func loadCatalog() pluginCatalog {
	var raw struct {
		Runtimes []struct {
			Manifest       Spec   `json:"manifest"`
			CredentialFile string `json:"credential_file"`
		} `json:"runtimes"`
		Migrations []connectorMigration `json:"connector_migrations"`
	}
	if err := json.Unmarshal([]byte(plugincatalog.JSON), &raw); err != nil {
		panic(err)
	}
	c := pluginCatalog{runtimes: make(map[string]Spec), migrations: raw.Migrations}
	for _, entry := range raw.Runtimes {
		spec := entry.Manifest
		if _, exists := c.runtimes[spec.ID]; exists || !pluginIDPattern.MatchString(spec.ID) || spec.Command == "" || (entry.CredentialFile != "" && !filepath.IsLocal(entry.CredentialFile)) {
			panic("invalid bundled runtime")
		}
		spec.Source = "builtin"
		spec.credentialFile = entry.CredentialFile
		c.runtimes[spec.ID] = spec
	}
	for _, rule := range c.migrations {
		if !npmPackagePattern.MatchString(rule.Package) || !rule.DataFile.valid() {
			panic("invalid connector migration")
		}
		for _, file := range rule.LegacyFiles {
			if !filepath.IsLocal(file) {
				panic("invalid legacy file path")
			}
		}
	}
	return c
}

func (c pluginCatalog) migration(pkg string) *connectorMigration {
	for i, rule := range c.migrations {
		if pkg == rule.Package || strings.HasPrefix(pkg, rule.Package+"@") {
			return &c.migrations[i]
		}
	}
	return nil
}
