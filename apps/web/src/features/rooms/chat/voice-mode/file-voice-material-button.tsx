import { QuoteDownIcon, Tick02Icon } from "@hugeicons/core-free-icons";
import { CardIconButton } from "../../cards/card-shell";
import { Icon } from "@/components/ui/icon";
import { useOptionalVoiceMaterials } from "./voice-materials-context";
import { useT } from "@/i18n/use-translation";
import { voiceChatMessages as m } from "./voice-chat.messages";

export function FileVoiceMaterialButton({
  documentId,
  filename,
  versionId,
}: {
  documentId: string;
  filename: string;
  versionId?: string;
}) {
  const t = useT();
  const materials = useOptionalVoiceMaterials();
  // Files need a Document grant, which only their own Room's composer gives.
  if (!materials?.voiceModeEntered || !materials.acceptsDocuments) return null;
  const added = materials.materials.some(
    (item) => item.documentId === documentId && !item.quote,
  );
  const label = t(added ? m.fileAdded : m.addFile, { filename });
  return (
    <CardIconButton
      aria-label={label}
      title={t(added ? m.addedToVoice : m.addToVoice)}
      data-file-voice-material
      disabled={added}
      onClick={() =>
        materials.addSelection({
          documentId,
          quote: "",
          title: filename,
          ...(versionId ? { versionId } : {}),
        })
      }
      type="button"
    >
      <Icon icon={added ? Tick02Icon : QuoteDownIcon} size={16} />
    </CardIconButton>
  );
}
