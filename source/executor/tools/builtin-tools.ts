import { createToolError, isErrorKind } from '../errors.js'
import type { RoleOutcome, Message, ResultCard, ToolResult } from '../types.js'
import { stripReasoning } from '../context/index.js'
import { imageCharEquivalent } from '../images/image-estimate.js'
import { indexRoleMessages, readMessageWindow, searchRoleBlocks, MAX_SEARCH_MATCHES, RECENT_TOOL_CALLS_LIMIT, type InspectionField, type RecentToolCall } from '../role-inspection.js'
import type { InterruptActionKind, RoleRegistry, RoleRegistryEntry } from '../role-registry.js'
import { isObject } from '../validation.js'
import { optionalPositiveInt } from './shared.js'
import type { AnyToolHandler, ToolHandler } from './tool-dispatch.js'
import { selectHumanQuestionPresentation, type HumanBackend } from '../human-backend.js'
import { askHumanPayload, type ToolInvocation } from '../invocation.js'
import { logEvent } from '../engine-state.js'
import type { ProtectedPrefixLength, RoleState } from '../state.js'
import type { AppendLog } from '../persistence.js'
import type { RunParkTracker } from '../park-state.js'

export interface BuiltInToolContext {
	spawnAgent(roleName: string, task: string): Promise<RoleOutcome>
	// Continues a finished child as a new instance seeded from its persisted conversation. comment, when present, is appended to the seed; roleId disambiguates among several finished instances of the same role name.
	continueAgent(roleName: string, comment: string | undefined, roleId: string | undefined): Promise<RoleOutcome>
	roleState: RoleState
	humanBackend: HumanBackend
	contextWindow: number
	roleRegistry: RoleRegistry
	// The instance id of the role these handlers belong to. Cross-role tools reject a caller that targets itself: a caller is active, and cross-role targets must be suspended — self-edits go through the target-free self path.
	ownRoleId: string
	// The run's filtered log emitter: the ask_human park path emits the event itself because the human backend is never called and so never logs.
	appendLog: AppendLog
	// The run-scoped park state (docs/queueing.md "Parking: the pre-write rule"): a pre-write ask parks the run instead of blocking.
	parkTracker: RunParkTracker
	// The flagged instance this invocation serves as an interrupt handler (EngineContext.handlerOf), when the role runs as one. trigger_interrupt refuses any other target: only the flagged entry's interruptAction is consumed by the loop-check resolution, so a decision parked on another entry would sit unapplied and fire out of context at that entry's next loop check.
	handlerOf?: string
	// The identity the engine allocated for this dispatch.
	invocation: ToolInvocation
}

interface FinishValidationSuccess {
	kind: 'success'
	card: ResultCard
}

interface FinishValidationError {
	kind: 'error'
	result: ToolResult
}

export type FinishCardParseResult =
	| { kind: 'success'; card: ResultCard }
	| { kind: 'error'; message: string }

// The shared finish-argument validation: the finish tool and a standard-level replay of an already-recorded finish both parse the same arguments, so a replayed card cannot disagree with the live one.
export function parseFinishArguments(args: Record<string, unknown>): FinishCardParseResult {
	const statusValue = args['status']
	if (statusValue !== 'success' && statusValue !== 'error' && statusValue !== 'needs_clarification') {
		return { kind: 'error', message: 'status must be success, error, or needs_clarification' }
	}

	const summaryValue = args['summary']
	if (typeof summaryValue !== 'string') {
		return { kind: 'error', message: 'summary must be a string' }
	}
	// A whitespace-only summary would finalize the role with a success card that says nothing, so it is rejected like a missing one.
	if (summaryValue.trim() === '') {
		return { kind: 'error', message: 'summary must be a non-empty string' }
	}

	let artifactsValue: string[] | undefined
	const artifactsRaw = args['artifacts']
	if (artifactsRaw !== undefined) {
		if (!Array.isArray(artifactsRaw) || !artifactsRaw.every((a): a is string => typeof a === 'string')) {
			return { kind: 'error', message: 'artifacts must be an array of strings' }
		}
		artifactsValue = artifactsRaw
	}

	let errorValue: ResultCard['error']
	const errorRaw = args['error']
	if (statusValue === 'error' && errorRaw !== undefined) {
		if (!isObject(errorRaw)) {
			return { kind: 'error', message: 'error must be an object' }
		}
		const errKindValue = errorRaw['kind']
		if (!isErrorKind(errKindValue)) {
			return { kind: 'error', message: 'error.kind must be a valid ErrorKind' }
		}
		const errMessageValue = errorRaw['message']
		const errMessage = typeof errMessageValue === 'string' ? errMessageValue : undefined
		errorValue = { kind: errKindValue, message: errMessage }
	}

	const card: ResultCard = {
		status: statusValue,
		summary: summaryValue,
		...(artifactsValue !== undefined ? { artifacts: artifactsValue } : {}),
		...(errorValue !== undefined ? { error: errorValue } : {}),
	}

	return { kind: 'success', card }
}

