package localmodels

import (
	"context"
	"crypto/sha256"
	"crypto/sha512"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
)

// Data-only projection of versions and artifacts in the release runtime-lock.json.
//
//go:embed subscription-lock.json
var subscriptionLock []byte

type subscriptionArtifact struct {
	URL, Algorithm, Digest, Format, Executable string
	MaxBytes                                   int64
}
type subscriptionPins struct {
	Versions  map[string]string
	Artifacts map[string][]subscriptionArtifact
}

var subscription = func() subscriptionPins {
	var pins subscriptionPins
	if err := json.Unmarshal(subscriptionLock, &pins); err != nil {
		panic(err)
	}
	return pins
}()

// SubscriptionVersions supplies the same pins for discovery and installation.
func SubscriptionVersions() map[string]string { return maps.Clone(subscription.Versions) }

// InstallSubscriptionRuntime publishes a verified binary in the existing private
// harness layout. No vendor installer, host package manager or interpreter runs.
func InstallSubscriptionRuntime(ctx context.Context, root, kind string, env map[string]string, progress func(int64, int64)) error {
	entries := subscription.Artifacts[kind+"/"+CurrentKitTarget()]
	version := subscription.Versions[kind]
	if len(entries) != 1 || version == "" || !filepath.IsAbs(root) {
		return fmt.Errorf("no managed installer for %s on %s", kind, CurrentKitTarget())
	}
	client := newKitHTTPClient(env)
	defer client.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(ctx, 20*time.Minute)
	defer cancel()
	item := entries[0]
	urls := []string{item.URL}
	if suffix, ok := strings.CutPrefix(item.URL, DefaultKitNpmGlobalRegistry+"/"); ok {
		state := filepath.Join(filepath.Dir(root), "localmodels", "state")
		region := ReadDownloadSourceState(env, InstallerRegionFile(state), LegacyRuntimeRegionFile(state), time.Now()).EffectiveRegion
		urls = orderURLsByRegion(region, []string{item.URL, DefaultKitNpmChinaRegistry + "/" + suffix})
	}
	return item.install(ctx, client, urls, filepath.Join(root, "tools", kind), version, progress)
}

