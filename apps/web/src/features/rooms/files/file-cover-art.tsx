import {
  isExcelFile,
  resolveWorkspaceFileIconKind,
  type ArtifactFileKind,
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

/** Maps a file name / MIME type to the matching Mobile `TiltedFileArtwork` palette token. */
function coverPaletteKeyFor(name: string, mimeType?: string): CoverPaletteKey {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const mime = (mimeType ?? "").toLowerCase();
  if (ext === "pdf" || mime === "application/pdf") return "pdf";
  if (ext === "pptx" || ext === "ppt" || ext === "key") return "pptx";
  if (ext === "docx" || ext === "doc" || ext === "pages") return "docx";
  if (ext === "xlsx" || ext === "xls" || ext === "csv" || ext === "numbers")
    return "xlsx";
  if (ext === "md" || ext === "markdown" || ext === "txt") return "md";
  if (mime.startsWith("image/") || /^(png|jpe?g|webp|gif|heic)$/.test(ext))
    return "image";
  if (mime.startsWith("audio/") || /^(m4a|mp3|wav|ogg|aac)$/.test(ext))
    return "audio";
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
  const paletteKey = coverPaletteKeyFor(sourceFilename, mediaType);
  const dataKind = resolveWorkspaceFileIconKind(
    sourceFilename,
    mediaType,
    explicitKind,
  );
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