function validateFinishArgs(args: Record<string, unknown>): FinishValidationSuccess | FinishValidationError {
	const parsed = parseFinishArguments(args)
	if (parsed.kind === 'error') return { kind: 'error', result: createToolError('invalid_arguments', parsed.message) }
	return { kind: 'success', card: parsed.card }
}

interface AgentValidationSuccess {
	kind: 'success'
	roleName: string
	task: string
}

function validateAgentArgs(args: Record<string, unknown>): AgentValidationSuccess | FinishValidationError {
	const roleValue = args['role']
	if (typeof roleValue !== 'string') {
		return { kind: 'error', result: createToolError('invalid_arguments', 'role must be a string') }
	}

	const taskValue = args['task']
	if (typeof taskValue !== 'string') {
		return { kind: 'error', result: createToolError('invalid_arguments', 'task must be a string') }
	}

	return { kind: 'success', roleName: roleValue, task: taskValue }
}

interface ContinueAgentValidationSuccess {
	kind: 'success'
	roleName: string
	comment: string | undefined
	roleId: string | undefined
}

function validateContinueAgentArgs(args: Record<string, unknown>): ContinueAgentValidationSuccess | FinishValidationError {
	const roleValue = args['role']
	if (typeof roleValue !== 'string') {
		return { kind: 'error', result: createToolError('invalid_arguments', 'role must be a string') }
	}

	let commentValue: string | undefined
	const commentRaw = args['comment']
	if (commentRaw !== undefined) {
		if (typeof commentRaw !== 'string') {
			return { kind: 'error', result: createToolError('invalid_arguments', 'comment must be a string') }
		}
		commentValue = commentRaw
	}

	let roleIdValue: string | undefined
	const roleIdRaw = args['roleId']
	if (roleIdRaw !== undefined) {
		if (typeof roleIdRaw !== 'string') {
			return { kind: 'error', result: createToolError('invalid_arguments', 'roleId must be a string') }
		}
		roleIdValue = roleIdRaw
	}

	return { kind: 'success', roleName: roleValue, comment: commentValue, roleId: roleIdValue }
}

interface ContextInfoMessage {
	index: number
	role: Message['role']
	contentChars: number
	reasoningChars: number
	imageChars: number
}

function snapshotMessages(history: Message[]): ContextInfoMessage[] {
	const out: ContextInfoMessage[] = []
	for (let i = 0; i < history.length; i++) {
		const m = history[i]
		if (m === undefined) continue
		let imageChars = 0
		for (const image of m.images ?? []) imageChars += imageCharEquivalent(image.reference.width, image.reference.height)
		out.push({
			index: i,
			role: m.role,
			contentChars: m.content.length,
			reasoningChars: m.reasoning === null || m.reasoning === undefined ? 0 : m.reasoning.length,
			imageChars,
		})
	}
	return out
}

function createContextInfo(context: BuiltInToolContext): ToolHandler {
	return (args) => {
		const target = resolveContextTarget(context, args)
		if (!target.ok) return target.error
		const state = target.state
		const contextWindow = context.contextWindow
		const messages = snapshotMessages(state.history)
		const totalContentChars = messages.reduce((sum, m) => sum + m.contentChars + m.reasoningChars + m.imageChars, 0)
		const estimatedPromptTokens = Math.ceil(totalContentChars / 4)
		const budgetRemaining = Math.max(0, contextWindow - estimatedPromptTokens)
		return {
			kind: 'success',
			data: {
				contextWindow,
				currentPromptTokens: estimatedPromptTokens,
				lastReportedPromptTokens: state.lastPromptTokens,
				budgetRemaining,
				messages,
				recentCompactionPromptTokens: state.recentCompactionPromptTokens.slice(),
				...(target.roleId !== context.ownRoleId ? { targetRole: target.roleId } : {}),
			},
		}
	}
}

interface DropOperation {
	op: 'drop'
	range: [number, number]
}

