package personalprofile

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"regexp"
	"sort"

	"github.com/jackc/pgx/v5"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const agentWriteOperation = "agent_write_profile_revision"

var profileSourceAppPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,119}$`)

// WriteRevision replaces a Human's current Profile with doc when the current
// Revision is still baseRevisionID (empty for none). A revision is published
// when either the normalized document or source apps change. Omitting source
// apps records unknown provenance, replacing any previously recorded sources.
// A replayed key returns the Revision it first produced. An invalid document
// returns a *DocumentError and writes nothing.
func (s *Service) WriteRevision(ctx context.Context, tenantID, ownerActorID, key, baseRevisionID string, doc Document, sourceApps []string, language string) (Revision, error) {
	doc, err := NormalizeDocument(doc)
	if err != nil {
		return Revision{}, err
	}
	canonical := CanonicalJSON(doc)
	if len(sourceApps) > 20 {
		return Revision{}, ErrInvalid
	}
	if sourceApps != nil {
		sourceApps = append([]string{}, sourceApps...)
		sort.Strings(sourceApps)
		for i, app := range sourceApps {
			if !profileSourceAppPattern.MatchString(app) || (i > 0 && app == sourceApps[i-1]) {
				return Revision{}, ErrInvalid
			}
		}
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Revision{}, err
	}
	defer tx.Rollback(ctx)
	hash := requestDigest(struct {
		BaseRevisionID string
		Profile        json.RawMessage
		SourceApps     []string
		Language       string `json:",omitempty"`
	}{baseRevisionID, canonical, sourceApps, language})
	replayed, revisionID, err := commandReplay(ctx, tx, ownerActorID, agentWriteOperation, key, hash)
	if err != nil {
		return Revision{}, err
	}
	if !replayed {
		for _, app := range sourceApps {
			var owned bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM external_connections c JOIN actors a ON a.account_id=c.account_id WHERE a.tenant_id=$1 AND a.id=$2 AND c.provider=$3)`, tenantID, ownerActorID, app).Scan(&owned); err != nil {
				return Revision{}, err
			}
			if !owned {
				return Revision{}, ErrInvalid
			}
		}
		currentID, err := lockCurrentRevision(ctx, tx, tenantID, ownerActorID)
		if err != nil {
			return Revision{}, err
		}
		if currentID != baseRevisionID {
			return Revision{}, ErrConflict
		}
		revisionID = currentID
		current, err := loadRawRevision(ctx, tx, tenantID, ownerActorID, currentID)
		if err != nil && !errors.Is(err, ErrNotFound) {
			return Revision{}, err
		}
		changed := currentID == "" || !bytes.Equal(CanonicalJSON(current.Profile), canonical)
		if changed || !reflect.DeepEqual(current.SourceApps, sourceApps) {
			// A legacy writer may have drafted before the account language
			// changed. Leave new prose untagged unless the writer identified it.
			if !changed {
				// Provenance alone never changes the language of the prose.
				language = current.Language
			}
			var published bool
			revisionID, published, err = publishRevision(ctx, tx, tenantID, ownerActorID, baseRevisionID, doc, revisionOptions{
				promptVersion: PromptVersion, language: language, sourceApps: sourceApps, syncMemory: true,
			})
			if err != nil {
				return Revision{}, err
			}
			if !published {
				return Revision{}, ErrConflict
			}
		}
		if err = saveCommandReceipt(ctx, tx, ownerActorID, agentWriteOperation, key, hash, revisionID); err != nil {
			return Revision{}, err
		}
	}
	revision, err := loadRevision(ctx, tx, tenantID, ownerActorID, revisionID)
	if err != nil {
		return Revision{}, err
	}
	// The written revision ends the build the Agent started.
	if _, err = tx.Exec(ctx, `DELETE FROM personal_profile_builds WHERE tenant_id=$1 AND owner_actor_id=$2`, tenantID, ownerActorID); err != nil {
		return Revision{}, err
	}
	return revision, tx.Commit(ctx)
}

