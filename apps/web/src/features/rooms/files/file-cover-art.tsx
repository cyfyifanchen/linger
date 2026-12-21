import { artifactFileKind, type ArtifactFileKind } from "./artifact-file-kind";
import {
  getOfficePreviewExtension,
  officePreviewMediaTypes,
} from "./office-preview-file-metadata";

export type FileWatercolorTone =
  | "apricot"
  | "coral"
  | "mint"
  | "periwinkle"
  | "sage";

interface CoverPalette {
  backSheet: string;
  bandDark: string;
  bandLight: string;
  bandMid: string;
  bg: string;
  tone: FileWatercolorTone;
}

const palettes: Record<FileWatercolorTone, CoverPalette> = {
  sage: {
    backSheet: "#B8C7BD",
    bandDark: "#4B6354",
    bandLight: "#C7D5CB",
    bandMid: "#89A091",
    bg: "#DFE8E2",
    tone: "sage",
  },
  apricot: {
    backSheet: "#E2A679",
    bandDark: "#24472E",
    bandLight: "#D7A376",
    bandMid: "#5D8F5E",
    bg: "#233C29",
    tone: "apricot",
  },
  coral: {
    backSheet: "#E4A795",
    bandDark: "#8F2F1D",
    bandLight: "#E8B5A2",
    bandMid: "#C96A50",
    bg: "#F2D5C8",
    tone: "coral",
  },
  mint: {
    backSheet: "#A3CFAF",
    bandDark: "#256634",
    bandLight: "#C4E4CC",
    bandMid: "#62A371",
    bg: "#DCF1E1",
    tone: "mint",
  },
  periwinkle: {
    backSheet: "#ADC4EA",
    bandDark: "#295096",
    bandLight: "#C8DAF7",
    bandMid: "#6A93D4",
    bg: "#DFEAF9",
    tone: "periwinkle",
  },
};

export function resolveFileIconKind(
  filename: string,
  mediaType?: string,
  explicitKind?: ArtifactFileKind,
): string {
  if (/\.(doc|docx)$/i.test(filename)) return "word";
  if (/\.(aiff|aif)$/i.test(filename)) return "audio";
  if (/\.(3gp|rmvb)$/i.test(filename)) return "video";
  const kind = explicitKind ?? artifactFileKind(filename, mediaType);
  if (kind === "markdown" || kind === "html") return "code";
  return kind === "workflow" ? "document" : kind;
}

export function fileWatercolorTone(
  filename: string,
  mediaType?: string,
  explicitKind?: ArtifactFileKind,
): FileWatercolorTone {
  const kind = explicitKind ?? artifactFileKind(filename, mediaType);
  switch (kind) {
    case "pdf":
      return "coral";
    case "presentation":
    case "archive":
    case "audio":
    case "video":
    case "image":
      return "apricot";
    case "spreadsheet":
      return "mint";
    case "markdown":
    case "code":
    case "html":
      return "sage";
    default:
      return "periwinkle";
  }
}

function isExcelSource(filename: string, mediaType?: string) {
  const extension = getOfficePreviewExtension(filename);
  if (extension) return extension === "xls" || extension === "xlsx";
  const mime = mediaType?.toLowerCase().split(";", 1)[0]?.trim();
  return (
    mime === officePreviewMediaTypes.xls ||
    mime === officePreviewMediaTypes.xlsx
  );
}

/**
 * Tilted 2-page editorial magazine cover illustration for file attachment cards,
 * matching the Mobile real-device SentAttachmentCard visual master while
 * preserving the `data-kind` and Excel icon markers tested by PC timeline tests.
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
  const tone = fileWatercolorTone(sourceFilename, mediaType, explicitKind);
  const palette = palettes[tone];
  const dataKind = resolveFileIconKind(sourceFilename, mediaType, explicitKind);
  const excel =
    dataKind === "spreadsheet" && isExcelSource(sourceFilename, mediaType);

  return (
    <span
      aria-hidden="true"
      className="card-file-cover-stage"
      data-kind={dataKind}
    >
      <span
        className="card-file-sheet-back"
        style={{ backgroundColor: palette.backSheet }}
      />
      <span className="card-file-sheet-front">
        <span className="card-file-cover-title" data-cover-title={name} />
        <svg
          className="h-[34px] w-full shrink-0 rounded-[2.5px]"
          preserveAspectRatio="none"
          viewBox="0 0 54 34"
        >
          <rect fill={palette.bg} height="34" width="54" />
          <polygon fill={palette.bandDark} points="0,0 54,0 54,18 0,27" />
          <polygon fill={palette.bandMid} points="0,24 54,11 54,34 0,34" />
          <polygon fill={palette.bandLight} points="0,12 54,28 54,34 0,21" />
        </svg>
        <span className="card-file-cover-lines">
          <span className="flex items-center justify-between gap-1">
            <span className="card-file-cover-line w-[68%]" />
            {excel ? (
              <img
                alt=""
                className="size-3 shrink-0"
                src="/card-logos/excel.svg"
              />
            ) : null}
          </span>
          <span className="card-file-cover-line w-[46%]" />
        </span>
      </span>
    </span>
  );
}
