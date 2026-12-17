package localmodels

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type manifestVectorsFixture struct {
	Schema                        string            `json:"schema"`
	ProductionKeyID               string            `json:"productionKeyId"`
	ProductionPublicKeySPKIBase64 string            `json:"productionPublicKeySpkiBase64"`
	Keys                          map[string]string `json:"keys"`
	ManifestCases                 []struct {
		Name        string `json:"name"`
		ManifestRaw string `json:"manifestRaw"`
		Signature   string `json:"signature"`
		Options     struct {
			Target                  string            `json:"target"`
			LingerVersion           string            `json:"lingerVersion"`
			DaemonVersion           string            `json:"daemonVersion"`
			MaxCatalogModelsCap     int               `json:"maxCatalogModelsCap"`
			MinimumRuntimeBaselines map[string]string `json:"minimumRuntimeBaselines"`
		} `json:"options"`
		ExpectOk                 bool   `json:"expectOk"`
		ExpectErrorCode          string `json:"expectErrorCode"`
		ExpectCompatibilityError bool   `json:"expectCompatibilityError"`
		ExpectVersion            string `json:"expectVersion"`
		ExpectSHA256             string `json:"expectSha256"`
	} `json:"manifestCases"`
	VersionCases []struct {
		A             string `json:"a"`
		B             string `json:"b"`
		ExpectCompare int    `json:"expectCompare"`
	} `json:"versionCases"`
	ChannelCases []struct {
		Channel          string `json:"channel"`
		CandidateVersion string `json:"candidateVersion"`
		BaselineVersion  string `json:"baselineVersion"`
		ExpectAllowed    bool   `json:"expectAllowed"`
	} `json:"channelCases"`
	RolloutCases []struct {
		ComputerID     string `json:"computerId"`
		Salt           string `json:"salt"`
		Percent        int    `json:"percent"`
		ExpectBucket   int    `json:"expectBucket"`
		ExpectIncluded bool   `json:"expectIncluded"`
	} `json:"rolloutCases"`
}

func loadManifestVectors(t *testing.T) manifestVectorsFixture {
	t.Helper()
	fixturePath := filepath.Join("..", "..", "..", "..", "..", "contracts", "fixtures", "localmodels-manifest-vectors.json")
	raw, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatalf("read shared vectors fixture %s: %v", fixturePath, err)
	}
	var fixture manifestVectorsFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse shared vectors fixture: %v", err)
	}
	return fixture
}

