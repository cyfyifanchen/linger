import { fireEvent, render, screen } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { defineGlobalProperty } from "@/test/global-properties";

import { isVoiceDocumentSelection } from "../../room-drafts";
import { MessageFileAttachment } from "../../files/message-file-attachment";
import {
  useOptionalVoiceMaterials,
  VoiceMaterialsProvider,
} from "./voice-materials-context";
import { VoiceMaterialsPreview } from "./voice-materials-preview";

const scope = {
  accountId: "account-1",
  roomId: "room-1",
  tenantId: "tenant-1",
};

function EnterVoiceMode({ entered }: { entered: boolean }) {
  const materials = useOptionalVoiceMaterials();
  useEffect(() => {
    materials?.setVoiceModeEntered(entered);
  }, [entered, materials]);
  return null;
}

function renderButton(entered: boolean, filename = "Q3 report.pdf") {
  return render(
    <VoiceMaterialsProvider enabled scope={scope}>
      <EnterVoiceMode entered={entered} />
      <TeamHubRuntimeProvider runtime={createTestTeamHubRuntime()}>
        <MessageFileAttachment
          onOpen={() => {}}
          documentId="doc-report"
          filename={filename}
          versionId="version-1"
        />
      </TeamHubRuntimeProvider>
      <VoiceMaterialsPreview />
    </VoiceMaterialsProvider>,
  );
}

describe("FileVoiceMaterialButton", () => {
  // Voice materials persist in the Room draft; start every case empty.
  beforeEach(() => {
    defineGlobalProperty(window, "localStorage", {
      configurable: true,
      value: createTestStorage(),
    });
  });

  it("adds the whole file as one voice material while Voice Mode is on", () => {
    renderButton(true);

    fireEvent.click(
      screen.getByRole("button", { name: "Add Q3 report.pdf to voice" }),
    );

    expect(
      screen.getByRole("button", { name: "Q3 report.pdf added to voice" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("button", {
        name: "Remove selection from Q3 report.pdf",
      }),
    ).toBeInTheDocument();
  });

  it("puts the icon beside the download action without a second row or nested buttons", () => {
    renderButton(true);
    const button = screen.getByRole("button", {
      name: "Add Q3 report.pdf to voice",
    });
    const file = button.closest("[data-message-file-item]");
    expect(file).not.toBeNull();
    expect(button.parentElement).toBe(
      screen.getByRole("button", { name: "Download Q3 report.pdf" })
        .parentElement,
    );
    expect(button.parentElement?.closest("button")).toBeNull();
    expect(button).toHaveAttribute("title", "Add to voice");
  });

  it("keeps one voice action when a video falls back to its file row", () => {
    renderButton(true, "clip.mp4");
    const voiceButton = () =>
      screen.getByRole("button", { name: "Add clip.mp4 to voice" });
    expect(voiceButton().closest("[data-message-file-item]")).toBeNull();

    fireEvent.error(screen.getByLabelText("clip.mp4"));

    expect(
      voiceButton().closest("[data-message-file-item]")?.parentElement,
    ).toHaveClass("w-(--chat-card-compact-width)");
    fireEvent.click(voiceButton());
    expect(
      screen.getByRole("button", { name: "clip.mp4 added to voice" }),
    ).toBeDisabled();
  });

  it("stays hidden outside Voice Mode", () => {
    renderButton(false);
    expect(screen.queryByRole("button", { name: /to voice/ })).toBeNull();
  });

  it("accepts an empty quote only for a Document material", () => {
    const base = { id: "m1", title: "Q3 report.pdf", quote: "" };
    expect(
      isVoiceDocumentSelection({ ...base, documentId: "doc-report" }),
    ).toBe(true);
    expect(isVoiceDocumentSelection({ ...base, messageId: "message-1" })).toBe(
      false,
    );
  });
});

function createTestStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}
