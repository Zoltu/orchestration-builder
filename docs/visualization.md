# Run visualization

The web client renders an in-progress or completed run two ways: a **flow view** (the product surface — a stack-of-rows call graph) and a **sequence view** (the temporal debug surface — a UML-style lifeline diagram). Both read a single shared model, the `InteractionModel`, and neither borrows state from the other. This document captures the design of that model and the two views; the rendering security invariant is covered in [`docs/security.md`](security.md) "Web client rendering pipeline".

## Why a shared model

A run visualization needs to answer one question everywhere: *what is happening right now?* — which call is in flight, which participant is active, which line should animate. Two views that answer the question independently drift: every agreement between them must be forced with a special case, and each special case is tuned to a particular frame rather than being a rule. One shared derivation removes the drift.

The design is structural, not procedural: **one model answers the question once, and both views read that answer.** Every "what is happening right now" question is a pure helper over the model's operation list. The views never re-derive activity, so they cannot disagree.

## The model

The `InteractionModel` (`source/web/static/ts/interaction-model.ts`) is a **timeline of operations** over a set of participants, plus a run status. It is neither a current-state graph nor an event stream: it is the materialized record of what the run did, ordered chronologically, with each operation carrying its own lifecycle. A backend adapter (`source/web/interaction-model-adapter.ts`, served at `GET /api/runs/:id/flow`) turns raw executor `LogEvent`s into an `InteractionModel` and is the single place that knows the executor's event vocabulary; the product views read live data through it, and the dev harness iterates against fixtures fed through the same adapter (see "Backend adapter" below). The live endpoint wraps the model in an entity-diff envelope (deltas with a snapshot fallback) rather than the raw model, so a steady poll transfers only the entities that changed.

```ts
interface Participant {
	id: string                // instance-scoped, unique per invocation — the flow-view node key
	role: string              // role/tool name; 'human' or 'interrupt' for the pseudo-roles; the sequence-view column key
	kind: 'human' | 'interrupt' | 'role' | 'tool'
	roleId?: string           // the executor's role-instance id (role_start's roleId, e.g. "coder-1-2"); 'role'-kind participants only, and every current role_start carries it — the identity the LLM-turn inspector scopes to (see "View click-throughs")
}

interface Operation {
	id: string
	kind: 'call' | 'return' | 'observe' | 'terminate'
	stack: string             // call-stack id; the active stack is the one containing the latest operation
	source: string            // participant id; for observe/terminate this may sit in a different (active) stack than destination
	destination: string       // participant id; never equals source for call/return
	callId: string            // stable invocation id shared by a call and its matching return; observe and terminate carry their operation id
	parentCallId?: string     // the invocation that caused this call; calls only; absent for a root call
	startedAt: string
	settledAt: string | null  // null while in_flight; equals startedAt for observe and terminate (both instantaneous)
	lifecycle: 'in_flight' | 'settled'
	outcome: 'success' | 'error' | 'terminated' | null   // returns only; observe and terminate are always null
	metrics: OperationMetrics | null
}

interface OperationMetrics {
	tokens: number | null              // the invocation's total token bill; null until a usage report folds into the call — never a fabricated zero
	promptTokens: number | null        // the full prompt bill; the cached share below is a subset of it, never additive
	completionTokens: number | null
	cachedPromptTokens: number | null  // the prompt share the endpoint served from its cache; null until a usage reports it
	lastPromptTokens: number | null    // the invocation's current context window size — the LAST turn's promptTokens, assigned (overwritten) per folded usage, never summed; null under the same never-reported rule
	elapsedSeconds: number | null      // call start → matching return, or → now while the invocation is still open; always measured
}

interface InteractionModel {
	participants: Participant[]   // chronological first-appearance order
	operations: Operation[]       // chronological; the index is the sequence-view row
	status: RunStatus
	stacks?: StackRecord[]        // stack roots in push order (oldest first); emitted by producers that track stack pushes
}

interface StackRecord {
	id: string
	root: string                  // the stack's root participant id (the You root, an Interrupt instance, or an inquiry's human asker)
}
```

Every call and return is keyed by `callId`: a call is open until a return names the same id, and its parent is the call named by `parentCallId` — never the preceding event or the innermost open call.
`observe` and `terminate` affect no invocation, so they carry their own operation id in `callId`.
A duplicate start for an id is ignored, and the first terminal wins, so a second return for the same id is ignored.
A terminal with no start is materialized by the adapter as a complete call and return at the terminal timestamp, anchored at the stack root, with no guessed parent.
A model whose operations lack ids is malformed, and an invocation start missing its required `callId` or a nested call missing `parentCallId` is malformed and skipped.
Unsupported or malformed runs never reach the adapter: the run manifest gates every run artifact before the flow endpoint reads a log, and the web run list omits those directories.