interface StripReasoningOperation {
	op: 'strip_reasoning'
	range: [number, number]
}

interface ReplaceOperation {
	op: 'replace'
	index: number
	content: string
}

type ContextEditOperation = DropOperation | StripReasoningOperation | ReplaceOperation

// The protected prefix is untouchable in every edit operation — the contract the context-manager prompt teaches, enforced here so a bad range cannot amputate the target's identity or the replayed prior conversation the new task depends on. Validation rejects the whole call atomically, before any operation applies.
function protectedPrefixDescription(prefixLength: number): string {
	return `the complete initial history (indices 0-${prefixLength - 1})`
}

function validateRange(range: unknown): [number, number] | null {
	if (!Array.isArray(range) || range.length !== 2) return null
	const startValue = range[0]
	const endValue = range[1]
	if (typeof startValue !== 'number' || typeof endValue !== 'number') return null
	if (!Number.isFinite(startValue) || !Number.isFinite(endValue)) return null
	if (startValue < 0 || endValue < 0) return null
	if (startValue > endValue) return null
	return [startValue, endValue]
}

function estimateHistoryTokens(history: Message[]): number {
	let chars = 0
	for (const m of history) {
		chars += m.content.length
		if (m.reasoning !== null && m.reasoning !== undefined) chars += m.reasoning.length
		for (const image of m.images ?? []) chars += imageCharEquivalent(image.reference.width, image.reference.height)
	}
	return Math.ceil(chars / 4)
}

function applyEditOperations(history: Message[], operations: ContextEditOperation[], protectedPrefixLength: ProtectedPrefixLength): { ok: true; history: Message[] } | { ok: false; error: ToolResult } {
	const protectedMessagesMessage = `operations must not touch the protected prefix: ${protectedPrefixDescription(protectedPrefixLength)}`
	let next: Message[] = history.slice()
	for (const op of operations) {
		if (op.op === 'drop') {
			const range = validateRange(op.range)
			if (range === null) {
				return { ok: false, error: createToolError('invalid_arguments', 'drop.range must be [start, end] with non-negative integers') }
			}
			if (range[0] < protectedPrefixLength) {
				return { ok: false, error: createToolError('invalid_arguments', protectedMessagesMessage) }
			}
			const [start, end] = range
			if (start >= next.length) continue
			next.splice(start, Math.min(end - start, next.length - start))
		} else if (op.op === 'strip_reasoning') {
			const range = validateRange(op.range)
			if (range === null) {
				return { ok: false, error: createToolError('invalid_arguments', 'strip_reasoning.range must be [start, end] with non-negative integers') }
			}
			if (range[0] < protectedPrefixLength) {
				return { ok: false, error: createToolError('invalid_arguments', protectedMessagesMessage) }
			}
			next = stripReasoning(next, range[0], range[1])
		} else if (op.op === 'replace') {
			if (typeof op.index !== 'number' || !Number.isFinite(op.index) || op.index < 0) {
				return { ok: false, error: createToolError('invalid_arguments', 'replace.index must be a non-negative number') }
			}
			if (op.index < protectedPrefixLength) {
				return { ok: false, error: createToolError('invalid_arguments', protectedMessagesMessage) }
			}
			if (typeof op.content !== 'string') {
				return { ok: false, error: createToolError('invalid_arguments', 'replace.content must be a string') }
			}
			const existing = next[op.index]
			if (existing === undefined) {
				return { ok: false, error: createToolError('invalid_arguments', `replace.index ${op.index} is out of range`) }
			}
			next[op.index] = { ...existing, content: op.content }
		}
	}
	return { ok: true, history: next }
}

