---
name: nq2am WebUI
description: A focused dark-mode playlist migration workbench for normalizing QQ/NetEase playlists, reviewing Apple Music matches, and configuring matching and Agent workflows.
colors:
  canvas: "#0f172a"
  surface: "#1e293b"
  surface-deep: "#020617"
  text: "#f1f5f9"
  muted: "#94a3b8"
  subtle: "#64748b"
  border: "#334155"
  border-strong: "#475569"
  accent: "#6366f1"
  accent-hover: "#4f46e5"
  on-accent: "#ffffff"
  agent-accent: "#7c3aed"
  agent-accent-hover: "#6d28d9"
  success: "#86efac"
  warning: "#fde047"
  failure: "#fed7aa"
  rejected: "#f5d0fe"
  danger: "#fca5a5"
  danger-fill: "#dc2626"
typography:
  body:
    fontFamily: "system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif"
    fontSize: "14px"
    lineHeight: 1.5
  page-title:
    fontSize: "24px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "-0.015em"
  section:
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.35
  control:
    fontSize: "14px"
    fontWeight: 500
    lineHeight: 1.35
  caption:
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.45
  mono:
    fontFamily: "ui-monospace, 'SFMono-Regular', Consolas, 'Liberation Mono', monospace"
    fontSize: "12px"
    lineHeight: 1.5
rounded:
  control: "6px"
  panel: "8px"
  pill: "9999px"
spacing:
  row: "8px"
  section: "24px"
  pad: "16px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.control}"
    padding: "8px 16px"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    borderColor: "{colors.border-strong}"
    rounded: "{rounded.control}"
    padding: "8px 16px"
  button-agent:
    backgroundColor: "{colors.agent-accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.control}"
    padding: "8px 16px"
  input:
    backgroundColor: "{colors.canvas}"
    textColor: "{colors.text}"
    borderColor: "{colors.border-strong}"
    rounded: "{rounded.control}"
    padding: "8px 12px"
---

# nq2am WebUI design system

## Overview

Use the existing React 19 components and Tailwind CSS v4 ([app.css](../../../web/src/app.css), [index.html](../../../web/index.html)) for the [migration workflows](PRODUCT.md). The shell places a sticky top navigation bar (`h-14`) above a centered `max-w-6xl` working area for playlist input, task lists, track tables, match reports and settings. Keep the current object, match state and primary action immediately identifiable.

## Colors

The app uses a dark slate canvas (`bg-slate-900`, `#0f172a`) with `bg-slate-800` (`#1e293b`) surfaces and `border-slate-700` (`#334155`) boundaries.

| Role | Tailwind tokens | Usage |
| --- | --- | --- |
| Page and surface | `bg-slate-900`, `bg-slate-800`, `bg-slate-950` | App canvas, cards/tables, deep input/modal surfaces |
| Text hierarchy | `text-white` / `text-slate-100`, `text-slate-300`, `text-slate-400` | Headings/primary copy, metadata values, secondary labels (avoid low-contrast `text-slate-500` on `bg-slate-800`/`bg-slate-900` for essential readable copy) |
| Primary workflow action | `bg-indigo-500`, `hover:bg-indigo-600`, `text-white` | Fetch, Match to Apple Music, Create Playlist, Save settings (uses darker indigo-600 on hover to preserve WCAG AA contrast with white text) |
| Agent workflow accent | `bg-violet-600`, `hover:bg-violet-700`, `border-violet-500/30`, `bg-violet-500/10` | Opt-in Agent matching controls and live Agent run panel |
| Match & task statuses | Green (`matched`), Red (`not_found` / `failed`), Fuchsia (`score_rejected`), Yellow (`ambiguous`), Orange (`request_failed`), Pink (`created` / Apple) | Status pills, summary counts and inline error banners — always paired with localized text |

Keep semantic colors consistent across `StatCard`, `ReviewCard`, `MatchPage` table rows, `TaskStatusBadge` and `ProviderBadge`.

## Typography

Use system sans-serif with clean CJK fallback for Chinese and English UI text. Keep numeric counters, progress fractions, scores and durations aligned with `tabular-nums`. Use monospace (`font-mono` / `<code>`) for Apple Music IDs, log paths and exact technical identifiers. Avoid `text-[10px]` / `text-[11px]` micro-copy when normal `text-xs` (12px) keeps metadata legible without inflating density.

## Layout

- Shell width is capped at `max-w-6xl` with `px-4` horizontal padding.
- [Navbar](../../../web/src/components/Navbar.tsx) is sticky at `top-0 z-40` with an exact `56px` (`h-14`) outer border-box height. Sub-page sticky bars in [PlaylistPage](../../../web/src/pages/PlaylistPage.tsx) and [MatchPage](../../../web/src/pages/MatchPage.tsx) sit at `top-14 z-20`, dropdown popups at `z-30`, and modal dialogs at `z-50`.
- Root declares `color-scheme: dark` and synchronizes `<html lang>` with the active `en` / `zh` locale.
- On narrow screens (`390px` and `320px`), avoid horizontal page overflow: wrap action toolbars cleanly, stack split headers and forms, and keep wide tables (`TrackTable`, `MatchPage` All/Matched table) scrollable inside their own container.
- On [MatchPage](../../../web/src/pages/MatchPage.tsx), keep the header, status overview, tab navigation and first actionable item compact enough that users see real track data promptly without wading through excessive stacked chrome.

## Elevation & Depth

Cards, tables and alert banners rely on crisp `1px` borders (`border-slate-700` or tinted semantic borders) rather than heavy drop shadows. Overlays (`CreateApplePlaylistDialog`, Reselect modal, `MatchScopeAction` listbox, `HelpTooltip`) use backdrop blur or elevated `bg-slate-900`/`bg-slate-950` surfaces with clear border contrast, keyboard Escape dismissal, and reachable actions on short viewports.

## Shapes

Use `rounded-md` (`6px`) for buttons, inputs and compact banners; `rounded-lg` (`8px`) for cards, tables, dialogs and primary Fetch controls; `rounded-full` for status/provider pills and the scroll-to-top button.

## Components

- Interactive controls must have clear, consistent `focus-visible` outlines (`focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400`) and adequate hit area (at least 32px height on desktop, comfortably tappable on touch devices).
- Use primary indigo buttons for the single dominant next step, bordered slate buttons for secondary actions (`Export unmatched`, `Clear completed`, `Reselect`, `Show options`), violet only for opt-in Agent actions, and red for destructive actions (`Delete selected`, `Mark as no match`).
- [MatchScopeAction](../../../web/src/components/MatchScopeAction.tsx) pairs a scope listbox with its execute button; keep the two split actions (Retry vs Agent) visually clear and non-colliding on small viewports.
- [TrackRow](../../../web/src/components/TrackRow.tsx) supports inline editing; editing must remain discoverable and operable by keyboard and touch, not solely hidden behind desktop double-click.
- Native `<progress>` elements and custom progress bars should share consistent visual styling, accessible labels, and tabular numeric readouts.

## Do's and Don'ts

Preserve high scannability for long playlists (dozens to hundreds of tracks). Avoid stacking redundant status indicators or repeating identical explanations across helper text and tooltips. Do not let long track titles, Chinese labels or action bars overflow horizontally or bury the primary CTA below excessive vertical padding. Respect `prefers-reduced-motion` for smooth scrolling and animated indicators.
