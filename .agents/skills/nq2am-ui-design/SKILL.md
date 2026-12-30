---
name: nq2am-ui-design
description: Plan, implement or review the nq2am React WebUI. Use for layout, progressive disclosure, information density, visual noise, accessibility and responsive behavior across playlist fetch/import, task management, track editing, Apple Music match review, Agent matching and settings workflows. Skip backend-only or matching-algorithm-only changes without a user-visible effect.
---

# nq2am UI design

Start with the user's current migration task, the affected React component under `web/src/` and the state that led there. Follow the [repository instructions](../../../AGENTS.md), [product workflows](PRODUCT.md) and [visual system](DESIGN.md). Check the linked [Agent matching guide](../../../docs/agent-matching.md) and [API client](../../../web/src/api.ts) when a change affects behavior.

## Decide what belongs on screen

- Name the immediate goal and the current object (source playlist, track list, match report, background task, or provider/Agent configuration). During active matching or Agent execution, live progress and cancellation can be the whole task.
- For a control that moves or hides, identify who needs it, at what moment and how often. Keep primary workflow actions reachable without competing with secondary tools or repeated notices.
- Keep required choices, current scope, unsaved edits, destructive consequences and recovery paths visible. Reveal supporting metadata (score evidence, Agent logs, advanced request throttling) through clear disclosure or dedicated controls. Promote failures, authentication gaps and quota/billing warnings as soon as they matter.
- Preserve explicit decisions. Manual candidate selection, marking a track as no-match, launching optional Agent matching, deleting tasks/tracks, and creating an Apple Music playlist each require an explicit user choice. Keep ordinary matching state, manual overrides, Agent runs and Apple Music creation status distinct.
- Compare how many useful tracks, review cards or settings fields fit before scrolling. Remove repeated explanations, redundant containers and competing emphasis before shrinking controls or sacrificing legibility. Explain any extra steps introduced by collapsing or hiding something.

For a substantial proposal, show the relevant states, what stays visible, the disclosure trigger and the way back. Consult [workflow decisions](references/workflows.md) for the affected surface and [rendered review](references/review.md) for evidence and verification.

## Choose the scope

For review or planning, report findings and recommendations only. Give the affected state, user impact, source location, evidence and smallest practical correction. Distinguish observed behavior from predictions. Leave source, saved settings and running services unchanged.

For implementation, capture a baseline first. Reuse existing components, Tailwind v4 utilities and semantic patterns in `web/src/`. Verify the task and recovery path across desktop and mobile in English and Chinese after editing. Do not add or modify test files or test scripts (per [AGENTS.md](../../../AGENTS.md)).

Use [Impeccable](../impeccable/SKILL.md) in Operate mode as needed. Use the criteria in `critique` for hierarchy, `audit` for accessibility and responsive behavior, `distill` for unnecessary decisions and `quieter` for competing emphasis. Follow nq2am repository rules whenever generic advice would hide a required disclosure, blur ordinary vs Agent matching, or introduce unrequested tests. For [context and scan commands](references/review.md#optional-static-checks), load the guides here and scan the relevant WebUI files. Keep both guides in this skill directory.
