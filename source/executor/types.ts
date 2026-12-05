
import type { LogLevel } from './log-level.js'

// The logging level is defined in log-level.ts (with its guard and the event filter); re-exported here so types.ts stays the one import home for the wire types.
export type { LogLevel }

export interface GuildConfig {
	entryRole: string
	roles: Record<string, RoleDefinition>
	tools: string[]
	// The guild's concept registry: concept name -> guild-relative path of the concept file. A role's `concepts` list names entries here, and the loader appends each named file's content to that role's system prompt in declaration order (see docs/reference.md "Guild format").
	concepts?: Record<string, string>
	visualization?: VisualizationConfig
}

// The deployment file's schema, what deployment/deployment.json (plus the ORCHESTRATOR_* overrides merged on top) is validated against. The API key is deliberately absent: it is a runtime credential supplied via the ORCHESTRATOR_API_KEY environment variable, never stored in a file or type.
export interface DeploymentFileConfig {
	model: ModelConfig
	executor: ExecutorConfig
	contextPolicy: ContextPolicy
	// Optional deployment-wide default for the run logs' payload detail (docs/reference.md "Logging level"); absent means the built-in default applies.
	logging?: LoggingConfig
}

// The deployment file's optional logging section: the deployment-wide default of the log-level resolution chain, below the per-run choice and the project setting.
export interface LoggingConfig {
	level?: LogLevel
}

// The deployment knobs the executor reads at startup, kept apart from the Guild so a swapped Guild (the Foundry's artifact) never carries the model endpoint, budgets, or context policy. This is the resolved shape LoadedGuild carries: the model is completed at startup (see model-resolution.ts), so engine and web consumers read every model field as a required value.
export interface DeploymentConfig {
	model: ResolvedModelConfig
	executor: ExecutorConfig
	contextPolicy: ContextPolicy
}

// The model section of the deployment file. name and contextWindow are optional here because the model API can also report them; the deployed value is completed at startup from configuration or the model API into ResolvedModelConfig.
export interface ModelConfig {
	name?: string
	apiBase: string
	contextWindow?: number
	// Overrides modality discovery from the model API. Absent means the model API's advertised input modalities decide (see model-resolution.ts).
	supportsImageInput?: boolean
	generation: GenerationConfig
}

// The complete model the executor consumes: every deployment-sourced field is guaranteed present, so a missing value fails at startup instead of surfacing as undefined deep in a run.
export interface ResolvedModelConfig {
	name: string
	apiBase: string
	contextWindow: number
	supportsImageInput: boolean
	generation: GenerationConfig
}

export interface GenerationConfig {
	temperature?: number
	maxTokens?: number
}

export interface ExecutorConfig {
	maxAgentDepth: number
	defaultToolTimeoutSeconds: number
	maxCompactionAttempts: number
	// Fraction of the effective context budget (see context/context-pressure.ts) at which a role receives the one-shot pressure notice asking it to write a handoff brief and finish with context_handoff. Optional; the engine applies a default when unset.
	contextPressureThreshold?: number
	// The guild role the engine invokes to compact a suspended role's conversation: at depth 0 when the entry role crosses the pressure threshold (it has no parent to hand off to), and at any depth when a request is rejected for context size. Optional; when unset, depth-0 pressure falls back to the handoff notice and rejections fall back to the naive in-place backstop.
	contextHandlerRole?: string
	// The guild role the engine invokes to answer an operator inquiry: the run suspends at the safe point and a fresh instance of this role investigates with its tools; its finish-card summary is the answer. Optional; when unset, an inquiry is dropped (logged) rather than answered — a question never kills a run.
	inquiryHandlerRole?: string
	// The deployment-wide default human-involvement level (docs/reference.md "Involvement channel"): the chain's lowest-priority input, below the per-run override and the project setting. Optional; when unset, DEFAULT_INVOLVEMENT applies.
	defaultInvolvement?: InvolvementLevel
	interruptTriggers?: InterruptTriggersConfig
}

