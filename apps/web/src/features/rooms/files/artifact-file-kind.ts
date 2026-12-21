import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { formatBytes } from "@/lib/format-bytes";

import { chatMessages } from "../chat/chat.messages";
import {
  getOfficePreviewExtension,
  officePreviewMediaTypes,
} from "./office-preview-file-metadata";

const archiveExtensions = new Set([
  "7z",
  "bz2",
  "gz",
  "gzip",
  "rar",
  "tar",
  "xz",
  "zip",
]);
const audioExtensions = new Set([
  "aac",
  "flac",
  "m4a",
  "mp3",
  "ogg",
  "opus",
  "wav",
]);
const codeExtensions = new Set([
  "c",
  "cpp",
  "css",
  "go",
  "h",
  "hpp",
  "htm",
  "html",
  "java",
  "js",
  "json",
  "jsx",
  "less",
  "mmd",
  "py",
  "rs",
  "scss",
  "sh",
  "sql",
  "toml",
  "ts",
  "tsx",
  "xml",
  "yaml",
  "yml",
]);
const imageExtensions = new Set([
  "avif",
  "bmp",
  "gif",
  "heic",
  "heif",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
]);
const spreadsheetExtensions = new Set(["csv", "ods", "tsv", "xls", "xlsx"]);
const videoExtensions = new Set(["avi", "m4v", "mkv", "mov", "mp4", "webm"]);
const pdfExtensions = new Set(["pdf"]);
const wordExtensions = new Set(["doc", "docx"]);
const powerpointExtensions = new Set(["ppt", "pptx"]);
const markdownExtensions = new Set(["md", "markdown"]);
const htmlExtensions = new Set(["htm", "html"]);
const textExtensions = new Set(["log", "txt"]);
const knownExtensions = new Set([
  ...archiveExtensions,
  ...audioExtensions,
  ...codeExtensions,
  ...htmlExtensions,
  ...imageExtensions,
  ...markdownExtensions,
  ...pdfExtensions,
  ...powerpointExtensions,
  ...spreadsheetExtensions,
  ...textExtensions,
  ...videoExtensions,
  ...wordExtensions,
  "workflow",
]);

export type ArtifactFileKind =
  | "archive"
  | "audio"
  | "code"
  | "document"
  | "html"
  | "image"
  | "markdown"
  | "pdf"
  | "presentation"
  | "spreadsheet"
  | "video"
  | "workflow";

// A format or app name is the same in every language; a kind is a message.
const fileKindLabels: Record<ArtifactFileKind, Message | string> = {
  archive: chatMessages.fileTypeArchive,
  audio: chatMessages.fileTypeAudio,
  code: chatMessages.fileTypeCode,
  document: chatMessages.fileTypeDocument,
  html: "HTML",
  image: chatMessages.fileTypeImage,
  markdown: "Markdown",
  pdf: "PDF",
  presentation: "PowerPoint",
  spreadsheet: "Excel",
  video: chatMessages.fileTypeVideo,
  workflow: chatMessages.fileTypeWorkflow,
};

export function artifactFileKind(
  filename: string,
  mediaType?: string,
): ArtifactFileKind {
  const separator = filename.lastIndexOf(".");
  const suffix =
    separator >= 0 ? filename.slice(separator + 1).toLowerCase() : "";
  if (!knownExtensions.has(suffix)) {
    const mediaKind = kindFromMediaType(mediaType);
    if (mediaKind) return mediaKind;
  }
  const extension = fileExtension(filename);
  if (extension === "workflow") return "workflow";
  if (pdfExtensions.has(extension)) return "pdf";
  if (wordExtensions.has(extension)) return "document";
  if (powerpointExtensions.has(extension)) return "presentation";
  if (markdownExtensions.has(extension)) return "markdown";
  if (htmlExtensions.has(extension)) return "html";
  if (spreadsheetExtensions.has(extension)) return "spreadsheet";
  if (imageExtensions.has(extension)) return "image";
  if (audioExtensions.has(extension)) return "audio";
  if (videoExtensions.has(extension)) return "video";
  if (archiveExtensions.has(extension)) return "archive";
  if (codeExtensions.has(extension)) return "code";
  return kindFromMediaType(mediaType) ?? "document";
}

