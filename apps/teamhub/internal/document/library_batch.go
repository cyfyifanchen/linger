package document

import (
	"context"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// LibrarySelection names Documents shown in one level of a Human's Library.
type LibrarySelection struct {
	AccountID, TenantID string
	View                View
	SourceFolderID      *string
	DocumentIDs         []string
}

const maxLibrarySelection = 500

func (s LibrarySelection) valid() bool {
	if s.AccountID == "" || s.TenantID == "" || (s.View != ViewOwned && s.View != ViewShared) ||
		len(s.DocumentIDs) == 0 || len(s.DocumentIDs) > maxLibrarySelection ||
		(s.SourceFolderID != nil && strings.TrimSpace(*s.SourceFolderID) == "") {
		return false
	}
	seen := make(map[string]bool, len(s.DocumentIDs))
	for _, id := range s.DocumentIDs {
		if strings.TrimSpace(id) == "" || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}

// TrashLibraryDocuments deletes the selected originals, including their shared access.
func (s *Service) TrashLibraryDocuments(ctx context.Context, selection LibrarySelection) error {
	return s.applyLibrarySelection(ctx, selection, nil)
}

// MoveLibraryDocuments reorganizes Documents within one tree without changing ownership.
func (s *Service) MoveLibraryDocuments(ctx context.Context, selection LibrarySelection, parentID *string, moveToRoot bool) error {
	if (parentID == nil) != moveToRoot || (parentID != nil && strings.TrimSpace(*parentID) == "") {
		return ErrInvalidInput
	}
	destination := libraryParent(parentID)
	if destination == libraryParent(selection.SourceFolderID) {
		return ErrInvalidInput
	}
	return s.applyLibrarySelection(ctx, selection, &destination)
}

func libraryParent(id *string) string {
	if id == nil {
		return ""
	}
	return *id
}

// A nil destination means trash. An empty destination moves to the root.
func (s *Service) applyLibrarySelection(ctx context.Context, selection LibrarySelection, destination *string) error {
	if !selection.valid() {
		return ErrInvalidInput
	}
	err := retryDocumentTransaction(ctx, documentTransactionAttempts, func() error {
		tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.Serializable})
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if err := selection.apply(ctx, tx, destination); err != nil {
			return err
		}
		return tx.Commit(ctx)
	})
	return treeWriteError(err)
}

func (s LibrarySelection) apply(ctx context.Context, tx pgx.Tx, destination *string) error {
	actorID, err := resolveActiveHumanActorTx(ctx, tx, s.AccountID, s.TenantID)
	if err != nil {
		return err
	}
	scope := "personal"
	if s.View == ViewShared {
		scope = "shared"
		err = lockSharedTree(ctx, tx, s.AccountID, s.TenantID)
	} else {
		err = lockPersonalTree(ctx, tx, s.TenantID, actorID)
	}
	if err != nil {
		return err
	}
	q := store.New(tx)
	rows, err := q.LockLibraryDocuments(ctx, store.LockLibraryDocumentsParams{
		TenantID: s.TenantID, ActorID: actorID, AccountID: s.AccountID, DocumentIds: s.DocumentIDs,
		ScopeKind: scope, RequireDelete: destination == nil,
	})
	if err != nil {
		return err
	}
	if len(rows) != len(s.DocumentIDs) {
		return ErrNotFound
	}
	for _, row := range rows {
		if row.ParentID != libraryParent(s.SourceFolderID) {
			return ErrConflict
		}
	}
	if destination == nil {
		for _, row := range rows {
			if err := trashDocumentTx(ctx, tx, TrashDocumentInput{AccountID: s.AccountID, DocumentID: row.ID}); err != nil {
				return err
			}
		}
		return nil
	}
	if *destination != "" {
		if s.View == ViewShared {
			_, err = getSharedFolder(ctx, tx, s.AccountID, s.TenantID, *destination)
		} else {
			_, err = getPersonalPlacement(ctx, tx, s.AccountID, *destination, true, s.TenantID)
		}
		if err != nil {
			return err
		}
	}
	if s.View == ViewShared {
		mappings := make([]string, len(s.DocumentIDs))
		for i, id := range s.DocumentIDs {
			mappings[i] = stableTreeID("shared_document_mapping_", actorID, id)
		}
		n, err := q.MoveSharedLibraryDocuments(ctx, store.MoveSharedLibraryDocumentsParams{
			ActorID: actorID, TenantID: s.TenantID, DocumentIds: s.DocumentIDs, MappingIds: mappings, Destination: *destination,
		})
		if err != nil {
			return err
		}
		if n != int64(len(rows)) {
			return ErrConflict
		}
		return nil
	}
	// UPDATE RETURNING has no stable order. Take the complete event lock set
	// in the same order as Room writers before emitting placement events.
	if err := Lock(ctx, tx, s.DocumentIDs); err != nil {
		return err
	}
	moved, err := q.MovePersonalLibraryDocuments(ctx, store.MovePersonalLibraryDocumentsParams{
		TenantID: s.TenantID, ActorID: actorID, DocumentIds: s.DocumentIDs, Destination: *destination,
	})
	if err != nil {
		return err
	}
	if len(moved) != len(rows) {
		return ErrConflict
	}
	for _, p := range moved {
		if err := appendDocumentPlacementEvent(ctx, tx, s.TenantID, actorID, p.DocumentID, p.ID); err != nil {
			return err
		}
	}
	return nil
}