A freshly preempted stack (an interrupt has landed but its first call has not) carries no operations yet, so operations alone cannot name it; the optional `stacks` records carry every pushed stack's id and root so the views can show the fresh stack and its root before its first operation lands. When `stacks` is absent (hand-authored models), the helpers derive stack structure from operations and a zero-operation stack renders nothing.

The model carries no display prose — only `role`/`kind` identifiers, counters, costs, timestamps, and a run `status`. Localization is a view concern (see "Labels" below). It also carries no per-call detail bodies: an operation's detail markdown (task text, tool arguments/results, summaries) is fetched on demand from the run's flow endpoint (`GET /api/runs/:id/flow?operation=<id>`; see [`docs/reference.md`](reference.md)) when the inspector opens, because those bodies can be large and would otherwise ride every polled frame. The fetched markdown reaches the DOM only through the sanitized Markdown pipeline.

### Operation kinds

- **`call`** / **`return`** hand off activity between participants. A `call` is `in_flight` from the moment it starts until the callee delegates (a nested `call` lands on the same stack) or its matching `return` lands; a `return` is `in_flight` while its response leg is traveling. The outcome (`success`/`error`/`terminated`) lives on the `return` only — a view that needs a call's eventual outcome pairs the call with its closing return rather than reading a duplicated field.
- **`observe`** is a read-only cross-stack reference: a tool in the active stack reads a participant in a paused stack. It is instantaneous (`settledAt === startedAt`), never affects activity, never enters a call chain, and never animates. The sequence view draws it as a static dashed line with no arrowhead and no terminal node.
- **`terminate`** is a destructive close: a rewind tool in the active stack reverts a target node in a paused stack. Like `observe` it is instantaneous and spans stacks, but unlike `observe` it closes the targeted call (pops it from the open chain), so the node is removed immediately and no separate `terminated` return is needed for that call. It never hands off activity, so the active operation stays the interrupt's own call rather than the terminate.

### Open invocations and the active call chain

`openInvocationsOf` returns every open call on a stack in start order, siblings included.
`callChainOf` returns the narrower active path: from the stack root to the most recently started open leaf, following `parentCallId`, so an open sibling never enters it.
This is what lets a later sibling start beside its parent's other children rather than becoming their descendant.
`activeOperation` focuses the active stack's latest call or return that belongs to that path (or closes the leaf the path just moved back from), and `activeParticipant` returns its destination; `observe` and `terminate` never affect activity.
A return lingers as an in-flight response leg until the caller resumes producing output (`llm_output_start`, its first streamed output in the next turn) or, for a turn with no such event (an old log or an output-less turn), the caller's `llm_call`; it also settles on any other activity-affecting operation on its stack. A duplicate return is ignored: the first return for a `callId` is authoritative.

### Metrics live on calls, never on returns

Per-invocation cost attaches to **`call` operations only**: while a call is open, the backend adapter folds each of the destination role's `llm_call` usage reports into it, plus the `llm_retry` spend that precedes them (discarded retry attempts are real spend on the same invocation — see [`docs/reference.md`](reference.md) "Log events"). Returns carry `metrics: null`; their job is the outcome. A call's `elapsedSeconds` spans its start to the matching return — or to `now` while the invocation is still open, so in-flight nodes read a live elapsed. Every per-participant cost read (flow-node cost lines, the departing overlay, the top-bar strip, the role and participant tooltips) aggregates a participant's **incoming call operations** (`callMetricsByDestination` in `interaction-model.ts`) and pairs that with the completing return's outcome for the status stroke; a reader that summed a call and its return would double count. The run-wide token budgets additionally count `summarizer_llm_call` spend, which creates no participant and touches no flow metrics (the summarizer is not a role turn).