function createEditContext(context: BuiltInToolContext): ToolHandler {
	return (args) => {
		const target = resolveContextTarget(context, args)
		if (!target.ok) return target.error
		const opsValue = args['operations']
		if (!Array.isArray(opsValue)) {
			return createToolError('invalid_arguments', 'operations must be an array')
		}
		const operations: ContextEditOperation[] = []
		for (const raw of opsValue) {
			if (!isObject(raw)) {
				return createToolError('invalid_arguments', 'each operation must be an object')
			}
			const opValue = raw['op']
			if (opValue === 'drop') {
				const range = validateRange(raw['range'])
				if (range === null) {
					return createToolError('invalid_arguments', 'drop.range must be [start, end] with non-negative integers')
				}
				operations.push({ op: 'drop', range })
			} else if (opValue === 'strip_reasoning') {
				const range = validateRange(raw['range'])
				if (range === null) {
					return createToolError('invalid_arguments', 'strip_reasoning.range must be [start, end] with non-negative integers')
				}
				operations.push({ op: 'strip_reasoning', range })
			} else if (opValue === 'replace') {
				const indexValue = raw['index']
				const contentValue = raw['content']
				if (typeof indexValue !== 'number' || typeof contentValue !== 'string') {
					return createToolError('invalid_arguments', 'replace requires numeric index and string content')
				}
				operations.push({ op: 'replace', index: indexValue, content: contentValue })
			} else {
				return createToolError('invalid_arguments', `Unknown operation: ${String(opValue)}`)
			}
		}
		const applied = applyEditOperations(target.state.history, operations, target.state.protectedPrefixLength)
		if (!applied.ok) return applied.error
		target.state.history = applied.history
		// The edit rewrote the target's history out from under its llm_call delta baseline — a replace would be invisible in a slice-based delta — so the target's next llm_call logs a full snapshot.
		target.state.logSentBaseline = undefined
		const estimatedTokens = estimateHistoryTokens(target.state.history)
		// The compaction guard (executor.maxCompactionAttempts) bounds the role doing the compacting, so the edited size lands on the caller's list even for a cross-role edit: the guard measures whether this role's edits keep shrinking something, whichever conversation they touched.
		context.roleState.recentCompactionPromptTokens.push(estimatedTokens)
		const messages = snapshotMessages(target.state.history)
		const totalContentChars = messages.reduce((sum, m) => sum + m.contentChars + m.reasoningChars + m.imageChars, 0)
		const currentPromptTokens = Math.ceil(totalContentChars / 4)
		return {
			kind: 'success',
			data: {
				currentPromptTokens,
				messageCount: target.state.history.length,
				recentCompactionPromptTokens: context.roleState.recentCompactionPromptTokens.slice(),
				messages,
				...(target.roleId !== context.ownRoleId ? { targetRole: target.roleId } : {}),
			},
		}
	}
}

function createAskHuman(context: BuiltInToolContext): ToolHandler {
	return async (args, call) => {
		const questionValue = args['question']
		if (typeof questionValue !== 'string' || questionValue === '') {
			return createToolError('invalid_arguments', 'question must be a non-empty string')
		}
		const contextValue = args['context']
		if (call === undefined) throw new Error('ask_human: the tool call is required to key the question')
		const invocation = context.invocation
		const presentation = selectHumanQuestionPresentation(contextValue, invocation.assistantContent)
		// The pre-write park (docs/queueing.md "Parking: the pre-write rule"): before any write-capable role has started there is no workspace change to protect, so a queue-dispatched run parks instead of blocking the pipeline on one unanswered question — the human backend is never called (no pending question is registered), the event is emitted here so the run's own log stays a faithful record, and the recorded question marks the run to terminate at the next safe point. Handler frames must not park: their writes are suppressed while they run, so a parked ask there could never be checkpointed. A run the queue does not track keeps today's blocking behavior: its parked question would be answerable through no endpoint.
		if (context.handlerOf === undefined && context.parkTracker.queueTracked === true && !context.parkTracker.writeCapableStarted) {
			context.parkTracker.parkedQuestion = questionValue
			context.parkTracker.parkedAsk = { roleId: context.ownRoleId, toolCallId: call.id, callId: invocation.callId, questionId: invocation.questionId, question: questionValue, ...presentation }
			logEvent(context.appendLog, 'ask_human', askHumanPayload({
				questionId: invocation.questionId,
				callId: invocation.callId,
				parentCallId: invocation.parentCallId,
				question: questionValue,
				...(presentation.context !== undefined ? { context: presentation.context } : {}),
				parked: true,
			}))
			return { kind: 'success', data: { question: questionValue, parked: true } }
		}
		const answer = await context.humanBackend.ask(questionValue, invocation, presentation)
		return { kind: 'success', data: { question: questionValue, answer } }
	}
}

const INTERRUPT_ACTIONS: readonly InterruptActionKind[] = ['continue', 'redirect', 'abort']

function isInterruptActionKind(value: unknown): value is InterruptActionKind {
	return typeof value === 'string' && INTERRUPT_ACTIONS.some((action) => action === value)
}

