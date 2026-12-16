package plugins

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type treeScope uint8

const (
	skillContents treeScope = iota
	packageContents
	packageSurface
)

const dependencies = "runtime/node_modules"
const dependencyCheckInterval = 15 * time.Minute

// The full fingerprint is the only grant identity. Only a monitor sweep may
// reuse a recent verification, and only while the package surface still matches.
func (spec *Spec) verifyPackage(previous Spec) error {
	root := spec.sourcePath
	if info, err := os.Lstat(filepath.Join(root, dependencies)); err == nil && info.IsDir() {
		digest, err := hashTree(root, packageSurface)
		if err != nil {
			return err
		}
		spec.surfaceDigest = digest
		if previous.sourcePath == root && previous.surfaceDigest == digest && time.Since(previous.verifiedAt) < dependencyCheckInterval {
			spec.fingerprint, spec.verifiedAt = previous.fingerprint, previous.verifiedAt
			return nil
		}
	}
	digest, err := hashTree(root, packageContents)
	if err != nil {
		return err
	}
	spec.fingerprint, spec.verifiedAt = digest, time.Now()
	return nil
}

func dependencyCachePath(rel string) bool {
	return strings.HasPrefix(rel, dependencies+"/") && !strings.HasPrefix(rel, dependencies+"/.bin/") && strings.Contains(rel+"/", "/.cache/")
}

func hashTree(srcRoot string, scope treeScope) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(srcRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, relErr := filepath.Rel(srcRoot, path)
		if relErr != nil || rel == "." {
			return relErr
		}
		slashRel := filepath.ToSlash(rel)
		if scope != skillContents && strings.HasPrefix(slashRel, dependencies+"/") {
			// Only dependency caches are mutable. Skill files and the package's
			// bin, manifest, lockfiles and npm launchers always bind consent.
			if d.Name() == ".cache" && dependencyCachePath(slashRel) && d.Type()&os.ModeSymlink == 0 {
				if d.IsDir() {
					return fs.SkipDir
				}
				info, err := d.Info()
				if err != nil {
					return err
				}
				if info.Mode().IsRegular() && info.Mode().Perm()&0o111 == 0 {
					return nil
				}
			}
			if scope == packageSurface && d.IsDir() && slashRel != dependencies+"/.bin" {
				return fs.SkipDir
			}
		}
		if d.Type()&os.ModeSymlink != 0 {
			// npm builds .bin links. Bind consent to the target without walking it.
			target, err := os.Readlink(path)
			if err != nil {
				return err
			}
			_, _ = fmt.Fprintf(h, "L:%s\x00%s\x00", slashRel, target)
			return nil
		}
		if d.IsDir() {
			_, _ = fmt.Fprintf(h, "D:%s\x00", slashRel)
			return nil
		}
		info, infoErr := d.Info()
		if infoErr != nil || !info.Mode().IsRegular() {
			return infoErr
		}
		file, readErr := os.Open(path)
		if readErr != nil {
			return readErr
		}
		defer file.Close()
		execBit := 0
		if info.Mode().Perm()&0o111 != 0 {
			execBit = 1
		}
		_, _ = fmt.Fprintf(h, "F:%s:%d:%d\x00", slashRel, execBit, info.Size())
		if _, err := io.Copy(h, file); err != nil {
			return err
		}
		_, _ = h.Write([]byte{0})
		return nil
	})
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
