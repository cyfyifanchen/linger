import { LinkSquare02Icon, PencilEdit01Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";
import { isImeComposition } from "@/lib/ime";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type { RoomDocumentCollaborationSession } from "../room-document-collaboration";
import type { RoomDocumentEditor } from "../room-document-comment-schema";
import { type CanvasDocument, canvasText, readCanvas } from "./canvas-document";
import { canvasStatusKeys, isMailCanvasTarget } from "./canvas-targets";
import { canvasMessages } from "./canvas.messages";

/** A target field's label as the target gave it, or worded in the language. */
function fieldText(t: Translate, text: string | Message<string>): string;
function fieldText(
  t: Translate,
  text: string | Message<string> | undefined,
): string | undefined;
function fieldText(t: Translate, text: string | Message<string> | undefined) {
  return typeof text === "object" ? t(text) : text;
}

const agentEditingQuietMs = 3_000;
const canvasFieldSaveDebounceMs = 300;

/**
 * Reads the canvas header block live and tells whether the Agent is writing:
 * Agents edit through the server, so a remote change to an already loaded
 * canvas while no other person is connected to the Document is theirs.
 */
export function useCanvas(
  editor: RoomDocumentEditor,
  awareness: RoomDocumentCollaborationSession["awareness"] | null | undefined,
) {
  const [canvas, setCanvas] = useState(() => readCanvas(editor.document));
  const [agentEditing, setAgentEditing] = useState(false);
  useLayoutEffect(() => {
    setCanvas(readCanvas(editor.document));
    // The initial sync arrives as remote changes too; only content that
    // changes after the canvas has loaded counts as the Agent writing.
    let loaded = readCanvas(editor.document)
      ? JSON.stringify(editor.document)
      : undefined;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = editor.onChange((changed, { getChanges }) => {
      const next = readCanvas(changed.document);
      setCanvas(next);
      const previous = loaded;
      loaded = next ? JSON.stringify(changed.document) : undefined;
      const remote = getChanges().some(
        (change) => change.source.type === "yjs-remote",
      );
      const othersPresent = (awareness?.getStates().size ?? 0) > 1;
      if (!remote || !previous || previous === loaded || othersPresent) return;
      setAgentEditing(true);
      clearTimeout(quiet);
      quiet = setTimeout(() => setAgentEditing(false), agentEditingQuietMs);
    });
    return () => {
      clearTimeout(quiet);
      unsubscribe?.();
    };
  }, [awareness, editor]);
  return { agentEditing, canvas };
}

/** Hides the header code block in the editor; the header shows it instead. */
export function canvasHiddenBlockRule(scope: string, canvas?: CanvasDocument) {
  return canvas
    ? `[data-knowledge-scope=${JSON.stringify(scope)}] .bn-block-outer[data-id=${JSON.stringify(canvas.blockId)}] { display: none; }`
    : "";
}

export function CanvasHeader({
  agentEditing,
  canvas,
  editable,
  editor,
  sender,
}: {
  agentEditing: boolean;
  canvas: CanvasDocument;
  editable: boolean;
  editor: RoomDocumentEditor;
  sender?: ReactNode;
}) {
  const t = useT();
  const save = (key: string, value: string) => {
    if (!editable) return;
    // Re-read the live header block from editor.document before writing so a
    // delayed or unmount save cannot restore a deleted/replaced header, mutate
    // a newly sent canvas, or clobber concurrent edits to other fields.
    const latest = readCanvas(editor.document);
    if (
      !latest ||
      latest.blockId !== canvas.blockId ||
      latest.target.id !== canvas.target.id ||
      latest.status === "sent"
    )
      return;
    if ((latest.fields[key] ?? "") === value) return;
    editor.updateBlock(latest.blockId, {
      content: canvasText({
        ...latest,
        fields: { ...latest.fields, [key]: value },
      }),
    });
  };
  const mail = isMailCanvasTarget(canvas.target.id);
  const showAgentEditing = agentEditing && canvas.status !== "sent";
  const fields =
    canvas.target.fields.length > 0
      ? canvas.target.fields
      : Object.keys(canvas.fields)
          .filter(
            (key) => !(canvasStatusKeys as readonly string[]).includes(key),
          )
          .map((key) => ({ key, label: key, placeholder: undefined }));

  return (
    <section
      aria-label={t(canvasMessages.canvasLabel, {
        target: canvas.target.label,
      })}
      className="mb-5"
      data-canvas-target={canvas.target.id}
    >
      {!mail || showAgentEditing ? (
        <div className="flex min-h-8 items-center gap-2 text-xs text-app-muted">
          {!mail ? (
            <span className="font-medium text-app-ink">
              {canvas.target.label}
            </span>
          ) : null}
          {!mail ? <CanvasStatus canvas={canvas} /> : null}
          {showAgentEditing ? (
            <span
              className="ml-auto inline-flex items-center gap-1"
              role="status"
            >
              <Icon icon={PencilEdit01Icon} size={14} />
              {t(canvasMessages.agentEditing)}
            </span>
          ) : null}
        </div>
      ) : null}
      {mail ? (
        <div className="mb-1 flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <label className="sr-only" htmlFor="canvas-field-subject">
              {t(canvasMessages.subject)}
            </label>
            <CanvasField
              className="text-[15px] font-semibold"
              editable={editable}
              id="canvas-field-subject"
              onSave={(value) => save("subject", value)}
              placeholder={t(canvasMessages.subject)}
              value={canvas.fields.subject ?? ""}
            />
          </div>
          <span className="shrink-0 text-xs text-app-muted">
            <CanvasStatus canvas={canvas} compact />
          </span>
        </div>
      ) : null}
      <dl>
        {sender ? (
          <div className="flex min-h-11 items-center gap-3">
            <dt className="w-14 shrink-0 text-sm text-app-muted">
              {t(canvasMessages.from)}
            </dt>
            <dd className="min-w-0 flex-1 text-sm text-app-ink [overflow-wrap:anywhere]">
              {sender}
            </dd>
          </div>
        ) : null}
        {fields
          .filter((field) => !mail || field.key !== "subject")
          .map((field) => (
            <div
              className={cn(
                "flex items-center gap-3",
                !mail &&
                  "border-b border-app-border transition-colors duration-150 focus-within:border-app-muted/60 motion-reduce:transition-none",
              )}
              key={field.key}
            >
              <dt className="w-14 shrink-0 text-sm text-app-muted">
                <label htmlFor={`canvas-field-${field.key}`}>
                  {fieldText(t, field.label)}
                </label>
              </dt>
              <dd className="min-w-0 flex-1">
                <CanvasField
                  editable={editable}
                  id={`canvas-field-${field.key}`}
                  onSave={(value) => save(field.key, value)}
                  placeholder={fieldText(t, field.placeholder)}
                  value={canvas.fields[field.key] ?? ""}
                />
              </dd>
            </div>
          ))}
      </dl>
    </section>
  );
}

function CanvasStatus({
  canvas,
  compact = false,
}: {
  canvas: CanvasDocument;
  compact?: boolean;
}) {
  const t = useT();
  if (canvas.status === "editing") return null;
  const label = t(
    canvas.status === "sent" ? canvasMessages.sent : canvasMessages.draftSaved,
  );
  return canvas.link ? (
    <a
      aria-label={label}
      className="inline-flex items-center gap-1 underline-offset-2 hover:underline"
      href={canvas.link}
      rel="noreferrer"
      target="_blank"
    >
      <span
        className={compact && canvas.status === "draft" ? "sr-only" : undefined}
      >
        {label}
      </span>
      <Icon icon={LinkSquare02Icon} size={12} />
    </a>
  ) : (
    <span>{label}</span>
  );
}

function CanvasField({
  className = "text-sm",
  editable,
  id,
  onSave,
  placeholder,
  value,
}: {
  className?: string;
  editable: boolean;
  id: string;
  onSave: (value: string) => void;
  placeholder?: string;
  value: string;
}) {
  const t = useT();
  const [draft, setDraft] = useState(value);
  const draftRef = useRef(value);
  const focused = useRef(false);
  const composing = useRef(false);
  const dirty = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const editableRef = useRef(editable);
  const onSaveRef = useRef(onSave);
  useLayoutEffect(() => {
    editableRef.current = editable;
    onSaveRef.current = onSave;
  });
  // The Agent may rewrite a field while it is shown; keep what is being typed.
  useEffect(() => {
    if (!editable || !focused.current) {
      if (!editable) {
        clearTimeout(saveTimer.current);
        saveTimer.current = undefined;
      }
      draftRef.current = value;
      dirty.current = false;
      setDraft(value);
    }
  }, [editable, value]);
  const flush = () => {
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    if (!editableRef.current || !dirty.current) return;
    dirty.current = false;
    onSaveRef.current(draftRef.current.trim());
  };
  const scheduleSave = () => {
    clearTimeout(saveTimer.current);
    saveTimer.current = undefined;
    if (!editableRef.current || composing.current) return;
    saveTimer.current = setTimeout(() => {
      saveTimer.current = undefined;
      if (!editableRef.current || !dirty.current) return;
      dirty.current = false;
      onSaveRef.current(draftRef.current.trim());
    }, canvasFieldSaveDebounceMs);
  };
  useEffect(
    () => () => {
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
      if (editableRef.current && dirty.current) {
        dirty.current = false;
        onSaveRef.current(draftRef.current.trim());
      }
    },
    [],
  );
  return (
    <input
      className={cn(
        "h-11 w-full min-w-0 truncate border-0 bg-transparent text-app-ink outline-none shadow-none focus:text-clip focus:outline-none focus:ring-0 placeholder:text-app-placeholder",
        className,
      )}
      id={id}
      title={draft || undefined}
      onBlur={() => {
        focused.current = false;
        composing.current = false;
        if (dirty.current) {
          flush();
        } else if (draftRef.current !== value) {
          draftRef.current = value;
          setDraft(value);
        }
      }}
      onChange={(event) => {
        if (!editable) return;
        const next = event.target.value;
        draftRef.current = next;
        dirty.current = true;
        setDraft(next);
        scheduleSave();
      }}
      onCompositionEnd={(event) => {
        composing.current = false;
        if (!editable) return;
        const next = event.currentTarget.value;
        draftRef.current = next;
        dirty.current = true;
        setDraft(next);
        scheduleSave();
      }}
      onCompositionStart={() => {
        composing.current = true;
        clearTimeout(saveTimer.current);
        saveTimer.current = undefined;
      }}
      onFocus={() => {
        focused.current = true;
      }}
      onKeyDown={(event) => {
        // Enter while an input method is composing picks a candidate; it
        // must not save the draft.
        if (event.key === "Enter" && !isImeComposition(event))
          event.currentTarget.blur();
      }}
      placeholder={editable ? placeholder : t(canvasMessages.none)}
      readOnly={!editable}
      value={draft}
    />
  );
}
