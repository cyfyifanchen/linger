import { useT } from "@/i18n/use-translation";

import { documentPageMessages as m } from "./document-page.messages";

export function DocumentBodySkeleton() {
  const t = useT();
  return (
    <div
      aria-label={t(m.openingDocument)}
      className="document-body-skeleton workspace-content mx-auto min-h-full w-full px-5 py-12"
      role="status"
    >
      <span className="sr-only">{t(m.openingDocumentStatus)}</span>
      <div className="h-10 w-3/5 animate-pulse rounded-sm bg-muted motion-reduce:animate-none" />
      <div className="mt-4 h-4 w-2/5 animate-pulse rounded-sm bg-muted motion-reduce:animate-none" />
      <div className="mt-12 space-y-3">
        {["100%", "94%", "86%", "98%", "72%"].map((width) => (
          <div
            className="h-4 animate-pulse rounded-sm bg-muted motion-reduce:animate-none"
            key={width}
            style={{ width }}
          />
        ))}
      </div>
    </div>
  );
}
