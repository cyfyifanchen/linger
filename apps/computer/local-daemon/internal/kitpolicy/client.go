package kitpolicy

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const schema = "localmodels.inference/v1"

type binding struct {
	python, module string
	policy         Policy
}

var active atomic.Pointer[binding]

func init() {
	active.Store(offlineBinding())
}

// Current returns the process's immutable policy. No CLI is started on a Pi turn.
func Current() *Policy { return &active.Load().policy }

// Available reports whether a running Kit was validated for this process.
func Available() bool { return active.Load().python != "" }

// Prepared pairs a validated policy with the operation that publishes its matching adapter.
type Prepared struct {
	Policy   *Policy
	Activate func()
}

func (b *binding) prepared() *Prepared {
	return &Prepared{Policy: &b.policy, Activate: func() { active.Store(b) }}
}

// Snapshot captures the current adapter and policy for rollback.
func Snapshot() *Prepared { return active.Load().prepared() }

// Prepare verifies a native projection before a daemon switches Kits.
func Prepare(ctx context.Context, python, module string) (*Prepared, error) {
	if !filepath.IsAbs(python) || !filepath.IsAbs(module) {
		return nil, errors.New("missing Kit location")
	}
	for _, name := range []string{"__init__.py", "inference.py"} {
		info, err := os.Lstat(filepath.Join(module, "localmodels", name))
		if err != nil || !info.Mode().IsRegular() {
			return nil, errors.New("missing native LocalModels Kit inference adapter")
		}
	}
	b := &binding{python: python, module: module}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := b.call(ctx, map[string]any{"op": "policy"}, nil, &b.policy); err != nil {
		return nil, err
	}
	if err := validatePolicy(&b.policy); err != nil {
		return nil, err
	}
	return b.prepared(), nil
}

func validatePolicy(p *Policy) error {
	if p.RoomWarmupEngines == nil || p.PrefetchExclusions == nil {
		return errors.New("missing Kit engine capabilities")
	}
	if p.Schema != "localmodels.inference-policy/v1" || !budgetName.MatchString(p.VoiceBudgetField) || !token.MatchString(p.EffortField) || len(p.Levels) == 0 || len(p.Levels) > 8 || p.Profiles[""].Views == nil {
		return errors.New("invalid Kit inference policy")
	}
	if p.SchemaProbe.Streaming <= 0 || p.SchemaProbe.Current < p.SchemaProbe.Streaming || !p.Catalog.valid() {
		return errors.New("invalid Kit probe or catalog policy")
	}
	var fields map[string]map[string]string
	if len(p.StreamFields) > 4096 || json.Unmarshal(p.StreamFields, &fields) != nil || len(fields["usage"]) == 0 || len(fields["progress"]) == 0 {
		return errors.New("invalid Kit stream fields")
	}
	levels := append([]string{"none"}, p.Levels...)
	for _, profile := range p.Profiles {
		// Check every possible lookup before publication, including the empty managed profile.
		for mask := -1; mask < 1<<len(levels); mask++ {
			var keys []string
			for index, level := range levels {
				if mask&(1<<index) != 0 {
					keys = append(keys, level)
				}
			}
			slices.Sort(keys)
			key := strings.Join(keys, ",")
			if mask < 0 {
				key = "-"
			}
			if mask >= 0 && !p.SchemaProbe.validMinimums(profile.Views[key].ProbeMinimum) {
				return errors.New("invalid Kit probe minimums")
			}
			a := profile.Views[key].Adapter
			if a.Schema != "localmodels.pi-adapter/v1" || a.Compat == nil || a.Compat.SupportsDeveloperRole == nil || len(a.Levels) < len(p.Levels) {
				return errors.New("invalid Kit inference profile")
			}
		}
	}
	return nil

}

// Action is a request proposal. The transport owns the destination, credential,
// timeouts and whether the request is permitted at all.
type Action struct {
	Schema   string
	Action   string
	Path     string
	Payload  map[string]any
	Fallback bool
	Result   json.RawMessage
}

// Inspect runs one bounded conversation with the selected Kit. A running probe
// stays on the same version across an in-process Kit upgrade.
func Inspect(ctx context.Context, args map[string]any, handle func(Action) (any, error), result any) error {
	return active.Load().call(ctx, args, handle, result)
}

func (b *binding) call(ctx context.Context, args map[string]any, handle func(Action) (any, error), result any) error {
	if b.python == "" {
		return errors.New("Kit inference is unavailable")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, b.python, "-I", "-B", "-S", "-X", "utf8", "-c",
		"import sys; sys.path.insert(0,sys.argv[1]); from localmodels.inference import main; sys.exit(main())", b.module)
	process.HideWindow(cmd)
	cmd.Env = []string{}
	cmd.WaitDelay = time.Second
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	defer out.Close()
	if err = cmd.Start(); err != nil {
		return err
	}
	defer func() {
		if cmd.ProcessState == nil {
			cancel()
			_ = cmd.Wait()
		}
	}()
	args["schema"] = schema
	enc := json.NewEncoder(in)
	enc.SetEscapeHTML(false)
	if err = enc.Encode(args); err != nil {
		return err
	}
	lines := bufio.NewScanner(out)
	lines.Buffer(nil, 32<<20)
	for step := 0; step < 5 && lines.Scan(); step++ {
		var action Action
		if json.Unmarshal(lines.Bytes(), &action) != nil || action.Schema != schema {
			break
		}
		if action.Action == "" {
			if len(action.Result) == 0 || json.Unmarshal(action.Result, result) != nil {
				break
			}
			_ = in.Close()
			if lines.Scan() || lines.Err() != nil {
				break
			}
			return cmd.Wait()
		}
		if handle == nil {
			break
		}
		response, err := handle(action)
		if err != nil {
			return err
		}
		if err = enc.Encode(response); err != nil {
			return err
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return errors.New("invalid Kit inference exchange")
}
