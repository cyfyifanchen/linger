package localmodels

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

type desktopAppManifestV3 struct {
	Schema          int    `json:"schema"`
	AppVersion      string `json:"appVersion"`
	Channel         string `json:"channel"`
	PublishedAt     string `json:"publishedAt"`
	ReleaseNotesURL string `json:"releaseNotesUrl,omitempty"`
	Compat          struct {
		MinShellVersion string `json:"minShellVersion"`
		MaxShellVersion string `json:"maxShellVersion,omitempty"`
	} `json:"compat"`
	Bundles struct {
		Localmodels       *desktopAppLocalmodelsBundle       `json:"localmodels,omitempty"`
		LocalmodelsPython *desktopAppLocalmodelsPythonBundle `json:"localmodels-python,omitempty"`
	} `json:"bundles"`
}

type desktopAppLocalmodelsBundle struct {
	Arch        string                                   `json:"arch"`
	Version     string                                   `json:"version"`
	CLIContract string                                   `json:"cliContract,omitempty"`
	Targets     map[string]desktopAppLocalmodelsArtifact `json:"targets"`
}

type desktopAppLocalmodelsArtifact struct {
	ArtifactID       string            `json:"artifactId"`
	Format           string            `json:"format"`
	URL              string            `json:"url"`
	Mirrors          []string          `json:"mirrors,omitempty"`
	SHA256           string            `json:"sha256"`
	Size             int64             `json:"size"`
	Version          string            `json:"version"`
	SourceCommit     string            `json:"sourceCommit"`
	ManifestSHA256   string            `json:"manifestSha256"`
	CLIContract      string            `json:"cliContract,omitempty"`
	RuntimeVersions  map[string]string `json:"runtimeVersions,omitempty"`
	RuntimeBaselines map[string]string `json:"runtimeBaselines,omitempty"`
}

type desktopAppLocalmodelsPythonBundle struct {
	Arch    string                                         `json:"arch"`
	Targets map[string]desktopAppLocalmodelsPythonArtifact `json:"targets"`
}

type desktopAppLocalmodelsPythonArtifact struct {
	ArtifactID     string   `json:"artifactId"`
	Format         string   `json:"format"`
	URL            string   `json:"url"`
	Mirrors        []string `json:"mirrors,omitempty"`
	SHA256         string   `json:"sha256"`
	Size           int64    `json:"size"`
	Package        string   `json:"package"`
	Version        string   `json:"version"`
	ManifestSHA256 string   `json:"manifestSha256"`
	Python         string   `json:"python"`
}

func validateDesktopManifestExternalURL(raw string) error {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed != raw {
		return errors.New("artifact URL must not be empty or contain surrounding whitespace")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return errors.New("malformed artifact URL")
	}
	if !strings.EqualFold(parsed.Scheme, "https") {
		return fmt.Errorf("artifact URL scheme %q must be https", parsed.Scheme)
	}
	if parsed.User != nil {
		return errors.New("artifact URL must not embed credentials")
	}
	if strings.TrimSpace(parsed.Hostname()) == "" {
		return errors.New("artifact URL missing hostname")
	}
	return nil
}

func validateDesktopManifestMirrors(mirrors []string, label string) error {
	if len(mirrors) > MaxKitMirrors {
		return &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: fmt.Sprintf("%s mirrors count %d exceeds %d", label, len(mirrors), MaxKitMirrors),
		}
	}
	for _, mirror := range mirrors {
		if err := validateDesktopManifestExternalURL(mirror); err != nil {
			return &KitManifestError{
				Code:    ErrCodeInvalidKit,
				Message: fmt.Sprintf("%s mirror: %v", label, err),
			}
		}
	}
	return nil
}

