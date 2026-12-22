import { Upload04Icon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { WorkspaceFileIcon } from "../workspace-file-icon";
import { libraryGuidePath, libraryGuides } from "./library-guides";
import { libraryGuideMessages as m } from "./library-guides.messages";

/**
 * An empty My pages: the guides, then how to add a page of one's own: New
 * above, or a drop on the Library's drop target around it.
 */
export function LibraryGetStarted({ tenantId }: { tenantId: string }) {
  const t = useT();
  return (
    <>
      <div aria-label={t(m.examplePages)} className="workspace-file-list">
        <LibraryGuideRows tenantId={tenantId} />
      </div>

      <div className="mt-4 mb-16 flex flex-wrap items-center gap-5 rounded-xl border border-dashed border-app-border-strong bg-app-surface-soft/40 p-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-app-surface text-app-ink shadow-outline">
          <Icon icon={Upload04Icon} size={20} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-app-ink">
            {t(m.addFirstPage)}
          </span>
          <span className="block text-xs text-app-muted">
            {t(m.addFirstPageHint)}
          </span>
        </span>
      </div>
    </>
  );
}

/**
 * The built-in guides as rows at the end of My pages' top level, below the
 * reader's own pages, which push them down as they are added.
 */
export function LibraryGuideRows({ tenantId }: { tenantId: string }) {
  const t = useT();
  return libraryGuides.map((guide) => (
    <div className="workspace-file-row" key={guide.id}>
      <Link
        className="workspace-file-name"
        to={libraryGuidePath(tenantId, guide.id)}
      >
        <WorkspaceFileIcon filename={`${t(guide.title)}.md`} />
        <span className="min-w-0">
          <strong>{t(guide.title)}</strong>
          {/* .workspace-file-context is unlayered and sets display, so the
              flex layout sits on a span of its own. */}
          <span className="workspace-file-context">
            <span className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 rounded-md bg-app-warning/10 px-1.5 text-app-warning">
                {t(m.exampleBadge)}
              </span>
              <span className="min-w-0 truncate">{t(guide.summary)}</span>
            </span>
          </span>
        </span>
      </Link>
    </div>
  ));
}