func TestSharedManifestVectors(t *testing.T) {
	fixture := loadManifestVectors(t)
	if fixture.ProductionKeyID != DefaultKitPublicKeyID {
		t.Fatalf("production keyId = %q, want %q", DefaultKitPublicKeyID, fixture.ProductionKeyID)
	}
	if fixture.ProductionPublicKeySPKIBase64 != DefaultKitPublicKeySPKIBase64 {
		t.Fatalf("production SPKI = %q, want %q", DefaultKitPublicKeySPKIBase64, fixture.ProductionPublicKeySPKIBase64)
	}
	prodKeys := ProductionKitPublicKeys()
	if len(prodKeys[DefaultKitPublicKeyID]) != ed25519.PublicKeySize {
		t.Fatalf("production Ed25519 public key did not initialize cleanly")
	}

	testKeys := make(map[string]ed25519.PublicKey, len(fixture.Keys))
	for id, spki := range fixture.Keys {
		pub, err := ParseEd25519SPKIBase64(spki)
		if err != nil {
			t.Fatalf("parse test key %q: %v", id, err)
		}
		testKeys[id] = pub
	}

	for _, tc := range fixture.ManifestCases {
		t.Run("manifest/"+tc.Name, func(t *testing.T) {
			manifest, kit, err := VerifyAndValidateKitManifest([]byte(tc.ManifestRaw), tc.Signature, VerifyKitManifestOptions{
				PublicKeys:              testKeys,
				Target:                  tc.Options.Target,
				LingerVersion:           tc.Options.LingerVersion,
				DaemonVersion:           tc.Options.DaemonVersion,
				MaxCatalogModelsCap:     tc.Options.MaxCatalogModelsCap,
				MinimumRuntimeBaselines: tc.Options.MinimumRuntimeBaselines,
			})
			if tc.ExpectOk {
				if err != nil {
					t.Fatalf("expected success, got error: %v", err)
				}
				if manifest.Version != tc.ExpectVersion {
					t.Fatalf("version = %q, want %q", manifest.Version, tc.ExpectVersion)
				}
				if kit.SHA256 != tc.ExpectSHA256 {
					t.Fatalf("sha256 = %q, want %q", kit.SHA256, tc.ExpectSHA256)
				}
				return
			}
			if err == nil {
				t.Fatalf("expected error %q, got nil", tc.ExpectErrorCode)
			}
			var mErr *KitManifestError
			if !errors.As(err, &mErr) {
				t.Fatalf("expected *KitManifestError, got %T (%v)", err, err)
			}
			if string(mErr.Code) != tc.ExpectErrorCode {
				t.Fatalf("error code = %q, want %q (err=%v)", mErr.Code, tc.ExpectErrorCode, err)
			}
			if gotCompat := IsCompatibilityError(err); gotCompat != tc.ExpectCompatibilityError {
				t.Fatalf("IsCompatibilityError = %v, want %v", gotCompat, tc.ExpectCompatibilityError)
			}
		})
	}

	for _, tc := range fixture.VersionCases {
		t.Run("version/"+tc.A+"_vs_"+tc.B, func(t *testing.T) {
			got, err := CompareKitVersion(tc.A, tc.B)
			if err != nil {
				t.Fatalf("CompareKitVersion(%q, %q) failed: %v", tc.A, tc.B, err)
			}
			if got != tc.ExpectCompare {
				t.Fatalf("CompareKitVersion(%q, %q) = %d, want %d", tc.A, tc.B, got, tc.ExpectCompare)
			}
		})
	}

	for _, tc := range fixture.ChannelCases {
		t.Run("channel/"+tc.Channel+"_"+tc.CandidateVersion+"_over_"+tc.BaselineVersion, func(t *testing.T) {
			got := IsChannelAllowedForBaseline(tc.Channel, tc.CandidateVersion, tc.BaselineVersion)
			if got != tc.ExpectAllowed {
				t.Fatalf("IsChannelAllowedForBaseline(%q, %q, %q) = %v, want %v",
					tc.Channel, tc.CandidateVersion, tc.BaselineVersion, got, tc.ExpectAllowed)
			}
		})
	}

	for _, tc := range fixture.RolloutCases {
		t.Run("rollout/"+tc.ComputerID+"_"+tc.Salt, func(t *testing.T) {
			if gotBucket := RolloutBucket(tc.ComputerID, tc.Salt); gotBucket != tc.ExpectBucket {
				t.Fatalf("RolloutBucket(%q, %q) = %d, want %d", tc.ComputerID, tc.Salt, gotBucket, tc.ExpectBucket)
			}
			gotIncluded := IsInRollout(tc.ComputerID, KitManifestRollout{Percent: tc.Percent, Salt: tc.Salt})
			if gotIncluded != tc.ExpectIncluded {
				t.Fatalf("IsInRollout(%q, %d%%, %q) = %v, want %v",
					tc.ComputerID, tc.Percent, tc.Salt, gotIncluded, tc.ExpectIncluded)
			}
		})
	}
}