// The interrupt platform's cadence configuration. everyToolCalls/everyTokens are the base thresholds; the engine scales them by the run's effort tier (threshold × the tier's factor), so higher-effort runs are checked less often. handlerRole is the guild role the engine invokes on a cadence trigger; planOwnerRole names the role that receives plan modifications (the active chain's rootmost instance of it), falling back to the chain root when absent or not in the chain.
export interface InterruptTriggersConfig {
	handlerRole: string
	everyToolCalls: number
	everyTokens: number
	planOwnerRole?: string
}

export interface ContextPolicy {
	maxToolOutputChars: number
}

export interface HumanFacingText {
	detailed: string[]
	whimsical?: string[]
	friendly?: string[]
}

export interface RoleDefinition {
	systemPrompt: string
	tools: string[]
	// Optional non-empty list of concept names from the guild's top-level `concepts` registry whose file contents the loader appends to this role's system prompt, in declaration order (see docs/reference.md "Guild format").
	concepts?: string[]
	// Optional workspace-relative file paths whose contents are injected into this role's current-context message at depth 0 as untrusted project context (see docs/reference.md "Guild format" and project-docs.ts). A missing or unreadable file is skipped with a notice rather than failing the run.
	projectDocs?: string[]
	label?: HumanFacingText
	description?: HumanFacingText
	workingLabel?: HumanFacingText
}

export interface ToolManifest {
	name: string
	description: string
	parameters: ToolParameter
	humanLabel?: HumanFacingText
	humanDescription?: HumanFacingText
	humanCallLabel?: HumanFacingText
	humanWorkingLabel?: HumanFacingText
}

export interface ToolParameter {
	type: string
	required?: string[]
	properties?: Record<string, ToolParameter>
	additionalProperties?: boolean
}

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool'

export type ImageDetail = 'auto' | 'low' | 'high' | 'original'

export interface ImageReference {
	sha256: string
	mimeType: string
	width: number
	height: number
}

export interface ImageAttachment {
	reference: ImageReference
	detail?: ImageDetail
}

export interface CapturedImage {
	reference: ImageReference
	dataUrl: string
	detail?: ImageDetail
}

export interface LoggedImageReference {
	reference: ImageReference
	detail?: ImageDetail
}

export interface Message {
	role: MessageRole
	content: string
	reasoning?: string | null
	tool_call_id?: string
	tool_calls?: ToolCall[]
	images?: ImageAttachment[]
}

export interface ToolCall {
	id: string
	type: 'function'
	function: {
		name: string
		arguments: string
	}
}

// The LLM caller's request and result types, homed here with the other shared wire types so llm-sse.ts (which produces the results) imports them from here rather than back out of llm.ts.
export interface LlmRequest {
	messages: Message[]
	tools?: ToolManifest[]
	// Streaming tap for turn text: invoked with each recognized payload-text delta as it arrives, and with a `reset` delta immediately before the first delta of every attempt — the first turn and every retry — because a retried stream re-emits its text from zero and a client accumulation must clear. Optional and additive — a caller that omits it simply streams nowhere.
	onDelta?: (delta: LlmStreamDelta) => void
	// Fired once per turn when the model starts producing output — the first reasoning, content, or function-call-arguments delta — even when that attempt later fails and retries.
	// Distinct from onDelta, which excludes function-call arguments and fires for every text delta; a consumer uses this to mark the caller as having resumed work at the first output byte.
	onOutputStart?: () => void
	// Receives the exact final request body once, before the first send, so full-level logging can retain the wire payload (including resolved image data URLs) as sent.
	onRequest?: (body: Record<string, unknown>) => void
}

// One streamed turn-text delta. `reset` is set only on the synthetic empty-content delta that precedes an attempt's first delta, marking that the client's whole accumulation — reasoning and content, not just the named field — must be cleared before appending.
export interface LlmStreamDelta {
	field: 'reasoning' | 'content'
	text: string
	reset?: boolean
}

export interface LlmUsage {
	promptTokens: number
	completionTokens: number
	// Cached prompt tokens reported by the endpoint via usage.prompt_tokens_details.cached_tokens, when present. Already included in promptTokens; split out because cached tokens are billed at a different (usually much lower) rate than uncached prompt tokens.
	cachedPromptTokens?: number
}

