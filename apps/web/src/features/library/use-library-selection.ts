import { useEffect, useState } from "react";

import { isDesktopShell } from "@/app/desktop-shell";

import type { LibraryRowDocument } from "./library-document-results";
import type { WorkspaceTab } from "./library-workspace-tabs";

interface SelectionState {
  scope: string;
  ids: Set<string>;
  active: boolean;
  anchor?: { id: string; sortBy: string };
}

export type LibrarySelection = NonNullable<
  ReturnType<typeof useLibrarySelection>
>;

export function useLibrarySelection(
  documents: LibraryRowDocument[],
  tenantId: string,
  tab: WorkspaceTab,
  folderId: string | undefined,
  sortBy: string,
) {
  // A narrow Desktop or browser window still supports file organization.
  // Touch-only browsers keep the original icon links and folder rows.
  const [enabled] = useState(
    () =>
      isDesktopShell() ||
      !window.matchMedia("(pointer: coarse) and (hover: none)").matches,
  );
  const scope = JSON.stringify([tenantId, tab, folderId]);
  const empty: SelectionState = { scope, ids: new Set(), active: false };
  const [state, setState] = useState(empty);
  const { ids, anchor, active } = state;
  const selected = documents.filter((doc) => ids.has(doc.id));
  // Never carry a selection across folders, even when navigating with Back.
  if (state.scope !== scope || (active && !documents.length)) {
    setState(empty);
  } else if (
    selected.length !== ids.size ||
    (anchor && anchor.sortBy !== sortBy)
  ) {
    setState({ scope, active, ids: new Set(selected.map((doc) => doc.id)) });
  }

  useEffect(() => {
    if (!active) return;
    function escape(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector(
          'dialog[open], [role="dialog"], [role="menu"], [role="listbox"]',
        )
      ) {
        setState({ scope, active: false, ids: new Set() });
      }
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [active, scope]);

  if (!enabled) return null;

  function toggle(id: string, range: boolean) {
    const next = new Set(ids);
    const start =
      range && anchor ? documents.findIndex((doc) => doc.id === anchor.id) : -1;
    if (start !== -1) {
      const end = documents.findIndex((doc) => doc.id === id);
      for (const doc of documents.slice(
        Math.min(start, end),
        Math.max(start, end) + 1,
      )) {
        next.add(doc.id);
      }
    } else if (!next.delete(id)) {
      next.add(id);
    }
    setState({ scope, active: true, ids: next, anchor: { id, sortBy } });
  }

  function select(rows: LibraryRowDocument[]) {
    setState({ scope, active: true, ids: new Set(rows.map((doc) => doc.id)) });
  }

  const all = documents.length > 0 && selected.length === documents.length;
  return {
    active,
    ids,
    selected,
    scope,
    all,
    toggle,
    start: () => select([]),
    clear: () => setState(empty),
    toggleAll: () => select(all ? [] : documents),
    keepDeletable: () =>
      select(selected.filter((doc) => doc.capabilities.delete)),
  };
}
