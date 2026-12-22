import type { ReactNode } from "react";
import { Link } from "react-router";
import { SegmentedTabs } from "@/components/ui/segmented-tabs";
import type { Message } from "@/i18n/messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { voiceSettingsMessages as m } from "./voice-settings.messages";

/** Where voice runs: cloud providers, or models on the Human's Computer. */
export type VoiceSource = "cloud" | "local";

/**
 * Shared Local / Cloud segmented tabs matching Settings › Models'
 * ModelSourceTabs. The tabs only change the view; the dot marks the source
 * in use.
 */
export function VoiceSourceSwitch({
  active,
  disabled = false,
  onChange,
  value,
}: {
  active?: VoiceSource;
  disabled?: boolean;
  onChange: (next: VoiceSource) => void;
  value: VoiceSource;
}) {
  const t = useT();
  const options: readonly {
    id: VoiceSource;
    label: string;
  }[] = [
    { id: "local", label: t(m.sourceLocal) },
    { id: "cloud", label: t(m.sourceCloud) },
  ];
  return (
    <SegmentedTabs
      disabled={disabled}
      items={options.map((option) => ({
        id: option.id,
        label: option.label,
        wrap: (tab) => (
          <span className="inline-flex" data-voice-source={option.id}>
            {tab}
          </span>
        ),
      }))}
      label={t(m.voiceModeLabel)}
      marked={{ id: active, label: t(m.statusInUse) }}
      onChange={onChange}
      value={value}
    />
  );
}

export function VoiceSettingsLink({
  children,
  tenantId,
  setupComputerId,
}: {
  children: ReactNode;
  tenantId: string;
  setupComputerId?: string;
}) {
  const page = setupComputerId
    ? `models?computer=${encodeURIComponent(setupComputerId)}&tab=local`
    : "computers";
  return (
    <Link
      className="font-medium text-foreground underline underline-offset-2 hover:text-app-info focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      to={`/t/${encodeURIComponent(tenantId)}/settings/${page}`}
    >
      {children}
    </Link>
  );
}

export function VoiceUnavailableMessage<Code extends string>({
  code,
  computerId,
  messages,
  tenantId,
}: {
  code: Code | "TOOL_NOT_INSTALLED" | undefined;
  computerId: string;
  messages: Record<Code | "TOOL_NOT_INSTALLED", Message<string>>;
  tenantId: string;
}) {
  const reason =
    code && Object.hasOwn(messages, code) ? code : "TOOL_NOT_INSTALLED";
  return (
    <RichMessage
      message={messages[reason]}
      tags={{
        link: (text: ReactNode) => (
          <VoiceSettingsLink
            tenantId={tenantId}
            setupComputerId={
              reason === "TOOL_NOT_INSTALLED" ? computerId : undefined
            }
          >
            {text}
          </VoiceSettingsLink>
        ),
      }}
    />
  );
}