// The log-event shape of a call's usage (docs/reference.md "Log events"): the two reported counts plus their sum, with the cached subset carried only when the endpoint reported it. Built by one shared helper so the llm_call, llm_retry, and summarizer_llm_call usage shapes stay identical.
export interface LlmUsagePayload {
	promptTokens: number
	completionTokens: number
	totalTokens: number
	cachedPromptTokens?: number
}

// The token spend of an LLM call's discarded retry attempts: attempts that ran to a completed terminal (billing at least the full prompt) but were thrown away for a degenerate empty response and retried. attempts counts every discarded completed attempt; usage sums the usage those attempts reported and is present only when at least one of them did — a discard where none reported usage carries no usage rather than a fabricated zero, while a reported zero is endpoint data and is kept.
export interface DiscardedRetrySpend {
	attempts: number
	usage?: LlmUsage
}

export type LlmCallResult =
	| {
		kind: 'success'
		content?: string
		reasoning?: string | null
		toolCalls: ToolCall[]
		// The endpoint-reported usage for the call. Absent when the terminal payload carried no usage object at all, so "the endpoint reported nothing" stays distinguishable from a reported zero (the engine's accumulators treat absence as no-report); a present-but-partial usage object still degrades its missing fields to 0.
		usage?: LlmUsage
		// The spend of this call's discarded retry attempts, summed across them (see DiscardedRetrySpend). Absent when no attempt was discarded.
		discardedRetrySpend?: DiscardedRetrySpend
		// The endpoint's finish reason (e.g. "stop", "length", "tool_calls"), so a reviewer can tell why the model stopped emitting. Absent when the endpoint omits the field, so "absent" is distinguishable from a default like "".
		finishReason?: string
	}
	| { kind: 'context_budget_exceeded'; promptTokens: number; contextWindow: number }
	// detail is the endpoint's raw error-response body (bounded; absent when the failure produced no response body, e.g. a connect error), kept out of the message so the human-readable surfaces stay concise while the payload stays reviewable.
	| { kind: 'llm_unavailable'; message: string; detail?: string }
	// A failure of the execution substrate itself: the endpoint could not be reached, answered with an error status, or collapsed its stream. It never becomes a ResultCard; the engine suspends the run at its last durable replay point. detail is log-only and never enters the suspension record.
	| { kind: 'provider_failure'; category: SuspensionCategory; message: string; httpStatus?: number; retryAfterMs?: number; attempts: number; partialOutput: boolean; detail?: string }

// The retry-relevant categories of a model-provider failure. A transient failure may be retried; billing, auth, and request_rejected failures are permanent for the current request and must not be retried. Novel is a failure the classifier cannot place in those known categories; it is retried automatically only until its incident deadline.
export type ProviderFailureCategory = 'transient' | 'billing' | 'auth' | 'request_rejected' | 'novel'

export type SuspensionCategory = ProviderFailureCategory | 'unknown'

// How a failure is handled. Category names the cause; disposition names the policy: human requires an operator, recoverable resumes automatically without a cap, and novel resumes automatically only until its escalation deadline.
export type FailureDisposition = 'human' | 'recoverable' | 'novel'

export type ResumePolicy = 'auto' | 'operator'

// The operator-initiated pause record. message is platform-authored copy; it never carries provider text.
export interface OperatorPauseRecord {
	message: string
	pausedAt: string
}

// The structured, operator-safe reason a run is paused. message is platform-authored copy; provider bodies, URLs, and credentials never reach this record.
export interface SuspensionRecord {
	category: SuspensionCategory
	// Absent only on records persisted before dispositions existed; derive it from category for those.
	disposition?: FailureDisposition
	resumePolicy: ResumePolicy
	message: string
	suspendedAt: string
	autoResumeAfter?: string
	// The moment a novel incident stops auto-resuming and becomes an operator decision. Present only for novel records.
	escalateAfter?: string
	// Cumulative automatic-resume count, kept as diagnostic history across re-suspensions.
	resumeAttempts?: number
}

