# Review the rendered WebUI

## Get a representative state

Identify the route and UI branch from [App.tsx](../../../../web/src/App.tsx). Choose realistic synthetic data for the surface under review. An empty state, a long 100+ track match report with mixed statuses, an active Agent run, and a populated Settings page each expose different layout and usability issues.

- The [Vite development server](../../../../web/vite.config.ts) proxies `/api` to `http://localhost:3001`. For visual or browser reviews, use an isolated preview with intercepted `/api/*` responses matching [api.ts](../../../../web/src/api.ts) and [types.ts](../../../../web/src/types.ts). Keep personal cookies, real Apple Music credentials and private playlists out of screenshots and reports.
- Use consistent synthetic datasets across before/after comparisons. For MatchPage, include matched, ambiguous (with multiple candidates, bridged storefront, explicit badge and duration delta), score_rejected, request_failed, not_found and an AgentAttempt. For TasksPage, include fetched, matching (with progress), matched, match_failed (with error) and created tasks.
- For build verification, run `pnpm run build:web` (which runs `tsc --noEmit && vite build` inside `web/`). Per [AGENTS.md](../../../../AGENTS.md), do not add or modify unit tests, test fixtures or test scripts.

## Check signal and density

- At desktop (`1280×900`) and mobile (`390×844` and `320px`) widths, measure how much vertical space is consumed by the navbar, sticky sub-bars, banners, action rows and stat cards before the user reaches the first actionable track or form control.
- Ask what the user loses if a border, badge, helper sentence or wrapper disappears. Remove visual clutter and repeated copy before shrinking text or hit targets.
- Check interactive accessibility: visible `focus-visible` states on every button/link/input/tab/checkbox; accessible names on checkboxes, icon-only close/top buttons and table edit controls; proper `role="dialog"` / `aria-modal="true"` / focus management / Escape dismissal on modals (both CreateApplePlaylistDialog and Reselect modal); proper `role="tablist"` / `role="tab"` / `aria-selected` semantics on MatchPage tabs; keyboard and touch operability of inline editing in `TrackRow` and tooltips in `MatchingSettings`.
- Check English (`en`) and Chinese (`zh`) side by side. Verify CJK labels, long playlist names, long error strings and split `MatchScopeAction` controls do not clip, collide or cause horizontal page overflow.
- Check contrast on dark surfaces (`bg-slate-900`, `bg-slate-800`): verify muted labels (`text-slate-500` on `bg-slate-800` often fails WCAG AA contrast), error messages, disabled vs enabled clarity, and `prefers-reduced-motion` handling.

## Optional static checks

From the repository root, load the guides by targeting this skill, and run static detection against `web/index.html` and `web/src`:

```sh
.agents/skills/impeccable/scripts/impeccable context --target '.agents/skills/nq2am-ui-design/SKILL.md'
.agents/skills/impeccable/scripts/impeccable detect --json 'web/index.html' 'web/src'
```

Treat detector results as leads, not automatic defects. Verify each finding directly in the source files (and rendered views when available). Report the exact states checked, file paths and line numbers, user impact, and smallest practical fix. For review-only requests, report findings without modifying source files.