func verifyDesktopAppManifestEnvelope(
	rawBytes []byte,
	signature string,
	opts VerifyKitManifestOptions,
) (desktopAppManifestV3, string, error) {
	if len(rawBytes) == 0 || len(rawBytes) > MaxKitManifestBytes {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeManifestTooLarge,
			Message: fmt.Sprintf("app manifest size must be between 1 and %d bytes", MaxKitManifestBytes),
		}
	}
	if !utf8.Valid(rawBytes) {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeInvalidJSON,
			Message: "app manifest is not valid UTF-8",
		}
	}
	pubKey := productionDesktopUpdatePublicKey
	if opts.DesktopPublicKey != nil {
		pubKey = opts.DesktopPublicKey
	}
	if len(pubKey) != ed25519.PublicKeySize {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeUnknownKeyID,
			Message: "desktop update Ed25519 public key is invalid",
		}
	}
	sigBytes, err := decodeEd25519Signature(signature)
	if err != nil {
		return desktopAppManifestV3{}, "", err
	}
	if !ed25519.Verify(pubKey, rawBytes, sigBytes) {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeInvalidSignature,
			Message: "app manifest Ed25519 signature verification failed",
		}
	}

	var doc desktopAppManifestV3
	if err := json.Unmarshal(rawBytes, &doc); err != nil {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeInvalidJSON,
			Message: fmt.Sprintf("parse app manifest JSON: %v", err),
		}
	}
	if doc.Schema != AppManifestSchemaVersion {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeUnsupportedSchema,
			Message: fmt.Sprintf("unsupported app manifest schema %d", doc.Schema),
		}
	}
	if !IsValidSemver(doc.AppVersion) {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeInvalidManifest,
			Message: fmt.Sprintf("invalid appVersion %q", doc.AppVersion),
		}
	}
	mappedChannel := KitChannelStable
	switch doc.Channel {
	case "stable":
		mappedChannel = KitChannelStable
	case "beta", "canary":
		mappedChannel = KitChannelNext
	default:
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeInvalidManifest,
			Message: fmt.Sprintf("unsupported app manifest channel %q", doc.Channel),
		}
	}
	minShell := strings.TrimSpace(doc.Compat.MinShellVersion)
	if minShell == "" || !IsValidSemver(minShell) {
		return desktopAppManifestV3{}, "", &KitManifestError{
			Code:    ErrCodeIncompatibleLingerVersion,
			Message: fmt.Sprintf("app manifest minShellVersion %q must be valid semver", minShell),
		}
	}
	// Validate maxShellVersion syntax and ordering when present, but do NOT
	// compare LingerVersion (release.appVersion) against maxShellVersion: in
	// Desktop V2 3+1 releases, maxShellVersion bounds the Electron Shell version
	// (enforced by BundleUpdater.evaluateShellCompatibility), whereas
	// LINGER_APP_VERSION advances to release.appVersion on hot updates.
	maxShell := strings.TrimSpace(doc.Compat.MaxShellVersion)
	if maxShell != "" {
		if !IsValidSemver(maxShell) {
			return desktopAppManifestV3{}, "", &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: fmt.Sprintf("app manifest maxShellVersion %q must be valid semver", maxShell),
			}
		}
		if cmp, cmpErr := CompareSemver(maxShell, minShell); cmpErr != nil || cmp < 0 {
			return desktopAppManifestV3{}, "", &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: "app manifest maxShellVersion must be >= minShellVersion",
			}
		}
	}
	lingerVersion := strings.TrimSpace(opts.LingerVersion)
	if lingerVersion == "" {
		if !opts.AllowMissingLingerVersion {
			return desktopAppManifestV3{}, "", &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: "current Linger version is missing",
			}
		}
	} else {
		if !IsValidSemver(lingerVersion) {
			return desktopAppManifestV3{}, "", &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: fmt.Sprintf("current Linger version %q is not valid semver", lingerVersion),
			}
		}
		cmp, cmpErr := CompareSemver(lingerVersion, minShell)
		if cmpErr != nil || cmp < 0 {
			return desktopAppManifestV3{}, "", &KitManifestError{
				Code:    ErrCodeIncompatibleLingerVersion,
				Message: fmt.Sprintf("Linger %s is below app manifest minShellVersion %s", lingerVersion, minShell),
			}
		}
	}
	return doc, mappedChannel, nil
}