export type ErrorKind =
	| 'invalid_tool_call'
	| 'unknown_tool'
	| 'invalid_arguments'
	| 'timeout'
	| 'llm_unavailable'
	| 'unavailable'
	| 'context_budget_exceeded'
	| 'context_handoff'
	| 'tool_budget_exceeded'
	| 'loop_detected'
	| 'interrupted'
	| 'compaction_failed'
	| 'permission_denied'

export type ToolResult =
	| { kind: 'success'; data?: unknown; images?: CapturedImage[] }
	| { kind: ErrorKind; message?: string; details?: unknown }

// The outcome of a role invocation: an ordinary result card, or the run-level suspension a provider failure raises. A suspension is not a card and must never be appended to a parent's history. The role boundary tags its ordinary outcome 'card' because the payload is a ResultCard; the tool boundary tags its ordinary outcome 'result' because the payload is a ToolResult. Both share the 'suspended' tag so the suspension channel is unmistakable at either boundary.
export type RoleOutcome =
	| { kind: 'card'; card: ResultCard }
	| { kind: 'suspended'; suspension: SuspensionRecord }
	| { kind: 'operator_paused'; pause: OperatorPauseRecord }

export type ToolExecutionOutcome =
	| { kind: 'result'; result: ToolResult }
	| { kind: 'suspended'; suspension: SuspensionRecord }
	| { kind: 'operator_paused'; pause: OperatorPauseRecord }

export type OperationKind = 'call' | 'return' | 'observe' | 'terminate'

export type ParticipantKind = 'human' | 'interrupt' | 'role' | 'tool'

export interface VisualizationConfig {
	pseudoRoleLabels: Record<string, HumanFacingText>
	operationTemplates: Record<OperationKind, Record<string, HumanFacingText>>
	genericOperationTemplates: Record<OperationKind, HumanFacingText>
	workingTemplates?: Record<string, HumanFacingText>
	// The guild-declared display order for agent roles (docs/visualization.md "Participant ordering"). The executor never hard-codes role names: the views sort role participants by their index here, roles absent from the list sorting after every listed role by name. Names must be declared roles; validateGuildConfig cross-checks that.
	roleOrder?: string[]
}

export interface ResultCard {
	status: 'success' | 'error' | 'needs_clarification'
	summary: string
	artifacts?: string[]
	error?: { kind: ErrorKind; message?: string; details?: unknown }
	// The raw failure payload behind a platform-authored error card (the LLM endpoint's error-response body, bounded), rendered as collapsed technical details and included in copy-raw. Absent on every success card; the engine sets it only from an LlmCallResult that carries one.
	detail?: string
}

// The resolved prior-run lineage and briefing channel for a queue-dispatched run: a genuine continuation carries the prior run's id, operator task, and full visible outcome; a first queue dispatch carries only the interim briefing, with runId omitted so meta.continuesFrom stays honest. The prior run's root snapshot is the primary source of the replayed conversation; the task/summary/status/result/error fields here are the fallback used only when that snapshot is absent. The executor treats it as an opaque channel — it validates, persists the lineage in meta, and builds the entry context's history from the snapshot or the fallback; the Guild decides what the continuation means.
export interface RunContinuation {
	// Present only when the run genuinely continues a prior run; absent for a first queue dispatch. Its root snapshot, when present, supplies the replayed conversation.
	runId?: string
	// The prior operator task, used only by the no-snapshot fallback.
	task: string
	// The prior result summary, used only by the no-snapshot fallback. It may be empty for a result-less terminal; result/status/error carry the complete visible outcome when present.
	summary: string
	// The prior run's terminal status, absent only for a briefing-only continuation. Used only by the no-snapshot fallback, where the result card (or the run-level error kind) still resolves the displayed status when present.
	status?: TerminalRunStatus
	// The prior run's full result card, so the no-snapshot fallback's synthesized assistant turn can render the summary, artifacts, and surfaced error message rather than only the summary; the raw technical detail is deliberately excluded from model history.
	result?: ResultCard
	// The prior run's run-level error (absent when the prior run finished cleanly), surfaced ahead of the result card's error message in the no-snapshot fallback.
	error?: { kind: ErrorKind; message: string }
	// The interim briefing lines about what happened while the task waited in the queue (docs/queueing.md "The interim briefing"), composed by the scheduler and rendered in the current-context message before the task under the same depth-0 gate as the marker. Empty means there is nothing to report and no block is emitted.
	briefing?: string[]
}