func (a subscriptionArtifact) install(ctx context.Context, client *http.Client, urls []string, parent, version string, progress func(int64, int64)) error {
	if err := privatefs.EnsureDir(parent); err != nil {
		return err
	}
	lock, ok, err := privatefs.AcquireLock(filepath.Join(parent, ".install.lock"))
	if err != nil {
		return err
	}
	if !ok {
		return errors.New("runtime installation already in progress")
	}
	defer privatefs.ReleaseLock(lock)
	target := filepath.Join(parent, version)
	installed := filepath.Join(target, filepath.FromSlash(a.Executable))
	info, err := os.Lstat(target)
	if err == nil {
		if !a.owns(target) {
			return errors.New("refusing to replace an unrelated runtime directory")
		}
		if err := checkRuntimeParents(target, a.Executable); err != nil {
			return err
		}
		if verifySubscriptionVersion(ctx, installed, version) == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	} else if !os.IsNotExist(err) {
		return err
	}
	stage, err := os.MkdirTemp(parent, ".install-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	tree := filepath.Join(stage, "tree")
	if err = os.Mkdir(tree, 0700); err != nil {
		return err
	}
	archive := filepath.Join(stage, "download")
	for _, source := range urls {
		a.URL = source
		err = a.download(ctx, client, archive, progress)
		if err == nil || ctx.Err() != nil {
			break
		}
		_ = os.Remove(archive)
	}
	if err != nil {
		return err
	}
	executable := filepath.Join(tree, filepath.FromSlash(a.Executable))
	switch a.Format {
	case "binary":
		if err = os.MkdirAll(filepath.Dir(executable), 0700); err == nil {
			err = os.Rename(archive, executable)
		}
	case "tar":
		_, err = extractKitTarball(archive, tree)
	default:
		return errors.New("unknown runtime artifact format")
	}
	if err != nil {
		return err
	}
	// Some Antigravity tarballs use the product name instead of the CLI name.
	if a.Executable == "agy" {
		if _, statErr := os.Stat(executable); os.IsNotExist(statErr) {
			if err = os.Rename(filepath.Join(tree, "antigravity"), executable); err != nil {
				return err
			}
		}
	}
	if info, err := os.Lstat(executable); err != nil || !info.Mode().IsRegular() {
		return errors.New("missing runtime executable")
	}
	if err = os.Chmod(executable, 0700); err != nil { //nolint:gosec // Verified CLI must be executable by its owner.
		return err
	}
	if err = verifySubscriptionVersion(ctx, executable, version); err != nil {
		return err
	}
	if err = privatefs.WriteFile(filepath.Join(tree, "linger-runtime.digest"), []byte(a.Digest), true); err != nil {
		return err
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if info != nil {
		// Repair only the verified executable. Keep the owner's marker and
		// all other files in a shared or legacy installation intact.
		current, err := os.Lstat(target)
		if err != nil || !os.SameFile(info, current) || !a.owns(target) {
			return errors.New("runtime directory changed during repair")
		}
		if err := checkRuntimeParents(target, a.Executable); err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(installed), 0700); err != nil {
			return err
		}
		return privatefs.ReplaceFile(executable, installed)
	}
	return privatefs.PublishDirectory(tree, target)
}

// Check each existing parent before probing or repairing a nested vendor binary.
func checkRuntimeParents(dir, executable string) error {
	parts := strings.Split(executable, "/")
	for _, part := range parts[:len(parts)-1] {
		dir = filepath.Join(dir, part)
		if err := privatefs.CheckPath(dir, "directory", false); err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
	}
	return nil
}

func (a subscriptionArtifact) owns(target string) bool {
	if privatefs.CheckPath(target, "directory", true) != nil {
		return false
	}
	digest, err := privatefs.ReadFile(filepath.Join(target, "linger-runtime.digest"), 256)
	if !errors.Is(err, os.ErrNotExist) {
		return err == nil && string(digest) == a.Digest
	}
	raw, err := privatefs.ReadFile(filepath.Join(target, "localmodels-runtime.json"), 4096)
	var legacy struct{ Schema, PlanID string }
	if err != nil || json.Unmarshal(raw, &legacy) != nil || legacy.Schema != "localmodels.runtime-owned/v1" {
		return false
	}
	id, err := hex.DecodeString(legacy.PlanID)
	return err == nil && len(id) == sha256.Size
}

func verifySubscriptionVersion(ctx context.Context, executable, version string) error {
	if err := privatefs.CheckPath(executable, "file", false); err != nil {
		return err
	}
	observed, err := native.ProbeVersion(ctx, native.NewInvocation(executable, nil))
	if err != nil {
		return err
	}
	if cmp, ok := native.CompareVersions(observed, version); !ok || cmp != 0 {
		return errors.New("runtime version does not match the pinned artifact")
	}
	return nil
}

func (a subscriptionArtifact) download(ctx context.Context, client *http.Client, dest string, progress func(int64, int64)) error {
	var sum hash.Hash
	switch a.Algorithm {
	case "sha256":
		sum = sha256.New()
	case "sha512":
		sum = sha512.New()
	default:
		return errors.New("unknown runtime checksum algorithm")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.URL, nil)
	if err != nil {
		return err
	}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.ContentLength > a.MaxBytes {
		return fmt.Errorf("invalid runtime response (%d)", resp.StatusCode)
	}
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer f.Close()
	out := io.MultiWriter(f, sum)
	var total int64
	for total <= a.MaxBytes {
		n, err := io.CopyN(out, resp.Body, min(1<<20, a.MaxBytes+1-total))
		total += n
		if progress != nil {
			progress(total, resp.ContentLength)
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
	}
	if total == 0 || total > a.MaxBytes || !strings.EqualFold(hex.EncodeToString(sum.Sum(nil)), a.Digest) {
		return errors.New("runtime artifact checksum mismatch")
	}
	return f.Sync()
}