// The handler's decision lands on the target's registry entry; the target's drain applies it once the handler finishes. redirect's message is injected immediately — the target is suspended mid-drain, so its history is stable — and the drain only has to resume it.
function createTriggerInterrupt(context: BuiltInToolContext): ToolHandler {
	return (args) => {
		const target = lookupTarget(context.roleRegistry, args)
		if (!target.ok) return target.error
		// Only the flagged instance's action is consumed by the loop-check resolution (runInterruptHandler in interrupt-engine.ts); a decision on any other entry would sit on the registry unapplied and fire at that entry's next loop check. The error is an invalid_arguments the handler can read and retry with the flagged instance id from its task.
		if (target.entry.roleId !== context.handlerOf) {
			if (context.handlerOf === undefined) {
				return createToolError('invalid_arguments', 'no role instance is flagged for a loop check by this invocation, so trigger_interrupt has no valid target')
			}
			return createToolError('invalid_arguments', `targetRole must be the flagged role instance ${context.handlerOf}, not ${target.entry.roleId}`)
		}
		const actionValue = args['action']
		if (!isInterruptActionKind(actionValue)) {
			return createToolError('invalid_arguments', 'action must be one of: continue, redirect, abort')
		}
		const reasonValue = args['reason']
		if (typeof reasonValue !== 'string') {
			return createToolError('invalid_arguments', 'reason must be a string')
		}
		if (actionValue === 'redirect') {
			target.entry.roleState.history.push({ role: 'user', content: reasonValue })
		}
		target.entry.interruptAction = { action: actionValue, reason: reasonValue }
		return { kind: 'success', data: { targetRole: target.entry.roleId, action: actionValue } }
	}
}

function lookupTarget(registry: RoleRegistry, args: Record<string, unknown>): { ok: true; entry: RoleRegistryEntry } | { ok: false; error: ToolResult } {
	const targetValue = args['targetRole']
	if (typeof targetValue !== 'string' || targetValue === '') {
		return { ok: false, error: createToolError('invalid_arguments', 'targetRole must be a non-empty string') }
	}
	const entry = registry.lookup(targetValue)
	if (entry === undefined) {
		return { ok: false, error: createToolError('invalid_arguments', `unknown role instance: ${targetValue}`) }
	}
	return { ok: true, entry }
}

// Resolves whose conversation a context_info/edit_context call operates on: the caller's own state when targetRole is absent, else the named registry entry. A cross-role target must be registered — a finished role is unregistered and can no longer be compacted — and must not be the caller, which is active rather than suspended.
function resolveContextTarget(context: BuiltInToolContext, args: Record<string, unknown>): { ok: true; state: RoleState; roleId: string } | { ok: false; error: ToolResult } {
	if (args['targetRole'] === undefined) {
		return { ok: true, state: context.roleState, roleId: context.ownRoleId }
	}
	const target = lookupTarget(context.roleRegistry, args)
	if (!target.ok) return target
	if (target.entry.roleId === context.ownRoleId) {
		return { ok: false, error: createToolError('invalid_arguments', 'targetRole must name a suspended role instance other than the caller; omit it to inspect or edit your own conversation') }
	}
	return { ok: true, state: target.entry.roleState, roleId: target.entry.roleId }
}

function isInspectionField(value: unknown): value is InspectionField {
	return value === 'content' || value === 'reasoning'
}

function createListRoleMessages(context: BuiltInToolContext): ToolHandler {
	return (args) => {
		const target = lookupTarget(context.roleRegistry, args)
		if (!target.ok) return target.error
		return { kind: 'success', data: { targetRole: target.entry.roleId, messages: indexRoleMessages(target.entry.roleState.history) } }
	}
}

function createReadMessageWindow(context: BuiltInToolContext): ToolHandler {
	return (args) => {
		const target = lookupTarget(context.roleRegistry, args)
		if (!target.ok) return target.error
		const indexValue = args['index']
		if (typeof indexValue !== 'number' || !Number.isInteger(indexValue) || indexValue < 0) {
			return createToolError('invalid_arguments', 'index must be a non-negative integer')
		}
		const fieldValue = args['field']
		if (!isInspectionField(fieldValue)) {
			return createToolError('invalid_arguments', 'field must be one of: content, reasoning')
		}
		const startValue = args['start']
		const endValue = args['end']
		if (typeof startValue !== 'number' || !Number.isInteger(startValue) || startValue < 0) {
			return createToolError('invalid_arguments', 'start must be a non-negative integer')
		}
		if (typeof endValue !== 'number' || !Number.isInteger(endValue) || endValue <= startValue) {
			return createToolError('invalid_arguments', 'end must be an integer greater than start')
		}
		const result = readMessageWindow(target.entry.roleState.history, indexValue, fieldValue, startValue, endValue)
		if (!result.ok) return createToolError('invalid_arguments', result.error)
		// targetRole rides along as on the other cross-role inspection tools: the engine's observe detection reads it to link the inspection to the observed instance.
		return { kind: 'success', data: { targetRole: target.entry.roleId, ...result.window } }
	}
}