export interface RunOptions {
	runId: string
	guildPath: string
	benchmarkPath?: string
	task: string
	effort: EffortLevel
	// The run's human-involvement level (see docs/reference.md "Involvement channel"), resolved at submission.
	involvement: InvolvementLevel
	// The run's logging level (see docs/reference.md "Logging level"), resolved at submission; the run's appendLog writes are filtered at this level.
	logLevel?: LogLevel
	continuation?: RunContinuation
	// Set by the dispatch path (the submission layer's submit — the scheduler is its only caller) when the run was dispatched from the task queue: the mark that gates the pre-write park (docs/queueing.md "Parking: the pre-write rule"). It deliberately does not ride the checkpoint — a boot-resumed run's answer path is /api/answer (blocking), so an untracked run must never park into a question no endpoint can answer. The queue's answer resume restores it explicitly, because that run is answerable through the queue.
	queueTracked?: boolean
}

export type TerminalRunStatus = 'success' | 'error' | 'needs_clarification' | 'interrupted'

// suspended is a resumable pause, not a terminal outcome: it is deliberately excluded from TerminalRunStatus so continuations, settlement, and result surfaces cannot treat it as a finished task.
export type RunStatus = 'running' | 'suspended' | TerminalRunStatus

export interface RunMeta {
	runId: string
	// Optional so an interrupted meta composed from lost run data (the prior meta never landed) omits the field instead of pinning an empty-string sentinel; every other writer carries it from the run's options.
	guildPath?: string
	benchmarkPath?: string
	task: string
	// Optional so a meta missing the field, or a torn meta read, still parses.
	effort?: EffortLevel
	// The run's human-involvement level (see docs/reference.md "Involvement channel"). Optional so a torn meta read still parses.
	involvement?: InvolvementLevel
	// The run's logging level (see docs/reference.md "Logging level"). Optional so a torn meta read still parses.
	logLevel?: LogLevel
	// Set when this run continues a prior finished run: the prior run's id. The lineage is what a follow-on run uses to find the prior run's artifacts.
	continuesFrom?: string
	// 'interrupted' is terminal: the service stopped mid-run and the run could not (or was not chosen to) resume on restart, or the operator terminated a parked run. Startup reconciliation writes it for abandoned runs; the queue's terminate path writes it for a parked run and deletes the checkpoint.
	status: RunStatus
	// Present only while status is 'suspended'; absent on running and terminal metas. A suspended meta carries exactly one of suspension (provider) or pause (operator), no endTime, result, or task error.
	suspension?: SuspensionRecord
	pause?: OperatorPauseRecord
	startTime: string
	endTime?: string
	result?: ResultCard
	error?: { kind: ErrorKind; message: string }
}

// Per-run speed-vs-quality setting. The three tier names are the contract on every wire (API bodies, settings.json, meta.json, checkpoints, the effort_set event); the executor carries and logs the tier but makes no decision about what each tier means — that mapping is Guild-defined.
export type EffortLevel = 'quick' | 'standard' | 'thorough'

// Per-run human-involvement setting. The three level names are the contract on every wire (API bodies, settings.json, meta.json, checkpoints, the involvement_set event); the executor carries and logs the level and composes the level's guidance directive, which the Guild role prompts defer to.
export type InvolvementLevel = 'autonomous' | 'early-engagement' | 'collaborative'

export interface LogEvent {
	timestamp: string
	type: string
	// Monotonic global position in a v2 run log; absent for legacy events. The web window and detail contract addresses v2 events by this value.
	seq?: number
	// Payload properties externalized to content-addressed bodies in a v2 run log, keyed by payload property name. Values are sha256:<hex> refs under the run's bodies/ directory; absent for legacy inline events.
	bodyRefs?: Record<string, string>
	payload: unknown
}