The token counters are `null` until a usage report folds into the call: a tool or `ask_human` call never receives one and stays `null` forever, as does an agent call whose endpoint answered without a usage report — while a reported `{0, 0}` is endpoint data and renders as numbers. `cachedPromptTokens` additionally stays `null` until a usage that reports it folds in (the backend omits the field when unreported). `elapsedSeconds` is different: it is always measured (call start → the matching return, or → now while the call is open), because elapsed time is real time, not reported usage — a sub-second tool call honestly reads `0s`. `lastPromptTokens` is different again: it is an **assignment, not a sum** — each folded usage overwrites it with that turn's `promptTokens`, so it carries the invocation's current context window size (the executor's per-role `lastPromptTokens`, source/executor/engine.ts), and across the per-destination aggregation the latest reported value wins. Display follows the same rules: a big flow node's cost line renders `{time}s · {context} ctx` — the context figure only when usage was reported, the time always measured (e.g. `11s · 12.3k ctx`) — while the small top-bar aggregate nodes and their `<title>`s keep the **cumulative** totals (aggregates are the total-spend story), and the tooltip cards' token rows show the split with null buckets omitted. `promptTokens` is the full prompt bill, and `cachedPromptTokens` is presented everywhere as a **subset of the input** (e.g. "input 11.9k (cached 8.1k)"), never as an additive bucket — the same formatted line `tokenBreakdownText` produces for both the role aggregate card's `total tokens` row and the per-participant card's `tokens` row (which sits above the task/details section).

## The single invariant both views read

> The active stack is the stack of the latest operation, with two refinements: a freshly preempted stack (pushed by an interrupt, carrying no operations yet — the preemption itself is the latest activity) is active on arrival, and a *resolved* stack (its root call has returned) yields activity to the innermost stack still carrying open work, staying active only when no stack carries open work. The active participant is the destination of the active stack's current focus: an in-flight return's destination while its response leg travels, else the innermost open call's destination, else the stack's root when the stack has no operations yet. `observe` and `terminate` never affect activity. A line animates iff it is `in_flight` **and** its stack is the active stack. Every other stack with open calls is *paused*; its lines are static and its participants are not active.

This is the whole rule. Both views read it off the same helpers (`activeStack`, `activeOperation`, `activeParticipant`, `isPaused` in `interaction-model.ts`), so a change to the rule changes both views at once and they cannot drift. The model never flips `lifecycle` on pause — a paused stack's `in_flight` operation stays genuinely `in_flight`; the view freezes its animation, the model does not settle it.

## Interrupts

An interrupt spawns a **new call stack** rooted at a fresh `Interrupt` pseudo-participant instance (instance-per-interrupt, like every role) — with one exception: an operator inquiry roots its stack at a fresh human-asker participant (instance-per-invocation, like the `ask_human` answerer), because the person asking is that stack's caller. The stack begins with a `call` from the stack's root to the role that handles the interrupt (a loop detector, context manager, or inquiry responder); for an inquiry the call's on-demand details carry the operator's question.

Each interrupt is an identified invocation (`callId` `interrupt:<id>`, `parentCallId` the preempted target role).
It pushes a stack and registers that invocation; the handler's `role_start` is its child.
`interrupt_resolved` closes the invocation named by its `callId`; once the stack's root work has returned the frame is popped, and a stack that never recorded an operation is removed from the stack records so a handler that never started does not linger as a fresh preemption.
Invocation identity changes no pause semantics: a paused stack's in-flight operations stay in `in_flight` and only invocations that actually started are closed.

- **Occur at any time, including mid-flight.** A paused stack may carry an `in_flight` operation; the view freezes its animation while the model keeps its `lifecycle` as `in_flight`.
- **Unbounded and nest.** An interrupt can interrupt an interrupt. Each gets a unique `stack` id; activity follows the single invariant above (a fresh preemption is active on arrival; a resolved stack yields to the innermost stack with open work), and fates cascade when stacks resolve inward.
- **The flow view renders each non-terminated stack as a row**: the main run (rooted at the human) is always the top row, and each preempting interrupt stack (rooted at an Interrupt instance, or at the human asker for an inquiry) sits below it in preemption order. Rows never reorder as activity moves — the active stack is conveyed by the pulsing node and marching lines, not by row position. `observe` and `terminate` lines cross from the active stack up into a paused row.
- **The executor emits the `observe` operations.** A handler's read-only cross-role inspection tool logs an `observe` event between its `tool_call` and `tool_result` when it successfully reads a suspended instance, and the adapter matches it to the paused invocation by exact `roleId` and draws it as a cross-row dashed line into the paused row (`terminate` remains a fixture-only kind — no executor tool emits it, and its adapter matches by exact `roleId` when present or by role name only for a role-only event).
- **A paused stack's fate is read off its own operations after the preemption point, not stored as a field** (`fateOf`): **resume** (the next op lands back on the old stack id), **rewind** (a run of `terminated` returns followed by a fresh `call` from an ancestor — backing out a leg and restarting it), or **terminate** (`terminated` returns all the way to the root). A stack with no open calls left is **terminated**; the active stack is **active**.
- **The `interrupt` column/root appears only on first use.** A normal run with no interrupts is not cluttered with an interrupt lifeline. `human` is always present — every run starts with a human-submitted task.

## Labels

Labels are **localization**, and the localization data lives in the **Guild** so a swapped Guild re-flavors the views without a frontend change. The model carries no prose; the resolver (`source/web/static/ts/labels.ts`, a `createLabelResolver(config)` factory) reads three data sources the frontend already loads via `GET /api/config`:

- **Real role labels** — `role.label` on each role definition; `role.workingLabel` carries the active/working-state text (with a `{participant}` placeholder) used when a settled call's destination is doing its own work.
- **Real tool labels** — `tool.humanLabel` on each tool manifest; `tool.humanCallLabel` is a per-tool call-operation template (with `{source}` and optionally `{destination}`) that overrides the generic `role->tool` / `interrupt->tool` operation template; `tool.humanWorkingLabel` is the per-tool working-state text (optionally with `{participant}`) that overrides the generic tool working template.
- **The `visualization` section** (`guild.json`) — `pseudoRoleLabels` for the `human`/`interrupt`/`tools` pseudo-roles the views invent, `operationTemplates` and `genericOperationTemplates` keyed by operation kind and a `sourceKind->destinationKind` discriminator, `workingTemplates` (generic per-participant-kind fallback for the working state when a role/tool has no per-entry `workingLabel`/`humanWorkingLabel`), and `roleOrder` (the guild-declared agent-role display order — see "Participant ordering").

Three tiers serve different audiences:

- **whimsical** — fanciful and reality-disconnected, used to show lively progress rather than report state. Whimsical wins strongly over precise.
- **friendly** — informative and mildly accurate for non-technical users.
- **detailed** — extremely precise for technical users.

Operation labels are templated entries that interpolate the source and destination participant labels (resolved at the same tier). A UI **tier toggle** swaps which tier the views render without touching the model — like locale switching. The fallback chain walks `detailed → friendly → whimsical` (then the title-cased role name), so a guild author who omits a tier still gets a readable line. The per-operation detail markdown (arguments/results/summaries) is not model data at all: it is fetched on demand by the inspector (see "The model" above), so localization never touches it.

The "now" caption distinguishes a call's two phases: the **transit** phase (the line animates, `lifecycle === 'in_flight'`) reads the operation label ("A is calling B…"); the **working** phase (the line goes solid, `lifecycle === 'settled'` — the destination has started producing) switches to the destination's **working label** ("B is planning…" / "Receiving tokens from B"). The working label is per-role (`role.workingLabel`, a `{participant}` template interpolated with the role's own label at the chosen tier); a role without one falls back to `visualization.workingTemplates[kind]` (generic per participant kind); a guild without either falls back to the operation label.

## Per-role accent colors

Every agent role gets its own accent color so nodes read as identity at a glance — most importantly the flow view's top bar, whose small aggregate slots otherwise all look alike. The assignment lives in `source/web/static/ts/run-stage/role-accents.ts` (`createRoleAccentResolver(roleNames)`) and is a pure function of the guild's **full** role list: the names are sorted (and deduplicated), and each takes the curated palette entry at its sorted index, so the same guild always produces the same colors no matter when roles appear or in which order callers resolve them. The resolver is built once per config load — in the app from the same `/api/config` parse that builds the sequence view's column set, in the demo harness from the union of the scenario manifests' participants — and consulted statelessly as participants spawn, so a role's color never shifts mid-run. (Building the resolver from only the roles seen so far is the one way to break that stability; no caller does.)

The palette is a curated, ordered list of ~24 perceptually distinct colors rather than a hue-stepping formula. The earlier golden-angle walk put every color at one fixed saturation and lightness, so a large guild's hues folded onto a few edges and clustered visually; each palette entry now varies hue, chroma, **and** lightness, which keeps the 21-role guild's colors pairwise separated (the minimum OKLab distance is pinned by `source/web/static/ts/run-stage/role-accents.test.ts`). A guild with more roles than the palette has entries extends deterministically: a color's hue is kept and its lightness (and slightly its chroma) steps down by a fixed amount per full cycle. Because those per-cycle floors would eventually fold two cycles onto one clamped color, a colliding index then walks a deterministic (hue, lightness) lattice — skipping reserved hues and every already-assigned color — until it reaches a free one, so no two roles ever share a color (the walk is bounded and throws naming the role if it ever exhausts the lattice).

Three hue families stay reserved so a role color never reads as one of the UI's semantic signals: the error red around 25°, the success green around 147°, and the tool violet around 297°. The anchors are the **measured** OKLCH hues of the shipped tokens in `source/web/static/stylesheets/styles.css` (error `#cf222e`/`#f85149`, success `#1a7f37`/`#3fb950`, tool `#8250df`/`#a371f7`), not the old hand-picked HSL numbers; every palette entry sits outside those families, and the windows are pinned by `source/web/static/ts/run-stage/role-accents.test.ts`. Anything the resolver was not given — the human and interrupt pseudo-roles, the shared tools column, a role outside the guild's config — resolves to `null` and renders the neutral look.

The views apply the accent through an inline `--node-accent` custom property (a fresh style object per node) plus an "accented" modifier class (`flow-node--accented`, `flow-small-node--accented`, `seq-node--accented`); the stylesheet derives the fill wash and border with `color-mix(in oklch, var(--node-accent), …)` against the per-theme node tokens, so one rule set follows all three theme blocks without per-theme accent values. The mix is deliberately strong (24% fill, 70% stroke) so the curated role colors separate at a glance; the rules are declared before the status rules so the status strokes (active/success/error/terminated) still win — identity is accent, status is state, the same ordering discipline as the tool tint.

## Participant ordering

The flow view's top-bar counters and the sequence view's role columns share one deterministic order: `human` (the sequence view's leftmost column), then `interrupt`, then agent roles, then tools. Agent roles sort by the guild-declared `visualization.roleOrder` (a list of declared role names in `guild.json`); a role the list does not name sorts after every listed role, and ties break by role name ascending. Tools sort alphabetically by name. The order is guild **data** — the executor never hard-codes role names — and is validated at load time: `validateVisualizationConfig` requires an array of non-empty, duplicate-free names, and `validateGuildConfig` cross-checks that every listed name is a declared role, failing fast on an unknown name.

Both views apply the order through `source/web/static/ts/run-stage/participant-order.ts` (`createParticipantComparator(roleOrder)`): the flow view sorts a copy of its memoized top-bar slots before layout so the strip's slot order, the slot pixel positions, and the departure animation's role→slot index all agree, and the sequence view sorts its deduped role columns between the fixed human/interrupt columns and the shared tools column. When no order is declared (the demo harness, or before the app's config lands) every role is unlisted, so the fallback is alphabetical role order.

## The two views

Both views are **independent leaves** over the `InteractionModel`: each imports `interaction-model.ts` and the SVG primitives, and neither imports the other. They share the single invariant but project it differently.

- **Flow view** (`source/web/static/ts/run-stage/flow-view.ts`) — projects the model to a stack-of-rows layout. Each row lays its open call chain left-to-right by call depth, with the stack's root participant (`You`, an Interrupt instance, or a human asker) at the leftmost column. A big node's cost line reads `{time}s · {context} ctx` — the invocation's current context window size, not its cumulative bill (see "Metrics live on calls, never on returns"). A return whose source has departed the open chain lingers as a node plus a return edge until the caller's next action. A top-bar strip aggregates every role/tool type that has ever run, with invocation counts and cumulative metrics read from each instance's incoming call operations (see "Metrics live on calls, never on returns"); the small nodes' native `<title>` hover carries the per-role totals, with a cached-tokens note when the role served from cache. A top-bar tile is identity-only: its color comes from its role (accent) or kind (tool violet), never from success/failure state, and a role's failures surface in the role's tooltip card as an errors count (errored invocations over total) instead. Tool nodes read apart from agent nodes everywhere in the view — a main-area row node, a tool type's top-bar slot, and a departing overlay node all carry a kind-based modifier class (`graph-node--tool` / `flow-small-node--tool`, stamped from the participant kind) that the stylesheet colors violet (`--svg-tool-node-*`, calibrated per theme), while agent nodes carry their role's accent hue the same way (an inline `--node-accent` plus a modifier class — see "Per-role accent colors") on the row nodes, the departing overlay, and the top-bar slots; the per-invocation status strokes (success/error/active) still win over either tint on the row nodes and the departing overlay, whose status comes from the completion return and is actionable through the tooltip. Node enter/depart lifecycle is computed by diffing two consecutive model frames (`deriveLifecycle`); a departing node travels from its previous row position to its top-bar slot in the shared SVG coordinate space. The "now" caption (`deriveNowCaption`) and ambient cost strip (`deriveCostStrip`) are pure derivations over the same model frame.
- **Sequence view** (`source/web/static/ts/run-stage/sequence-diagram.ts`) — projects the model to a UML-style lifeline diagram: one column per guild role plus a shared `tools` column, one row per operation in chronological order. The column header is pinned at the top of the scroll container while the sequence body scrolls beneath it, so the role labels stay visible on long timelines. Routing is a pure function of the source and destination columns: distinct columns render a straight arrow; the same column (a same-role cross-instance call) renders a loopback U-turn. Terminal nodes on the tools column carry the same kind-based tint as the flow view (`seq-node--tool`, stamped from the participant kind and colored by the same `--svg-tool-node-*` tokens), so the tool-vs-agent color association is universal across both views — a user learns it once, everywhere nodes render; agent columns' terminal nodes carry their role's accent the same way (see "Per-role accent colors"), and the human/interrupt columns keep the neutral look; the status strokes (active/success/error/terminated) still win over either tint. The inspector (the shared `tooltip.ts` card) opens on hover/click and renders an operation's on-demand details through the sanitized Markdown pipeline.

Animation is layered on top of the settled structure via CSS class hooks the model carries no animation state for. The single invariant governs every motion class: a call/return edge animates iff it is `in_flight` and its stack is not paused — the active stack is never paused, and a resolved stack (its chain is empty) is not paused either, so a resolved stack's final return leg keeps marching in its outcome color while it travels; paused stacks' lines are frozen solid; `observe` and `terminate` never animate. The active participant's node pulses; participants in paused stacks do not.

### Flow layout with invocation identity

The flow view's id-keyed row computes each call's column from its parent's depth plus one; the stack root sits at column 0.
Open siblings share a column and are placed in deterministic lanes per `(stack, depth)` over the visible open set (the open invocations plus the invocation closed by a lingering return), assigned in start order, so `finish`/retry siblings do not shift each other.
A call edge runs from its actual source column to its destination column, not across unrelated nodes.
Rows are stacked with cumulative tops: each row starts below the previous row's full height, including its tallest sibling lane, so a tall row pushes later rows down instead of overlapping them.
Every row uses this parent-depth projection; there is no index-based fallback.

### View click-throughs and the roles-only sequence filter

Two affordances sit on top of the two views (the entry points that make the LLM-turn inspector reachable from the graphs):

- **Click-through** — a *hover* shows the inspector card; a *click* on an agent drills in: clicking an agent's flow node, its top-bar slot, or a message/terminal node whose worker is an agent opens the inspect modal pre-scoped to that instance. The mapping from clicked target to the modal's scope identity is `resolveInspectorScope` (`source/web/static/ts/inspector.ts`): participant targets map through the participant's `roleId`, a participant without a usable instance id contributes no scope, role targets map to the role's most recent instance, and operation targets map to the worker the operation is about (destination for call/observe/terminate, the returning source for a return). Human/tool/interrupt targets are not drill-ins — their clicks keep the hover-card behavior, as do the in-flight `ask_human` row clicks that re-open the question modal. The click-through is app-only today: the inspect modal is mounted by `app.ts` alone (the demo harness has no run-log window to feed it — see "The demo page is a fixture transport, not a sandbox").
- **Roles-only sequence filter** — a toggle next to the flow/sequence view controls filters the sequence render to the agent roles plus the human: participants collapse via `rolesOnlyParticipants` and the frame via `rolesOnlyModel` (`source/web/static/ts/interaction-model.ts`), pure helpers both shells consume. An operation survives only when every participant it references survives, so tool call/return legs, tool-sourced `observe`/`terminate` rows, and synthetic-interrupt-rooted preemptions drop while the agent↔agent and agent↔human chains (including the `ask_human` exchange) stay readable. The filter is a lens on the one surface: the now caption, cost strip, and flow view keep reading the full model.

## Task identity and task history

The Watch screen opens with a task-identity header above the stage, in both the flow and sequence modes (the header is a sibling of the stage toggle, so switching views never moves or duplicates it). It answers what task the viewed run belongs to and what the operator last said. The generated summary or deterministic identity title/description, the effort and involvement badges, the task fields, and lineage chips are rendered here. The flow and sequence stages do not repeat a lineage line; the header is the Watch screen's only lineage statement.

The deterministic identity comes from the task thread (`GET /api/runs/:id/thread`, backed by the run's per-run journal): the current task, or the original when no current task exists, supplies the title (first non-empty line, Markdown scaffolding stripped, 80 characters) and description (first paragraph, 600 characters), with `Run <id>` as the fallback when no task text exists. The header shows "Original task" (when it differs from the current task), "Current task", and "Feedback" in that order. Feedback is the newest human answer, operator inquiry, or plan change and is omitted when there is none or it matches the current task. All three fields use the same clickable row style, render their prose through the sanitized Markdown pipeline, clamp to three visible lines, and open the task-history drawer scrolled to their matching entry. Lineage chips show the continuation and resume counts; an incomplete or truncated lineage adds a warning chip whose tooltip names the missing parent, the truncation reason, or the incomplete resume count.

The header prefers the generated summary only when `summaryState` is `ready`; otherwise it renders the deterministic identity. While a summary is pending it shows a "Summarizing…" status beside the title, and a failed summary quietly falls back to the deterministic identity rather than showing stale prose. While the thread is loading or unreadable, the header uses the selected run view's task, then the run-list label, then the run id, so it is never blank. The header also shows the selected run's effort and human-involvement as small accent badges with hover descriptions, omitting a level when it is absent. The levels come from the selected run view when its run id matches, then the matching run-list summary, then the matching task-thread per-run info; every source is matched to the selected run id, so another run's levels never appear while the current one is loading.

The task-history drawer is the human↔orchestrator thread, rendered from the same journal-backed thread the header uses. While it is absent the drawer shows the no-run, loading, or retryable error state, and an empty thread shows "No task turns recorded yet." Entries group by run in thread order with the root run first and the current run last, each group headed "Run N of M", its run id, and root/current tags. Each group also shows that run's own effort and involvement badges, because a continuation can change the levels; a group with no per-run metadata shows none. Human and orchestrator turns render their text and context through the sanitized Markdown pipeline; system markers render as plain text with their marker kind, and every machine field (actor, label, status, outcome, timestamp, run id) stays a text node. Consecutive "Resumed" system cards collapse into one subtle line — "Resumed n times over x seconds/minutes/hours/days" — with the span rounded to the nearest unit; a lone resume keeps its normal card. The drawer loads the latest page first, pins the initial task even when it falls outside the page window, and offers "Load older turns" while `pagination.hasMoreOlder`; the control has loading and retry states, older pages merge by id and sequence, and a sequence gap detected after a latest poll resets the drawer to the contiguous latest page and re-exposes older loading instead of leaving an unreachable middle. Human-facing text is returned in full, so the old "Some turn text was shortened" notice no longer occurs; "Older turns were omitted" remains only for genuinely incomplete or duplicate journal data, not pagination. The lineage warning remains. A pending summary shows "Summarizing…"; a failed one shows "Summary unavailable." with a retry action. The Close button, the backdrop click, and Escape all dismiss the drawer, with Escape closing the topmost overlay first. Dragging the drawer's left edge resizes its width within the viewport.

## Dev harness

The dev iteration surface is `source/web/static/demo.html` + `source/web/static/ts/demo.ts`, which fetch frames derived server-side from event-stream fixtures (`source/web/demo-fixtures.ts`) fed through the real adapter — the same `LogEvent` → `InteractionModel` derivation `GET /api/runs/:id/flow` runs — so the harness exercises the product's data path rather than hand-authored model frames. The scenarios cover single-role completion, delegation chains, instance-per-invocation retries, deep call trees, pending questions (`ask_human`), an operator inquiry answered on a preempting human-asker stack, detected-loop interrupts, nested interrupts (two and three stacks coexisting), and the three interrupt fates (resume / rewind / terminate). (The hand-authored model-frame scenarios in `source/web/static/ts/scenarios.ts` remain as the in-memory test bed the view-module unit tests render.) The harness exposes a scenario select, frame scrubber, play/pause, theme toggle, and the label-tier toggle. The harness deliberately does not use the live token stream (see [`docs/reference.md`](reference.md) "Live token stream") — it replays recorded frames, and the live partial rendering lives in the run view's inspector modal only. What the harness may own, what it must inherit by import, and the manual drift check that holds it to that line are fixed in "The demo page is a fixture transport, not a sandbox" below.

## The demo page is a fixture transport, not a sandbox

The demo page exists to exercise the **production UI components** against recorded scenario frames — it is the transport that feeds fixtures into the real components, not a sandbox with its own copy of them. Everything a viewer sees or interacts with comes from the shared static modules the run view uses: the view modules and the model helpers they read (`run-stage/index.ts`, `interaction-model.ts`), the label resolver (`labels.ts`), the sanitized Markdown pipeline (`markdown-render.ts` over `markdown.ts`), the inspector derivations and tooltip machinery (`inspector.ts`, `tooltip.ts`), the operation-details controller (`operation-details.ts`), the modal components (`question-modal.ts`, `result-modal.ts`), and the shared clipboard leaf (`clipboard.ts`), with the run-stage SVG primitives (`run-stage/svg-primitives.ts`) beneath them. A behavior the demo shows wrong is therefore a bug in a shared module or in `app.ts`, and the fix belongs there — never patched around in `demo.ts`.

What `demo.ts` may own is the harness around those components:

- **Playback chrome** — the scenario select, frame scrubber, play/pause, jump-to-active, and the view/theme/label-tier toggles.
- **The fixture transport** — fetching `/api/demo/scenarios` and the `/api/demo/flow/:scenario/:frame` frames the adapter derives server-side (see "Backend adapter" below).
- **Container DOM construction** — the containers the shared components mount into, and the DOM-producing `h` factories that stand in for the product client's hyperapp renderer.
- **Fixture-specific descriptor synthesis** — demo frames carry no real result fields, so `deriveDemoResultDescriptor` synthesizes the terminal-result descriptor from the frame's status rather than inventing scenario-specific prose.
- **The debug text view** — the model's raw projection behind its toggle, the one surface the product client has no counterpart for.
- **Sequence-container scroll handling** — the deliberate app-only/demo-only split: the live view follows new content with `scroll-follow.ts` because only live polling grows content between user actions, while the harness's scroll handling (jump-to-active, preserving `scrollTop` across a frame rebuild) belongs to its playback chrome because frames are navigated, not streamed.

What it must never do is reimplement shell behavior the shared modules already carry — the tooltip machinery (`tooltip.ts`, `inspector.ts`), the operation-details caching (`operation-details.ts`), the modal components (`question-modal.ts`, `result-modal.ts`). When shell behavior changes in `app.ts` and the shared modules, the demo inherits the change by importing, not by copying: a copy renders correctly the day it is made and drifts silently at the next shell change.

### Reviewer checklist for demo drift

No automated check guards this contract, and that is a considered decision: a mechanical drift check would be hole-prone — an import graph cannot tell a faithful import from a divergent re-derivation one inline callback away, and a rendered-output diff pins only what a snapshot thought to pin. The check is manual and is part of reviewing any change that touches `app.ts` or a shared static module:

1. Check `demo.ts` imports the touched behavior rather than reimplementing it.
2. Render a demo frame side-by-side with a live run view and compare.
3. Confirm new shell features ship to both shells or are explicitly demo/app-only with a reason (the scroll split above is the current example of the latter).

## Backend adapter

The backend adapter (`source/web/interaction-model-adapter.ts`) produces the `InteractionModel` from the executor's `LogEvent` stream and is the single place that knows the executor's event vocabulary. The product UI reads it live at `GET /api/runs/:id/flow` (and the `/api/run/flow` alias); the dev harness iterates against the same derivation by feeding fixture event streams through it (`GET /api/demo/flow/:scenario/:frame`). The live endpoint ships the model inside an entity-diff envelope (deltas with a snapshot fallback) rather than the raw model, so a steady poll transfers only the changed entities; the demo fixture route serves the model directly. The view modules never parse log events themselves, so a change to the executor's event vocabulary lands in exactly one place.

The adapter builds an identity-keyed graph.
A start event creates a participant and a call keyed by `callId`, parented to `parentCallId`; a terminal closes exactly the invocation its `callId` names.
Role calls, tool calls, asks, and interrupts all participate: `role_start` is keyed `role:<roleId>` and parented to the caller role (or to the interrupt for a handler); `tool_call` is keyed `tool:<id>` and parented to the invoking role; `ask_human` is keyed `tool:<questionId>` and parented to the asking role; an `interrupt` is keyed `interrupt:<id>` and parented to the role it preempts, and its handler role is parented to that interrupt.
For an identified start, parentage never comes from event order in this path.
A `role_finished` with `paused: true` is a pause marker and does not close the role invocation; the true terminal arrives on the answer resume.
A `needs_clarification` finish without `paused` is an ordinary terminal, so only a finish that actually pauses the run stays open.
A terminal without a start materializes a complete call and return at the terminal timestamp from the stack root, without guessing a parent.

An invocation start missing its required `callId`, or a nested call missing its `parentCallId`, is malformed and skipped; parentage is never inferred from operation adjacency.

An interrupt pushes a fresh stack rooted at an interrupt participant (or a human asker for an inquiry); the interrupt invocation itself has no call operation, so the handler's role call is the row's first edge.
`interrupt_resolved` closes the invocation named by its `callId` and pops the stack when its root work has returned, removing the stack record when it never recorded an operation.
