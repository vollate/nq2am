import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { MATCH_SCOPES, type MatchRetryScope } from "../../../src/matchFilters";

type Props = {
  scope: MatchRetryScope;
  counts: Record<MatchRetryScope, number>;
  onScopeChange: (scope: MatchRetryScope) => void;
  onAction: () => void;
  scopeLabel: string;
  actionLabel: string;
  title: string;
  disabled: boolean;
  actionDisabled?: boolean;
  tone?: "agent" | "retry";
};

/** Shared scope picker keeps Agent and ordinary Retry groups and behavior identical. */
export default function MatchScopeAction({
  scope, counts, onScopeChange, onAction, scopeLabel, actionLabel, title,
  disabled, actionDisabled = false, tone = "retry",
}: Props) {
  const { t } = useTranslation("match");
  const [open, setOpen] = useState(false);
  const [focusedOption, setFocusedOption] = useState(scope);
  const currentScopeText = t(`retry.scopes.${scope}`, { count: counts[scope] });
  const optionsId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const options = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (open) options.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
  }, [open]);

  return (
    <div className="flex w-full rounded-md border border-slate-600 bg-slate-900 tabular-nums sm:w-auto">
      <div
        className="relative min-w-0 flex-1 sm:flex-none"
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setOpen(false);
            trigger.current?.focus();
          } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault();
            if (!open) { setOpen(true); return; }
            const buttons = Array.from(options.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []);
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
              : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
            buttons[next]?.focus();
          }
        }}
      >
        <button
          ref={trigger}
          type="button"
          onClick={() => setOpen((value) => !value)}
          disabled={disabled}
          className="flex h-full w-full items-center justify-between gap-1 rounded-l-md bg-slate-900 px-2 py-2 text-left text-sm font-medium text-slate-100 transition-colors hover:bg-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none sm:min-w-36 sm:gap-2 sm:px-3"
          aria-label={`${scopeLabel}: ${currentScopeText}`}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-controls={optionsId}
        >
          <span className="wrap-anywhere">{currentScopeText}</span>
          <svg viewBox="0 0 16 16" className={`size-4 shrink-0 text-slate-400 transition-transform motion-reduce:transition-none ${open ? "rotate-180" : ""}`} aria-hidden="true">
            <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
        {open && (
          <div
            ref={options}
            id={optionsId}
            role="listbox"
            aria-label={scopeLabel}
            className="absolute left-0 z-30 mt-1 max-h-60 w-56 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-md border border-slate-600 bg-slate-900 py-1"
          >
            {MATCH_SCOPES.map((option) => (
              <button
                key={option}
                type="button"
                role="option"
                aria-selected={scope === option}
                tabIndex={option === focusedOption ? 0 : -1}
                onFocus={() => setFocusedOption(option)}
                onClick={() => { onScopeChange(option); setOpen(false); trigger.current?.focus(); }}
                className={`flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 focus-visible:ring-inset motion-reduce:transition-none ${scope === option ? "bg-indigo-500/15 text-indigo-100" : "text-slate-200 hover:bg-slate-800 hover:text-white"}`}
              >
                <span>{t(`retry.scopes.${option}`, { count: counts[option] })}</span>
                {scope === option && <span className="text-indigo-300" aria-hidden="true">✓</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      <button
        type="button"
        onClick={() => { setOpen(false); onAction(); }}
        disabled={disabled || actionDisabled || counts[scope] === 0}
        className={`max-w-[54%] rounded-r-md border-l border-slate-600 px-2 py-2 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none sm:max-w-none sm:px-4 ${tone === "agent" ? "bg-violet-600 text-white hover:bg-violet-700" : "bg-slate-700 text-slate-100 hover:bg-slate-600"}`}
        title={title}
      >
        {actionLabel}
      </button>
    </div>
  );
}