func validateDesktopAppRuntimeBaselines(
	runtimeBaselines map[string]string,
	opts VerifyKitManifestOptions,
) error {
	if len(runtimeBaselines) == 0 {
		return nil
	}
	minBaselines := opts.MinimumRuntimeBaselines
	if minBaselines == nil {
		minBaselines = native.MinimumVersions
	}
	for _, rt := range managedHarnessRuntimes {
		minVer := strings.TrimSpace(minBaselines[rt])
		if minVer == "" {
			continue
		}
		gotVer := strings.TrimSpace(runtimeBaselines[rt])
		if gotVer == "" {
			continue
		}
		cmp, cmpErr := CompareSemver(gotVer, minVer)
		if cmpErr != nil || cmp < 0 {
			return &KitManifestError{
				Code:    ErrCodeIncompatibleRuntimeBaseline,
				Message: fmt.Sprintf("runtime baseline %s=%q is below minimum %s", rt, gotVer, minVer),
			}
		}
	}
	return nil
}

func validateDesktopAppLocalmodelsTarget(
	doc desktopAppManifestV3,
	target string,
	opts VerifyKitManifestOptions,
) (desktopAppLocalmodelsArtifact, string, string, error) {
	if doc.Bundles.Localmodels == nil || doc.Bundles.Localmodels.Arch != "per-target" {
		return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
			Code:    ErrCodeUnsupportedTarget,
			Message: "app manifest does not include a localmodels bundle",
		}
	}
	kitArt, ok := doc.Bundles.Localmodels.Targets[target]
	if !ok {
		return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
			Code:    ErrCodeUnsupportedTarget,
			Message: fmt.Sprintf("app manifest has no localmodels target for %q", target),
		}
	}
	kitVersion := strings.TrimSpace(kitArt.Version)
	if kitVersion == "" {
		kitVersion = strings.TrimSpace(doc.Bundles.Localmodels.Version)
	}
	if !kitVersionPattern.MatchString(kitVersion) {
		return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: fmt.Sprintf("invalid localmodels version %q", kitVersion),
		}
	}
	if _, ok := ToNpmSemver(kitVersion); !ok {
		return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: fmt.Sprintf("localmodels version %q is not comparable semver/PEP440", kitVersion),
		}
	}
	if !kitHex64Pattern.MatchString(kitArt.SHA256) || !kitHex64Pattern.MatchString(kitArt.ManifestSHA256) || !kitHex40Pattern.MatchString(kitArt.SourceCommit) {
		return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: "localmodels target metadata has invalid sha256, manifestSha256, or sourceCommit",
		}
	}
	if kitArt.Size <= 0 || kitArt.Size > MaxKitArchiveBytes {
		return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: fmt.Sprintf("localmodels target size %d out of range", kitArt.Size),
		}
	}
	if err := validateDesktopManifestExternalURL(kitArt.URL); err != nil {
		return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: fmt.Sprintf("localmodels url: %v", err),
		}
	}
	if err := validateDesktopManifestMirrors(kitArt.Mirrors, "localmodels"); err != nil {
		return desktopAppLocalmodelsArtifact{}, "", "", err
	}

	cliContract := strings.TrimSpace(kitArt.CLIContract)
	if cliContract == "" {
		cliContract = strings.TrimSpace(doc.Bundles.Localmodels.CLIContract)
	}
	if cliContract != "" {
		major, _, ok := parseMajorMinor(cliContract)
		if !ok || (major != SupportedKitCLIContractMajor && major != SupportedKitCLIContractMajorV4) {
			return desktopAppLocalmodelsArtifact{}, "", "", &KitManifestError{
				Code:    ErrCodeIncompatibleCLIContract,
				Message: fmt.Sprintf("unsupported localmodels cliContract %q", cliContract),
			}
		}
	}

	if err := validateDesktopAppRuntimeBaselines(kitArt.RuntimeBaselines, opts); err != nil {
		return desktopAppLocalmodelsArtifact{}, "", "", err
	}
	return kitArt, kitVersion, cliContract, nil
}

