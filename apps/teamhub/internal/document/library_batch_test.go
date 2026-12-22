package document

import (
	"errors"
	"fmt"
	"testing"
)

func TestLibrarySelectionValidation(t *testing.T) {
	ids := make([]string, maxLibrarySelection+1)
	for index := range ids {
		ids[index] = fmt.Sprintf("document_%d", index)
	}
	selection := LibrarySelection{AccountID: "account", TenantID: "tenant", View: ViewShared, DocumentIDs: ids[:maxLibrarySelection]}
	if !selection.valid() {
		t.Fatal("maximum size must be selectable")
	}
	for _, documents := range [][]string{nil, {" "}, {"one", "one"}, ids} {
		invalid := selection
		invalid.DocumentIDs = documents
		if invalid.valid() {
			t.Fatalf("accepted invalid selection of %d documents", len(documents))
		}
	}
	invalid := selection
	invalid.View = View("recent")
	if invalid.valid() {
		t.Fatal("accepted Recent as a source tree")
	}
	blank := " "
	invalid = selection
	invalid.SourceFolderID = &blank
	if invalid.valid() {
		t.Fatal("accepted empty folder ID as root")
	}
}

func TestMoveLibraryDocumentsRejectsAmbiguousAndUnchangedTargets(t *testing.T) {
	folder := "folder"
	input := LibrarySelection{AccountID: "account", TenantID: "tenant", View: ViewOwned, DocumentIDs: []string{"one"}}
	service := new(Service)
	for _, target := range []struct {
		src, dst *string
		root     bool
	}{
		{nil, nil, false}, {nil, &folder, true}, {&folder, &folder, false}, {nil, nil, true},
	} {
		input.SourceFolderID = target.src
		if err := service.MoveLibraryDocuments(t.Context(), input, target.dst, target.root); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("invalid move: %v", err)
		}
	}
}
