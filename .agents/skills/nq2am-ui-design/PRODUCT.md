# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

People migrating playlists from QQ Music or NetEase Cloud Music to Apple Music. A user may paste a playlist URL on desktop to review hundreds of tracks and resolve ambiguous candidates, or check an in-progress match and fix a few tracks on a narrow viewport.

## Product Purpose

Help the user answer three questions at every stage. What playlist or track am I looking at? Which tracks matched, failed, or still need my decision? What happens when I trigger the next action (match, retry, Agent match, export, or create Apple Music playlist)? A good interface lets someone move smoothly from fetching a playlist to reviewing edge cases and creating an accurate Apple Music playlist without losing drafts or triggering unintended actions.

## Positioning

The WebUI is the local browser frontend of [nq2am](../../../README.md), served alongside the Express backend (`server/`) and built with React 19, React Router 7, i18next (English and Chinese) and Tailwind CSS v4. Fetching/normalizing tracks, ordinary deterministic matching, optional manual Agent verification, and creating an Apple Music playlist are distinct stages with different side effects and costs. Preserve those distinctions in labels, notices and actions.

## Operating Context

| Goal | Entry | Decision to support |
| --- | --- | --- |
| Fetch or import a playlist | [FetchPage](../../../web/src/pages/FetchPage.tsx) · `/` | Whether to normalize a QQ/NetEase URL or import a portable `.json` playlist file, with provider feedback and preserved URL draft |
| Track and manage jobs | [TasksPage](../../../web/src/pages/TasksPage.tsx) · `/tasks` | Which jobs are running, matched, failed or created; whether to open, retry failed matches, delete selected or clear completed |
| Inspect and clean tracks | [PlaylistPage](../../../web/src/pages/PlaylistPage.tsx) & [TrackTable](../../../web/src/components/TrackTable.tsx) · `/playlist/:id` | Whether track metadata (title, artists, album, album artist) needs inline edits or deletions before starting Apple Music matching |
| Review matches and create playlist | [MatchPage](../../../web/src/pages/MatchPage.tsx), [ReviewCard](../../../web/src/components/ReviewCard.tsx) & [CreateApplePlaylistDialog](../../../web/src/components/CreateApplePlaylistDialog.tsx) · `/match/:id` | Which candidates to choose or reject, which scope to retry or send to the optional Agent, whether to export unmatched tracks, and the final Apple Music playlist name/description |
| Configure accounts, Agent & matcher | [SettingsPage](../../../web/src/pages/SettingsPage.tsx), [AgentSettings](../../../web/src/components/AgentSettings.tsx) & [MatchingSettings](../../../web/src/components/MatchingSettings.tsx) · `/settings` | Which music services are logged in, whether Agent matching uses Codex CLI or an OpenAI-compatible API, alias catalog downloads, and matching/request-pacing preferences |

## Capabilities and Constraints

- Fetching persists the URL draft in `localStorage` so navigating to Settings to log in does not erase user input.
- Matching runs asynchronously on the server; leaving `/match/:id` does not abort it, and the navbar provides a resume link to the active task.
- Ordinary matching never calls an LLM. Optional Agent matching is manually triggered for a user-chosen scope, requires explicit configuration, and must keep Codex quota / compatible-API billing and local log disclosures clear.
- Only verified matches replace results; manual overrides and Agent selections stay distinguishable from automatic matches.
- Creating an Apple Music playlist requires explicit review and confirmation of playlist name and description in a modal dialog.

## Brand Commitments

Use the `nq2am` name cleanly. Keep song titles, artist credits, album names, Apple Music IDs, scores, durations and storefront codes exact so users can verify recordings accurately. Keep provider badges (`QQ Music`, `NetEase`, `Apple Music`) and status badges immediately legible.

## Evidence on Hand

- [README](../../../README.md) and [Agent matching guide](../../../docs/agent-matching.md).
- [Application shell](../../../web/src/App.tsx), [navbar](../../../web/src/components/Navbar.tsx), [API client](../../../web/src/api.ts) and [UI types](../../../web/src/types.ts).
- [Design system](DESIGN.md) and [workflow decisions](references/workflows.md).

## Product Principles

1. Make the next workflow decision obvious in the current context while keeping high-volume track tables and review lists scannable.
2. Favor clear hierarchy, dense readable metadata and unmistakable action states over decorative cards or noisy chrome.
3. Protect user work: preserve drafts across navigation, prevent accidental bulk deletion or unintended Agent runs, and make recovery from errors straightforward.

## Accessibility & Inclusion

Support English and Chinese (`en` / `zh`) cleanly without clipping or awkward wrapping. Support full keyboard navigation (including inline track editing, custom scope dropdowns, tooltips, and dialogs), visible focus indicators, adequate contrast on dark surfaces, and touch-friendly targets on mobile viewports. Pair color with explicit text labels for every match status, connection state and selection state.