func validateDesktopAppPythonRuntime(
	doc desktopAppManifestV3,
	target string,
) (*KitManifestPythonRuntime, error) {
	if doc.Bundles.LocalmodelsPython == nil {
		return nil, nil
	}
	pyArt, hasPy := doc.Bundles.LocalmodelsPython.Targets[target]
	if !hasPy {
		return nil, nil
	}
	expectedPkg := "@simplexai/localmodels-python-" + target
	if pyArt.Package != expectedPkg ||
		!kitVersionPattern.MatchString(pyArt.Version) ||
		!kitHex64Pattern.MatchString(pyArt.SHA256) ||
		!kitHex64Pattern.MatchString(pyArt.ManifestSHA256) ||
		pyArt.Size <= 0 || pyArt.Size > MaxKitArchiveBytes ||
		!safeRelativeKitPath(pyArt.Python) {
		return nil, &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: "localmodels-python target metadata is invalid",
		}
	}
	if err := validateDesktopManifestExternalURL(pyArt.URL); err != nil {
		return nil, &KitManifestError{
			Code:    ErrCodeInvalidKit,
			Message: fmt.Sprintf("localmodels-python url: %v", err),
		}
	}
	if err := validateDesktopManifestMirrors(pyArt.Mirrors, "localmodels-python"); err != nil {
		return nil, err
	}
	return &KitManifestPythonRuntime{
		Package:        pyArt.Package,
		Version:        pyArt.Version,
		URL:            pyArt.URL,
		Mirrors:        pyArt.Mirrors,
		SHA256:         pyArt.SHA256,
		Bytes:          pyArt.Size,
		ManifestSHA256: pyArt.ManifestSHA256,
		Python:         pyArt.Python,
	}, nil
}

// VerifyDesktopAppManifestLocalmodels verifies a signed Desktop Schema 3
// app-manifest.json (.sig) against the pinned Desktop Ed25519 key, validates
// the optional localmodels (+ optional localmodels-python) target metadata and
// compatibility gates, and synthesizes the equivalent KitManifestV2 and
// KitManifestTarget for unified 3+1 activation and cold-start active.json checks.
func VerifyDesktopAppManifestLocalmodels(
	rawBytes []byte,
	signature string,
	opts VerifyKitManifestOptions,
) (KitManifestV2, KitManifestTarget, string, error) {
	doc, mappedChannel, err := verifyDesktopAppManifestEnvelope(rawBytes, signature, opts)
	if err != nil {
		return KitManifestV2{}, KitManifestTarget{}, "", err
	}

	target := strings.TrimSpace(opts.Target)
	if target == "" {
		target = CurrentKitTarget()
	}
	kitArt, kitVersion, cliContract, err := validateDesktopAppLocalmodelsTarget(doc, target, opts)
	if err != nil {
		return KitManifestV2{}, KitManifestTarget{}, "", err
	}
	pyRuntime, err := validateDesktopAppPythonRuntime(doc, target)
	if err != nil {
		return KitManifestV2{}, KitManifestTarget{}, "", err
	}

	archiveLayout := SupportedKitArchiveLayout
	if pyRuntime != nil {
		archiveLayout = SupportedKitArchiveLayoutV2
	}
	kitTarget := KitManifestTarget{
		URL:            kitArt.URL,
		Mirrors:        kitArt.Mirrors,
		SHA256:         kitArt.SHA256,
		Bytes:          kitArt.Size,
		SourceCommit:   kitArt.SourceCommit,
		ManifestSHA256: kitArt.ManifestSHA256,
		PythonRuntime:  pyRuntime,
	}

	var validatedReleaseNotesURL string
	if rawNotes := strings.TrimSpace(doc.ReleaseNotesURL); rawNotes != "" && len(rawNotes) <= 512 {
		if validatePublicHTTPSURL(rawNotes) == nil {
			validatedReleaseNotesURL = rawNotes
		}
	}

	synthesized := KitManifestV2{
		Schema:          AppManifestSchemaVersion,
		KeyID:           "desktop-update-ed25519",
		Channel:         mappedChannel,
		PublishedAt:     doc.PublishedAt,
		Version:         kitVersion,
		SourceCommit:    kitArt.SourceCommit,
		ReleaseNotesURL: validatedReleaseNotesURL,
		Compatibility: KitManifestCompatibility{
			CLIContract:      cliContract,
			ArchiveLayout:    archiveLayout,
			MinLingerVersion: strings.TrimSpace(doc.Compat.MinShellVersion),
		},
		RuntimeVersions:  kitArt.RuntimeVersions,
		RuntimeBaselines: kitArt.RuntimeBaselines,
		Kits: map[string]KitManifestTarget{
			target: kitTarget,
		},
	}
	return synthesized, kitTarget, doc.AppVersion, nil
}
