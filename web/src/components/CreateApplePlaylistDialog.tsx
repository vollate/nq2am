import {
  type FormEvent,
  type RefObject,
  useEffect,
  useEffectEvent,
  useId,
  useReducer,
  useRef,
} from "react";
import { useTranslation } from "react-i18next";
import {
  applePlaylistDialogReducer,
  canSubmitApplePlaylist,
  createApplePlaylistDialogState,
  isApplePlaylistNameValid,
  type ApplePlaylistCreationDraft,
  type ApplePlaylistSourceMetadata,
} from "../../../src/applePlaylistCreation";

interface CreateApplePlaylistDialogProps {
  source: ApplePlaylistSourceMetadata;
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onCancel: () => void;
  onConfirm: (draft: ApplePlaylistCreationDraft) => Promise<void>;
}

const FOCUSABLE_SELECTOR = [
  "button:enabled",
  "input:enabled",
  "textarea:enabled",
  "a[href]",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export function useDialogFocus(
  initialFocusRef: RefObject<HTMLElement | null>,
  returnFocusRef: RefObject<HTMLElement | null>,
  onDismiss: () => void,
) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const dismiss = useEffectEvent(onDismiss);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    initialFocusRef.current?.focus();

    function handleKeyDown(event: KeyboardEvent) {
      const dialog = dialogRef.current;
      if (!dialog || event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        dismiss();
        return;
      }
      if (event.key !== "Tab") return;
      const controls = dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      const first = controls[0];
      const last = controls[controls.length - 1];
      const active = document.activeElement;
      if (!first || !dialog.contains(active) || active === dialog || active === (event.shiftKey ? first : last)) {
        event.preventDefault();
        ((event.shiftKey ? last : first) ?? dialog).focus();
      }
    }

    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.body.style.overflow = previousOverflow;
      const trigger = returnFocusRef.current;
      if (trigger?.isConnected && !trigger.matches(":disabled")) {
        trigger.focus();
      } else {
        // Marking a matched row as no match removes it from the current tab.
        document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
      }
    };
  }, [initialFocusRef, returnFocusRef]);

  return dialogRef;
}

export default function CreateApplePlaylistDialog({
  source,
  returnFocusRef,
  onCancel,
  onConfirm,
}: CreateApplePlaylistDialogProps) {
  const { t } = useTranslation("match");
  const [state, dispatch] = useReducer(
    applePlaylistDialogReducer,
    source,
    createApplePlaylistDialogState,
  );
  const titleId = useId();
  const nameId = useId();
  const descriptionId = useId();
  const nameErrorId = useId();
  const submitErrorId = useId();
  const nameInputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useDialogFocus(nameInputRef, returnFocusRef, cancel);
  const submitInFlightRef = useRef(false);
  const nameInvalid =
    state.nameTouched && !isApplePlaylistNameValid(state.draft.name);

  useEffect(() => {
    nameInputRef.current?.select();
  }, []);

  useEffect(() => {
    if (state.error) nameInputRef.current?.focus();
  }, [state.error]);

  function cancel() {
    if (!state.submitting) onCancel();
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitInFlightRef.current || !canSubmitApplePlaylist(state)) {
      dispatch({ type: "submit_started" });
      return;
    }

    submitInFlightRef.current = true;
    dialogRef.current?.focus();
    dispatch({ type: "submit_started" });
    try {
      await onConfirm({
        name: state.draft.name.trim(),
        description: state.draft.description,
      });
      dispatch({ type: "submit_succeeded" });
    } catch (error) {
      dispatch({
        type: "submit_failed",
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      submitInFlightRef.current = false;
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-slate-950/85 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) cancel();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={state.error ? submitErrorId : undefined}
        aria-busy={state.submitting}
        tabIndex={-1}
        className="flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-hidden rounded-lg border border-slate-600 bg-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-slate-700 px-4 py-3 sm:px-5 sm:py-4">
          <h2 id={titleId} className="text-lg font-semibold text-white">
            {t("createDialog.title")}
          </h2>
          <button
            type="button"
            onClick={cancel}
            disabled={state.submitting}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-xl text-slate-400 transition-colors motion-reduce:transition-none hover:bg-slate-800 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-40"
            aria-label={t("createDialog.close")}
            title={t("createDialog.close")}
          >
            ×
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex min-h-0 flex-col">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 sm:px-5 sm:py-5">
            {state.error && (
              <div
                id={submitErrorId}
                role="alert"
                className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm wrap-anywhere text-red-200"
              >
                {t("createDialog.failure", { error: state.error })}
              </div>
            )}
            <div>
              <label
                htmlFor={nameId}
                className="mb-1.5 block text-sm font-medium text-slate-200"
              >
                {t("createDialog.name")}
              </label>
              <input
                ref={nameInputRef}
                id={nameId}
                type="text"
                required
                aria-required="true"
                value={state.draft.name}
                onChange={(event) =>
                  dispatch({ type: "name_changed", value: event.target.value })
                }
                onBlur={() => dispatch({ type: "name_blurred" })}
                disabled={state.submitting}
                aria-invalid={nameInvalid}
                aria-describedby={nameInvalid ? nameErrorId : state.error ? submitErrorId : undefined}
                className={`w-full rounded-md border bg-slate-950 px-3 py-2 text-base text-white transition-colors placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none sm:text-sm ${
                  nameInvalid ? "border-red-400" : "border-slate-600 focus:border-indigo-400"
                }`}
              />
              {nameInvalid && (
                <p id={nameErrorId} role="alert" className="mt-1.5 text-sm text-red-300">
                  {t("createDialog.nameRequired")}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor={descriptionId}
                className="mb-1.5 block text-sm font-medium text-slate-200"
              >
                {t("createDialog.description")}
              </label>
              <textarea
                id={descriptionId}
                rows={5}
                value={state.draft.description}
                onChange={(event) =>
                  dispatch({
                    type: "description_changed",
                    value: event.target.value,
                  })
                }
                disabled={state.submitting}
                className="w-full resize-y rounded-md border border-slate-600 bg-slate-950 px-3 py-2 text-base leading-6 text-white transition-colors placeholder:text-slate-400 focus:border-indigo-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none sm:text-sm"
              />
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-slate-700 bg-slate-900 px-4 py-3 sm:px-5 sm:py-4">
            <button
              type="button"
              onClick={cancel}
              disabled={state.submitting}
              className="rounded-md border border-slate-600 bg-slate-800 px-3 py-2 text-sm font-semibold text-slate-100 transition-colors motion-reduce:transition-none hover:bg-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {t("createDialog.cancel")}
            </button>
            <button
              type="submit"
              disabled={!canSubmitApplePlaylist(state)}
              className="rounded-md bg-indigo-700 px-3 py-2 text-sm font-semibold text-white transition-colors motion-reduce:transition-none hover:bg-indigo-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {state.submitting
                ? t("createDialog.creating")
                : t("createDialog.confirm")}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