export function artifactFileTypeLabel(
  filename: string,
  mediaType: string | undefined,
  t: Translate,
) {
  const extension = fileExtension(filename);
  if (extension === "doc" || extension === "docx") return "Word";
  if (extension === "csv" || extension === "tsv") return "CSV";
  if (textExtensions.has(extension)) return t(chatMessages.fileTypeText);
  const label = fileKindLabels[artifactFileKind(filename, mediaType)];
  return typeof label === "string" ? label : t(label);
}

/** "Markdown · 12 KB", or just the type when the size is unknown. */
export function fileItemDetail(typeLabel: string, sizeBytes?: number) {
  return sizeBytes ? `${typeLabel} · ${formatBytes(sizeBytes)}` : typeLabel;
}

function fileExtension(filename: string) {
  const separator = filename.lastIndexOf(".");
  if (separator >= 0) {
    const extension = filename.slice(separator + 1).toLowerCase();
    if (knownExtensions.has(extension)) return extension;
  }

  for (const token of filename.toLowerCase().split(/[^a-z0-9]+/u)) {
    if (knownExtensions.has(token)) return token;
  }
  return "";
}

function kindFromMediaType(
  mediaType: string | undefined,
): ArtifactFileKind | undefined {
  if (!mediaType) return undefined;
  const normalized = mediaType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (!normalized || normalized === "application/octet-stream") {
    return undefined;
  }
  if (normalized === "application/pdf") return "pdf";
  if (normalized === "text/html") return "html";
  if (normalized === "text/markdown") return "markdown";
  if (
    normalized === "text/csv" ||
    normalized === officePreviewMediaTypes.xls ||
    normalized.includes("spreadsheet")
  ) {
    return "spreadsheet";
  }
  if (
    normalized.includes("presentation") ||
    normalized.includes("powerpoint")
  ) {
    return "presentation";
  }
  if (normalized.includes("wordprocessing")) return "document";
  if (normalized.startsWith("image/")) return "image";
  if (normalized.startsWith("audio/")) return "audio";
  if (normalized.startsWith("video/")) return "video";
  if (
    normalized === "application/zip" ||
    normalized === "application/gzip" ||
    normalized === "application/x-tar"
  ) {
    return "archive";
  }
  return undefined;
}

export type WorkspaceFileIconKind =
  | "archive"
  | "audio"
  | "code"
  | "document"
  | "image"
  | "pdf"
  | "presentation"
  | "spreadsheet"
  | "video"
  | "word";

/** Presentation icon kind shared by file list icons and chat file cover art. */
export function resolveWorkspaceFileIconKind(
  filename: string,
  mediaType?: string,
  explicitKind?: ArtifactFileKind,
): WorkspaceFileIconKind {
  if (/\.(doc|docx)$/i.test(filename)) return "word";
  if (/\.(aiff|aif)$/i.test(filename)) return "audio";
  if (/\.(3gp|rmvb)$/i.test(filename)) return "video";
  const kind = explicitKind ?? artifactFileKind(filename, mediaType);
  if (kind === "markdown" || kind === "html") return "code";
  return kind === "workflow" ? "document" : kind;
}

/** Whether a file is an Excel spreadsheet (.xls / .xlsx) by extension or MIME. */
export function isExcelFile(filename: string, mediaType?: string): boolean {
  const extension = getOfficePreviewExtension(filename);
  if (extension) return extension === "xls" || extension === "xlsx";
  const mime = mediaType?.toLowerCase().split(";", 1)[0]?.trim();
  return (
    mime === officePreviewMediaTypes.xls ||
    mime === officePreviewMediaTypes.xlsx
  );
}