func TestKitManifestEdgeCases(t *testing.T) {
	if got := KitPlatformTarget("windows", "amd64"); got != "win32-x64" {
		t.Fatalf("windows/amd64 = %q, want win32-x64", got)
	}
	if got := KitPlatformTarget("darwin", "arm64"); got != "darwin-arm64" {
		t.Fatalf("darwin/arm64 = %q, want darwin-arm64", got)
	}
	if got := KitPlatformTarget("linux", "amd64"); got != "linux-x64" {
		t.Fatalf("linux/amd64 = %q, want linux-x64", got)
	}

	if _, err := VerifyKitManifestV2(nil, "", VerifyKitManifestOptions{}); err == nil {
		t.Fatal("expected empty manifest rejection")
	}
	oversized := make([]byte, MaxKitManifestBytes+1)
	if _, err := VerifyKitManifestV2(oversized, "", VerifyKitManifestOptions{}); err == nil {
		t.Fatal("expected oversized manifest rejection")
	}
	if _, err := VerifyKitManifestV2([]byte{0xff, 0xfe}, "", VerifyKitManifestOptions{}); err == nil {
		t.Fatal("expected invalid UTF-8 rejection")
	}

	// Empty explicit PublicKeys must fail closed instead of falling back to production keys.
	fixture := loadManifestVectors(t)
	first := fixture.ManifestCases[0]
	_, err := VerifyKitManifestV2([]byte(first.ManifestRaw), first.Signature, VerifyKitManifestOptions{
		PublicKeys: map[string]ed25519.PublicKey{},
	})
	var mErr *KitManifestError
	if !errors.As(err, &mErr) || mErr.Code != ErrCodeUnknownKeyID {
		t.Fatalf("expected unknown_key_id with empty PublicKeys, got %v", err)
	}

	if got := AllowedChannelsForBaseline("0.1.0"); len(got) != 1 || got[0] != KitChannelStable {
		t.Fatalf("AllowedChannelsForBaseline(0.1.0) = %v, want [stable]", got)
	}
	if got := AllowedChannelsForBaseline("0.1.0.dev112"); len(got) != 2 || got[0] != KitChannelNext || got[1] != KitChannelStable {
		t.Fatalf("AllowedChannelsForBaseline(0.1.0.dev112) = %v, want [next stable]", got)
	}
}

func TestCanaryFlavorAllowsNextChannelOverStableBaseline(t *testing.T) {
	t.Setenv("LINGER_FLAVOR", "canary")
	if got := AllowedChannelsForBaseline("0.2.0"); len(got) != 2 || got[0] != KitChannelNext || got[1] != KitChannelStable {
		t.Fatalf("AllowedChannelsForBaseline(0.2.0) under canary = %v, want [next stable]", got)
	}
	if !IsChannelAllowedForBaseline(KitChannelNext, "0.2.4rc8", "0.2.0") {
		t.Fatal("expected canary flavor to allow next prerelease 0.2.4rc8 over stable baseline 0.2.0")
	}
	if ch, err := resolveCheckChannels(KitChannelNext, "0.2.0"); err != nil || len(ch) != 1 || ch[0] != KitChannelNext {
		t.Fatalf("resolveCheckChannels(next, 0.2.0) under canary = (%v, %v), want ([next], nil)", ch, err)
	}

	t.Setenv("LINGER_FLAVOR", "stable")
	if got := AllowedChannelsForBaseline("0.2.0"); len(got) != 1 || got[0] != KitChannelStable {
		t.Fatalf("AllowedChannelsForBaseline(0.2.0) under stable = %v, want [stable]", got)
	}
	if IsChannelAllowedForBaseline(KitChannelNext, "0.2.4rc8", "0.2.0") {
		t.Fatal("expected stable flavor to reject next prerelease over stable baseline")
	}
	if _, err := resolveCheckChannels(KitChannelNext, "0.2.0"); err == nil {
		t.Fatal("expected stable flavor to reject explicit next channel over stable baseline")
	}
}

func TestDesktopUpdatePublicKeyLinkTimeOverride(t *testing.T) {
	orig := desktopUpdatePublicKeySPKIBase64
	defer func() { desktopUpdatePublicKeySPKIBase64 = orig }()

	pub, _, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("marshal spki: %v", err)
	}
	desktopUpdatePublicKeySPKIBase64 = base64.StdEncoding.EncodeToString(der)
	got := mustBuildProductionDesktopUpdatePublicKey()
	if !got.Equal(pub) {
		t.Fatalf("override key mismatch: got %x, want %x", got, pub)
	}
}