// ReplaceRevision publishes the Human's own edit of their Profile Markdown
// over baseRevisionID. The edit keeps the current Revision's name and source
// apps, and an edit that changes nothing returns the current Revision. A
// different current Revision, such as one Another Me wrote meanwhile, is a
// conflict.
func (s *Service) ReplaceRevision(ctx context.Context, accountID, tenantID, baseRevisionID, markdown string) (Revision, error) {
	actorID, err := s.humanActorID(ctx, accountID, tenantID)
	if err != nil {
		return Revision{}, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Revision{}, err
	}
	defer tx.Rollback(ctx)
	currentID, err := lockCurrentRevision(ctx, tx, tenantID, actorID)
	if err != nil {
		return Revision{}, err
	}
	if currentID == "" || currentID != baseRevisionID {
		return Revision{}, ErrConflict
	}
	current, err := loadRawRevision(ctx, tx, tenantID, actorID, currentID)
	if err != nil {
		return Revision{}, err
	}
	doc, err := ParseProfileMarkdown(markdown, current.Profile.Name)
	if err != nil {
		return Revision{}, err
	}
	if doc, err = NormalizeDocument(doc); err != nil {
		return Revision{}, err
	}
	revisionID := currentID
	if !bytes.Equal(CanonicalJSON(current.Profile), CanonicalJSON(doc)) {
		var published bool
		revisionID, published, err = publishRevision(ctx, tx, tenantID, actorID, baseRevisionID, doc, revisionOptions{
			promptVersion: HumanEditPromptVersion, language: current.Language, sourceApps: current.SourceApps, syncMemory: true,
		})
		if err != nil {
			return Revision{}, err
		}
		if !published {
			return Revision{}, ErrConflict
		}
	}
	revision, err := loadRevision(ctx, tx, tenantID, actorID, revisionID)
	if err != nil {
		return Revision{}, err
	}
	return revision, tx.Commit(ctx)
}

// lockCurrentRevision serializes Profile publication for one Human and returns
// the current Revision ID, empty when there is none.
func lockCurrentRevision(ctx context.Context, tx pgx.Tx, tenantID, actorID string) (string, error) {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('user-profile|' || $1 || '|' || $2,0))`, tenantID, actorID); err != nil {
		return "", err
	}
	var currentID string
	err := tx.QueryRow(ctx, `SELECT revision_id FROM personal_profile_currents WHERE tenant_id=$1 AND owner_actor_id=$2 FOR UPDATE`, tenantID, actorID).Scan(&currentID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return currentID, err
}

type revisionOptions struct {
	promptVersion, language, generationID string
	sourceApps                            []string
	syncMemory                            bool
}

// A revision records the language used to draft it, even if the owner
// switched languages while generation was in progress.
func publishRevision(ctx context.Context, tx pgx.Tx, tenantID, actorID, baseRevisionID string, doc Document, opts revisionOptions) (string, bool, error) {
	revisionID := idgen.New("personal_profile_revision")
	if err := store.New(tx).InsertPersonalProfileRevision(ctx, store.InsertPersonalProfileRevisionParams{
		ID: revisionID, TenantID: tenantID, OwnerActorID: actorID, PromptVersion: opts.promptVersion,
		Markdown: renderProfileMarkdown(doc), Profile: CanonicalJSON(doc),
		GenerationID: opts.generationID, SourceApps: opts.sourceApps, Language: opts.language,
	}); err != nil {
		return "", false, err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO personal_profile_currents(tenant_id,owner_actor_id,revision_id) VALUES($1,$2,$3) ON CONFLICT (tenant_id, owner_actor_id) DO UPDATE SET revision_id=excluded.revision_id,updated_at=now() WHERE personal_profile_currents.revision_id=$4`, tenantID, actorID, revisionID, baseRevisionID)
	if err != nil {
		return "", false, err
	}
	if tag.RowsAffected() == 0 {
		return revisionID, false, nil
	}
	if opts.syncMemory {
		if err := enqueueProfileMemorySyncTx(ctx, tx, tenantID, actorID); err != nil {
			return "", false, err
		}
	}
	return revisionID, true, nil
}

func revisionFromRow(row store.PersonalProfileRevision) (Revision, error) {
	revision := Revision{
		ID: row.ID, TenantID: row.TenantID, OwnerActorID: row.OwnerActorID, PromptVersion: row.PromptVersion,
		SourceProfileGenerationID: row.SourceProfileGenerationID.String, SourceApps: row.SourceApps, CreatedAt: row.CreatedAt.Time,
		Markdown: row.Markdown, Language: row.Language.String,
	}
	if err := json.Unmarshal(row.Profile, &revision.Profile); err != nil {
		return Revision{}, err
	}
	return revision, nil
}

func loadRawRevision(ctx context.Context, db store.DBTX, tenantID, actorID, revisionID string) (Revision, error) {
	row, err := store.New(db).GetPersonalProfileRevision(ctx, store.GetPersonalProfileRevisionParams{
		ID: revisionID, TenantID: tenantID, OwnerActorID: actorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return Revision{}, ErrNotFound
	}
	if err != nil {
		return Revision{}, err
	}
	return revisionFromRow(row)
}

func loadRevision(ctx context.Context, db store.DBTX, tenantID, actorID, revisionID string) (Revision, error) {
	revision, err := loadRawRevision(ctx, db, tenantID, actorID, revisionID)
	if err != nil {
		return Revision{}, err
	}
	sanitizeLegacyRevision(&revision)
	return revision, nil
}
