import {
  isExcelFile,
  resolveWorkspaceFileIconKind,
  type ArtifactFileKind,
  type WorkspaceFileIconKind,
} from "./artifact-file-kind";

type CoverPaletteKey =
  | "audio"
  | "default"
  | "docx"
  | "image"
  | "md"
  | "pdf"
  | "pptx"
  | "xlsx";

/** Maps a resolved file kind, MIME type, and real extension to the Mobile `TiltedFileArtwork` palette token. */
function coverPaletteKeyFor(
  dataKind: WorkspaceFileIconKind,
  sourceFilename: string,
  mediaType?: string,
): CoverPaletteKey {
  if (dataKind === "pdf") return "pdf";
  if (dataKind === "presentation") return "pptx";
  if (dataKind === "word") return "docx";
  if (dataKind === "spreadsheet") return "xlsx";
  if (dataKind === "image") return "image";
  if (dataKind === "audio") return "audio";
  const mime = (mediaType ?? "").toLowerCase();
  if (mime.includes("wordprocessing") || mime === "application/msword")
    return "docx";
  if (mime === "text/markdown") return "md";
  const dot = sourceFilename.lastIndexOf(".");
  const ext = dot > 0 ? sourceFilename.slice(dot + 1).toLowerCase() : "";
  if (ext === "md" || ext === "markdown" || ext === "txt") return "md";
  if (ext === "pages") return "docx";
  if (ext === "key") return "pptx";
  if (ext === "numbers") return "xlsx";
  return "default";
}

function stripExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

/**
 * Tilted 2-page miniature cover illustration matching Mobile `TiltedFileArtwork`
 * 1:1 while preserving `data-kind` and Excel icon markers for PC timeline tests.
 * Colors are defined in `card.css` via `[data-cover-palette]` custom properties.
 */
export function FileCoverArt({
  explicitKind,
  mediaType,
  name,
  sourceFilename = name,
}: {
  explicitKind?: ArtifactFileKind;
  mediaType?: string;
  name: string;
  sourceFilename?: string;
}) {
  const dataKind = resolveWorkspaceFileIconKind(
    sourceFilename,
    mediaType,
    explicitKind,
  );
  const paletteKey = coverPaletteKeyFor(dataKind, sourceFilename, mediaType);
  const excel =
    dataKind === "spreadsheet" && isExcelFile(sourceFilename, mediaType);
  const shortTitle = stripExtension(name);

  return (
    <span
      aria-hidden="true"
      className="card-file-cover-stage"
      data-cover-palette={paletteKey}
      data-kind={dataKind}
    >
      <span className="card-file-sheet-back" />
      <span className="card-file-sheet-front">
        <span className="card-file-cover-title" data-cover-title={shortTitle} />
        <span className="card-file-cover-graphic">
          <span className="card-file-cover-ribbon-a" />
          <span className="card-file-cover-ribbon-b" />
        </span>
        <span className="card-file-cover-rule" />
        <span className="flex items-center justify-between gap-1">
          <span className="card-file-cover-line-long" />
          {excel ? (
            <img
              alt=""
              className="size-2.5 shrink-0"
              src="/card-logos/excel.svg"
            />
          ) : null}
        </span>
        <span className="card-file-cover-line-short" />
      </span>
    </span>
  );
}