function createSearchRoleBlocks(context: BuiltInToolContext): ToolHandler {
	return (args) => {
		const target = lookupTarget(context.roleRegistry, args)
		if (!target.ok) return target.error
		const patternValue = args['pattern']
		if (typeof patternValue !== 'string' || patternValue === '') {
			return createToolError('invalid_arguments', 'pattern must be a non-empty string')
		}
		const kindValue = args['kind']
		if (kindValue !== undefined && kindValue !== 'substring' && kindValue !== 'regex') {
			return createToolError('invalid_arguments', 'kind must be one of: substring, regex')
		}
		const fieldValue = args['field']
		if (fieldValue !== undefined && !isInspectionField(fieldValue)) {
			return createToolError('invalid_arguments', 'field must be one of: content, reasoning')
		}
		const maxMatches = optionalPositiveInt(args['maxMatches'], 10)
		if (maxMatches === null) {
			return createToolError('invalid_arguments', 'maxMatches must be a positive integer')
		}
		const result = searchRoleBlocks(target.entry.roleState.history, {
			...(fieldValue !== undefined ? { field: fieldValue } : {}),
			pattern: patternValue,
			kind: kindValue ?? 'substring',
			maxMatches,
		})
		if (!result.ok) return createToolError('invalid_arguments', result.error)
		return { kind: 'success', data: { targetRole: target.entry.roleId, matches: result.matches, matchesCappedAt: MAX_SEARCH_MATCHES } }
	}
}

function createRecentRoleToolCalls(context: BuiltInToolContext): ToolHandler {
	return (args) => {
		const target = lookupTarget(context.roleRegistry, args)
		if (!target.ok) return target.error
		const limit = optionalPositiveInt(args['limit'], 20)
		if (limit === null) {
			return createToolError('invalid_arguments', 'limit must be a positive integer')
		}
		const trace: RecentToolCall[] = target.entry.roleState.recentToolCalls
		return {
			kind: 'success',
			data: {
				targetRole: target.entry.roleId,
				toolCalls: trace.slice(-Math.min(limit, RECENT_TOOL_CALLS_LIMIT)),
				totalToolCalls: target.entry.roleState.toolCallCount,
				traceCappedAt: RECENT_TOOL_CALLS_LIMIT,
			},
		}
	}
}

// Only the read-only inspection tools count as observations for the engine's observe event; edit_context mutates its target and never emits one. Living beside the handler map it mirrors keeps the names from drifting apart.
export const OBSERVATION_TOOL_NAMES: ReadonlySet<string> = new Set(['list_role_messages', 'read_message_window', 'search_role_blocks', 'recent_role_tool_calls', 'context_info'])

export function createBuiltInToolHandlers(context: BuiltInToolContext): Record<string, AnyToolHandler> {
	return {
		finish: (args) => {
			const validation = validateFinishArgs(args)
			if (validation.kind === 'error') return validation.result
			return { kind: 'success', data: validation.card }
		},
		agent: async (args) => {
			const validation = validateAgentArgs(args)
			if (validation.kind === 'error') return { kind: 'result', result: validation.result }
			const outcome = await context.spawnAgent(validation.roleName, validation.task)
			if (outcome.kind === 'suspended' || outcome.kind === 'operator_paused') return outcome
			return { kind: 'result', result: { kind: 'success', data: outcome.card } }
		},
		continue_agent: async (args) => {
			const validation = validateContinueAgentArgs(args)
			if (validation.kind === 'error') return { kind: 'result', result: validation.result }
			const outcome = await context.continueAgent(validation.roleName, validation.comment, validation.roleId)
			if (outcome.kind === 'suspended' || outcome.kind === 'operator_paused') return outcome
			return { kind: 'result', result: { kind: 'success', data: outcome.card } }
		},
		context_info: createContextInfo(context),
		edit_context: createEditContext(context),
		ask_human: createAskHuman(context),
		trigger_interrupt: createTriggerInterrupt(context),
		list_role_messages: createListRoleMessages(context),
		read_message_window: createReadMessageWindow(context),
		search_role_blocks: createSearchRoleBlocks(context),
		recent_role_tool_calls: createRecentRoleToolCalls(context),
	}
}
