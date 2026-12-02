import { describe, expect, test } from 'bun:test'

import { createCheckpointRecorder, isRunCheckpoint, type CheckpointFrame, type CheckpointRecorder, type RunCheckpoint } from './checkpoint.ts'
import { createRunBaseTracker } from './base-state.ts'
import { createRunParkTracker } from './park-state.ts'
import { createContextPressureTracker } from './context/index.js'
import type { EngineContext, RoleState } from './engine-state.ts'
import type { LoadedGuild } from './loader.ts'
import { createRoleRegistry, type RoleRegistry, type RoleRegistryEntry } from './role-registry.ts'
import { defined } from './test-fixtures.ts'
import type { Message, ToolCall } from './types.ts'

function sampleRoleState(overrides: Partial<RoleState> = {}): RoleState {
	return {
		history: [
			{ role: 'system', content: 'prompt' },
			{ role: 'user', content: 'task' },
		],
		protectedPrefixLength: 2,
		lastPromptTokens: 10,
		recentCompactionPromptTokens: [],
		recentToolCalls: [],
		toolCallCount: 0,
		generatedTokens: 5,
		contextExceededAttempts: 0,
		loopCheckToolCallWatermark: 0,
		loopCheckTokenWatermark: 0,
		...overrides,
	}
}

function agentToolCall(id: string = 'agent_1'): ToolCall {
	return {
		id,
		type: 'function',
		function: { name: 'agent', arguments: JSON.stringify({ role: 'coder', task: 'subtask' }) },
	}
}

function continueAgentToolCall(id: string = 'continue_1'): ToolCall {
	return {
		id,
		type: 'function',
		function: { name: 'continue_agent', arguments: JSON.stringify({ role: 'coder' }) },
	}
}

function askToolCall(id: string = 'ask_1', question: string = 'which database?'): ToolCall {
	return { id, type: 'function', function: { name: 'ask_human', arguments: JSON.stringify({ question }) } }
}

function parkedCheckpoint(): RunCheckpoint {
	const checkpoint = sampleCheckpoint()
	checkpoint.frames = [
		{
			roleId: 'main-0-1',
			roleName: 'main',
			depth: 0,
			task: 'do it',
			roleState: sampleRoleState({
				history: [
					{ role: 'system', content: 'prompt' },
					{ role: 'user', content: 'do it' },
					{ role: 'assistant', content: '', tool_calls: [askToolCall()] },
					{ role: 'tool', content: '{"question":"which database?","parked":true}', tool_call_id: 'ask_1' },
				],
				toolCallCount: 1,
			}),
		},
	]
	checkpoint.parkedAsk = { roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?' }
	return checkpoint
}

function sampleCheckpoint(): RunCheckpoint {
	return {
		version: 3,
		runId: 'run-1',
		startTime: '2026-01-01T00:00:00.000Z',
		registryCounter: 2,
		frames: [
			{
				roleId: 'main-0-1',
				roleName: 'main',
				depth: 0,
				task: 'do it',
				effort: 'standard',
				involvement: 'early-engagement',
				roleState: sampleRoleState({
					history: [
						{ role: 'system', content: 'prompt' },
						{ role: 'user', content: 'do it' },
						{ role: 'assistant', content: '', tool_calls: [agentToolCall()] },
					],
					toolCallCount: 1,
				}),
				pending: { callId: 'tool:agent_1', parentCallId: 'role:main-0-1', toolCalls: [agentToolCall()], index: 0 },
			},
			{
				roleId: 'coder-1-2',
				roleName: 'coder',
				depth: 1,
				task: 'subtask',
				parent: 'main',
				parentRoleId: 'main-0-1',
				roleState: sampleRoleState({ toolCallCount: 4 }),
			},
		],
	}
}

describe('isRunCheckpoint', () => {
	test('accepts a well-formed checkpoint', () => {
		expect(isRunCheckpoint(sampleCheckpoint())).toBe(true)
	})

	test('round-trips through JSON', () => {
		const copy: unknown = JSON.parse(JSON.stringify(sampleCheckpoint()))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('accepts persisted message image refs without reading any image store', () => {
		const checkpoint = sampleCheckpoint()
		const frame = defined(checkpoint.frames[0], 'root frame')
		const userMessage = defined(frame.roleState.history[1], 'user message')
		frame.roleState.history[1] = {
			...userMessage,
			images: [{ reference: { sha256: 'a'.repeat(64), mimeType: 'image/png', width: 10, height: 10 }, detail: 'auto' }],
		}
		const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('accepts a persisted suspension only when its record is valid', () => {
		const withSuspension = sampleCheckpoint()
		withSuspension.suspension = { category: 'transient', resumePolicy: 'auto', message: 'Retry later.', suspendedAt: '2026-01-01T00:00:00.000Z', autoResumeAfter: '2026-01-01T00:00:05.000Z', resumeAttempts: 2 }
		expect(isRunCheckpoint(withSuspension)).toBe(true)

		const mismatchedPolicy: unknown = { ...withSuspension, suspension: { ...withSuspension.suspension, resumePolicy: 'operator' } }
		expect(isRunCheckpoint(mismatchedPolicy)).toBe(false)
		const badTimestamp: unknown = { ...withSuspension, suspension: { ...withSuspension.suspension, suspendedAt: 'not-a-date' } }
		expect(isRunCheckpoint(badTimestamp)).toBe(false)
		const emptyMessage: unknown = { ...withSuspension, suspension: { ...withSuspension.suspension, message: '' } }
		expect(isRunCheckpoint(emptyMessage)).toBe(false)
		const earlyAutoResume: unknown = { ...withSuspension, suspension: { ...withSuspension.suspension, autoResumeAfter: '2025-12-31T23:59:59.000Z' } }
		expect(isRunCheckpoint(earlyAutoResume)).toBe(false)
	})

	test('round-trips the novel disposition and escalation deadline', () => {
		const withNovel = sampleCheckpoint()
		withNovel.suspension = {
			category: 'novel',
			disposition: 'novel',
			resumePolicy: 'auto',
			message: 'Unexpected.',
			suspendedAt: '2026-01-01T00:00:00.000Z',
			autoResumeAfter: '2026-01-01T00:00:05.000Z',
			escalateAfter: '2026-01-01T00:15:00.000Z',
			resumeAttempts: 3,
		}
		const copy: unknown = JSON.parse(JSON.stringify(withNovel))
		expect(isRunCheckpoint(copy)).toBe(true)
		if (!isRunCheckpoint(copy)) throw new Error('expected a valid checkpoint')
		expect(copy.suspension?.disposition).toBe('novel')
		expect(copy.suspension?.escalateAfter).toBe('2026-01-01T00:15:00.000Z')
	})

	test('accepts a pending interlude on the leaf and rejects malformed or contradictory records', () => {
		const withInterlude = sampleCheckpoint()
		withInterlude.pendingInterlude = {
			targetRoleId: 'coder-1-2',
			trigger: 'inquiry',
			details: { message: 'what changed?' },
			pendingOperatorRequests: [],
		}
		expect(isRunCheckpoint(withInterlude)).toBe(true)
		expect(isRunCheckpoint(JSON.parse(JSON.stringify(withInterlude)))).toBe(true)

		const wrongTarget: unknown = { ...withInterlude, pendingInterlude: { ...withInterlude.pendingInterlude, targetRoleId: 'ghost-0-9' } }
		expect(isRunCheckpoint(wrongTarget)).toBe(false)

		const missingMessage: unknown = { ...withInterlude, pendingInterlude: { ...withInterlude.pendingInterlude, details: {} } }
		expect(isRunCheckpoint(missingMessage)).toBe(false)

		const unknownTrigger: unknown = { ...withInterlude, pendingInterlude: { ...withInterlude.pendingInterlude, trigger: 'unknown' } }
		expect(isRunCheckpoint(unknownTrigger)).toBe(false)

		const parked: unknown = { ...parkedCheckpoint(), pendingInterlude: withInterlude.pendingInterlude }
		expect(isRunCheckpoint(parked)).toBe(false)
	})

	test('accepts a clarification delivery record, its consumed flag, and coexistence with a parked ask', () => {
		const delivered = sampleCheckpoint()
		delivered.clarificationAnswer = { id: 'answer-1', question: 'which schema?', answer: 'v2' }
		expect(isRunCheckpoint(delivered)).toBe(true)
		delivered.clarificationAnswer = { id: 'answer-1', question: 'which schema?', answer: 'v2', consumed: true }
		expect(isRunCheckpoint(delivered)).toBe(true)

		const both = parkedCheckpoint()
		both.clarificationAnswer = { id: 'answer-1', question: 'which schema?', answer: 'v2', consumed: true }
		expect(isRunCheckpoint(both)).toBe(true)

		const malformed: unknown = { ...delivered, clarificationAnswer: { id: 'answer-1', question: 'which schema?', answer: 'v2', consumed: false } }
		expect(isRunCheckpoint(malformed)).toBe(false)
	})

	test('rejects non-objects, unsupported or malformed versions, and missing frames', () => {
		expect(isRunCheckpoint(null)).toBe(false)
		expect(isRunCheckpoint('checkpoint')).toBe(false)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), version: 1 })).toBe(false)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), version: 2 })).toBe(false)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), version: 4 })).toBe(false)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), version: 0 })).toBe(false)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), version: 1.5 })).toBe(false)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), frames: [] })).toBe(false)
	})

	test('rejects a malformed role state', () => {
		const withLeafToolCallCount = (toolCallCount: unknown) => {
			const checkpoint = sampleCheckpoint()
			return {
				...checkpoint,
				frames: checkpoint.frames.map((frame, index) => (index === 1 ? { ...frame, roleState: { ...frame.roleState, toolCallCount } } : frame)),
			}
		}
		expect(isRunCheckpoint(withLeafToolCallCount('four'))).toBe(false)
	})

	test('rejects malformed messages in a history', () => {
		const withLeafHistory = (history: unknown) => {
			const checkpoint = sampleCheckpoint()
			return {
				...checkpoint,
				frames: checkpoint.frames.map((frame, index) => (index === 1 ? { ...frame, roleState: { ...frame.roleState, history } } : frame)),
			}
		}
		expect(isRunCheckpoint(withLeafHistory([{ role: 'ghost', content: 'boo' }]))).toBe(false)
	})

	test('requires an arbitrary protection prefix within the history length', () => {
		const withRootRoleState = (overrides: { history?: Message[]; protectedPrefixLength?: unknown; contextMessageIndex?: unknown }) => {
			const checkpoint = sampleCheckpoint()
			return {
				...checkpoint,
				frames: checkpoint.frames.map((frame, index) => (index === 0 ? { ...frame, roleState: { ...frame.roleState, ...overrides } } : frame)),
			}
		}
		const defaultHistory: Message[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'task' }]
		const continuationHistory: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'prior task' },
			{ role: 'assistant', content: 'prior result' },
			{ role: 'user', content: 'current task' },
		]
		const missingPrefix = sampleCheckpoint()
		const missingPrefixLeaf = missingPrefix.frames[1]
		if (missingPrefixLeaf === undefined) throw new Error('missing leaf')
		Reflect.deleteProperty(missingPrefixLeaf.roleState, 'protectedPrefixLength')
		expect(isRunCheckpoint(missingPrefix)).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history: defaultHistory, protectedPrefixLength: 2 }))).toBe(true)
		expect(isRunCheckpoint(withRootRoleState({ history: continuationHistory, protectedPrefixLength: 4 }))).toBe(true)
		expect(isRunCheckpoint(withRootRoleState({ history: continuationHistory, protectedPrefixLength: 3 }))).toBe(true)
		expect(isRunCheckpoint(withRootRoleState({ history: continuationHistory, protectedPrefixLength: 5 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history: defaultHistory, protectedPrefixLength: 0 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history: defaultHistory, protectedPrefixLength: 1 }))).toBe(true)
		expect(isRunCheckpoint(withRootRoleState({ history: defaultHistory, protectedPrefixLength: 2.5 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history: defaultHistory, protectedPrefixLength: '2' }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history: [{ role: 'user', content: 'task' }, { role: 'system', content: 'sys' }], protectedPrefixLength: 2 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history: defaultHistory, protectedPrefixLength: 4 }))).toBe(false)
	})

	test('validates the optional context message index against the history and the protected prefix', () => {
		const withRootRoleState = (overrides: { history?: Message[]; protectedPrefixLength?: unknown; contextMessageIndex?: unknown }) => {
			const checkpoint = sampleCheckpoint()
			return {
				...checkpoint,
				frames: checkpoint.frames.map((frame, index) => (index === 0 ? { ...frame, roleState: { ...frame.roleState, ...overrides } } : frame)),
			}
		}
		const history: Message[] = [
			{ role: 'system', content: 'sys' },
			{ role: 'user', content: 'current context' },
			{ role: 'user', content: 'task' },
		]
		expect(isRunCheckpoint(withRootRoleState({ history, protectedPrefixLength: 2, contextMessageIndex: 1 }))).toBe(true)
		expect(isRunCheckpoint(withRootRoleState({ history, contextMessageIndex: undefined }))).toBe(true)
		expect(isRunCheckpoint(withRootRoleState({ history, protectedPrefixLength: 3, contextMessageIndex: 2 }))).toBe(true)
		expect(isRunCheckpoint(withRootRoleState({ history, protectedPrefixLength: 2, contextMessageIndex: 2 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history, contextMessageIndex: 0 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history, contextMessageIndex: 3 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history, contextMessageIndex: -1 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history, contextMessageIndex: 1.5 }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history, contextMessageIndex: '1' }))).toBe(false)
		expect(isRunCheckpoint(withRootRoleState({ history: [{ role: 'system', content: 'sys' }, { role: 'assistant', content: 'not user' }, { role: 'user', content: 'task' }], contextMessageIndex: 1 }))).toBe(false)
	})

	test('accepts an operator pause only when it is valid, alone, and the leaf has no pending invocation', () => {
		const pause = { message: 'The operator paused this run.', pausedAt: '2026-01-01T00:00:00.000Z' }
		expect(isRunCheckpoint({ ...sampleCheckpoint(), pause })).toBe(true)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), pause: { ...pause, message: '' } })).toBe(false)
		expect(isRunCheckpoint({ ...sampleCheckpoint(), pause: { ...pause, pausedAt: 'not-a-date' } })).toBe(false)
		const suspended = sampleCheckpoint()
		suspended.suspension = { category: 'billing', resumePolicy: 'operator', message: 'Top up.', suspendedAt: '2026-01-01T00:00:00.000Z' }
		expect(isRunCheckpoint({ ...suspended, pause })).toBe(false)
		const base = sampleCheckpoint()
		const root = base.frames[0]
		if (root === undefined) throw new Error('sample checkpoint has no root frame')
		const withPending: RunCheckpoint = { ...base, pause, frames: [{ ...root, pending: { toolCalls: [agentToolCall()], index: 0, callId: 'tool:agent_1', parentCallId: 'role:main-0-1' } }] }
		expect(isRunCheckpoint(withPending)).toBe(false)
	})

	test('enforces the suspension invariant: a leaf may be dispatching an invocation, while non-leaf frames remain child suspensions', () => {
		const pendingOnLeaf = sampleCheckpoint()
		const leaf = pendingOnLeaf.frames[1]
		if (leaf === undefined) throw new Error('missing leaf')
		leaf.pending = { callId: 'tool:agent_1', parentCallId: 'role:coder-1-2', toolCalls: [agentToolCall()], index: 0 }
		expect(isRunCheckpoint(pendingOnLeaf)).toBe(true)

		const leafWithCard = sampleCheckpoint()
		const singleFrame = leafWithCard.frames[0]
		if (singleFrame === undefined || singleFrame.pending === undefined) throw new Error('missing root')
		singleFrame.pending = { ...singleFrame.pending, childCard: { status: 'success', summary: 'child done' } }
		leafWithCard.frames = [singleFrame]
		expect(isRunCheckpoint(leafWithCard)).toBe(true)

		const cardOnNonLeaf = sampleCheckpoint()
		const root = cardOnNonLeaf.frames[0]
		if (root === undefined || root.pending === undefined) throw new Error('missing root')
		root.pending = { ...root.pending, childCard: { status: 'success', summary: 'child done' } }
		expect(isRunCheckpoint(cardOnNonLeaf)).toBe(false)

		const missingPending = sampleCheckpoint()
		const rootFrame = missingPending.frames[0]
		if (rootFrame === undefined) throw new Error('missing root')
		delete rootFrame.pending
		expect(isRunCheckpoint(missingPending)).toBe(false)
	})

	test('rejects a pending whose indexed call is not a child-spawning tool', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined || root.pending === undefined) throw new Error('missing pending')
		root.pending = {
			callId: 'tool:f1',
			parentCallId: 'role:main-0-1',
			toolCalls: [{ id: 'f1', type: 'function', function: { name: 'finish', arguments: '{}' } }],
			index: 0,
		}
		expect(isRunCheckpoint(checkpoint)).toBe(false)
	})

	test('accepts a pending suspended on a continue_agent call and round-trips it through JSON', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined || root.pending === undefined) throw new Error('missing pending')
		root.pending = { callId: 'tool:continue_1', parentCallId: 'role:main-0-1', toolCalls: [continueAgentToolCall()], index: 0 }
		expect(isRunCheckpoint(checkpoint)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('accepts a new-shape ordinary pending invocation on the leaf and round-trips it through JSON', () => {
		const checkpoint = sampleCheckpoint()
		const leaf = checkpoint.frames[1]
		if (leaf === undefined) throw new Error('missing leaf')
		leaf.pending = {
			callId: 'tool:read_1',
			parentCallId: 'role:coder-1-2',
			toolCalls: [{ id: 'read_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
			index: 0,
		}
		expect(isRunCheckpoint(checkpoint)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('accepts a new-shape child pending on a non-leaf frame with no recorded card', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('missing root')
		root.pending = { callId: 'tool:agent_1', parentCallId: 'role:main-0-1', toolCalls: [agentToolCall()], index: 0 }
		expect(isRunCheckpoint(checkpoint)).toBe(true)
	})

	test('rejects a new-shape ordinary pending on a non-leaf frame', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('missing root')
		root.pending = {
			callId: 'tool:read_1',
			parentCallId: 'role:main-0-1',
			toolCalls: [{ id: 'read_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
			index: 0,
		}
		expect(isRunCheckpoint(checkpoint)).toBe(false)
	})

	test('rejects malformed pending identity and index fields', () => {
		const withLeafPending = (pending: unknown): unknown => {
			const checkpoint = sampleCheckpoint()
			return { ...checkpoint, frames: checkpoint.frames.map((frame, index) => (index === 1 ? { ...frame, pending } : frame)) }
		}
		const readCall = { id: 'read_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }
		expect(isRunCheckpoint(withLeafPending({ callId: '', parentCallId: 'role:coder-1-2', toolCalls: [readCall], index: 0 }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ callId: 'tool:read_1', parentCallId: '', toolCalls: [readCall], index: 0 }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ callId: 3, parentCallId: 'role:coder-1-2', toolCalls: [readCall], index: 0 }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ callId: 'tool:read_1', parentCallId: 'role:coder-1-2', toolCalls: [readCall], index: 1 }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ callId: 'tool:read_1', parentCallId: 'role:coder-1-2', toolCalls: [readCall], index: -1 }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ callId: 'tool:read_1', parentCallId: 'role:coder-1-2', toolCalls: [readCall] }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ parentCallId: 'role:coder-1-2', toolCalls: [readCall], index: 0 }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ callId: 'tool:read_1', toolCalls: [readCall], index: 0 }))).toBe(false)
		expect(isRunCheckpoint(withLeafPending({ callId: 'tool:read_1', parentCallId: 'role:coder-1-2', toolCalls: [readCall], index: 0, childCard: { status: 'success', summary: 'x' } }))).toBe(false)
	})

	test('rejects a stack that does not root at depth 0 or breaks the parent chain', () => {
		const wrongRootDepth = sampleCheckpoint()
		const root = wrongRootDepth.frames[0]
		if (root === undefined) throw new Error('missing root')
		root.depth = 1
		expect(isRunCheckpoint(wrongRootDepth)).toBe(false)

		const brokenChain = sampleCheckpoint()
		const leaf = brokenChain.frames[1]
		if (leaf === undefined) throw new Error('missing leaf')
		leaf.parentRoleId = 'someone-else'
		expect(isRunCheckpoint(brokenChain)).toBe(false)
	})

	test('rejects a corrupt recorded child card', () => {
		const withChildCard = (childCard: unknown) => {
			const checkpoint = sampleCheckpoint()
			return {
				...checkpoint,
				frames: checkpoint.frames.map((frame, index) => (index === 0 && frame.pending !== undefined ? { ...frame, pending: { ...frame.pending, childCard } } : frame)),
			}
		}
		expect(isRunCheckpoint(withChildCard({ status: 'exploded', summary: 'x' }))).toBe(false)
	})

	test('accepts optional accumulator fields when well-formed', () => {
		const checkpoint = sampleCheckpoint()
		checkpoint.learnedContextCeiling = 4096
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('missing root')
		root.planAbort = true
		root.roleState = {
			...root.roleState,
			contextPressureNotice: 'sent',
			contextCompactionPending: { promptTokens: 900, contextWindow: 1000 },
		}
		expect(isRunCheckpoint(checkpoint)).toBe(true)
	})

	test('accepts a well-formed llm_call delta baseline on a role state and rejects a malformed one', () => {
		const withLeafBaseline = (logSentBaseline: unknown) => {
			const checkpoint = sampleCheckpoint()
			return {
				...checkpoint,
				frames: checkpoint.frames.map((frame, index) => (index === 1 ? { ...frame, roleState: { ...frame.roleState, logSentBaseline } } : frame)),
			}
		}
		const wellFormed = withLeafBaseline(4)
		expect(isRunCheckpoint(wellFormed)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(wellFormed))
		expect(isRunCheckpoint(copy)).toBe(true)
		expect(isRunCheckpoint(withLeafBaseline('two'))).toBe(false)
		expect(isRunCheckpoint(withLeafBaseline(-1))).toBe(false)
	})

	test('accepts a continuesFrom lineage on the entry frame and round-trips it through JSON', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('missing root')
		root.continuesFrom = 'run-20260101-000000'
		expect(isRunCheckpoint(checkpoint)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('rejects a malformed continuesFrom', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('missing root')
		root.continuesFrom = 'not-a-run-id'
		expect(isRunCheckpoint(checkpoint)).toBe(false)
	})

	test('accepts a logging level on the entry frame and round-trips it through JSON', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('missing root')
		root.logLevel = 'standard'
		expect(isRunCheckpoint(checkpoint)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('accepts a set write-capability flag on the run level and round-trips it through JSON', () => {
		const checkpoint = sampleCheckpoint()
		checkpoint.writeCapableStarted = true
		expect(isRunCheckpoint(checkpoint)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('rejects a malformed write-capability flag: only true or absent', () => {
		const checkpoint = sampleCheckpoint()
		checkpoint.writeCapableStarted = false
		expect(isRunCheckpoint(checkpoint)).toBe(false)
		const lying: unknown = { ...sampleCheckpoint(), writeCapableStarted: 'yes' }
		expect(isRunCheckpoint(lying)).toBe(false)
	})

	test('accepts a well-formed parked ask and round-trips it through JSON', () => {
		const checkpoint = parkedCheckpoint()
		expect(isRunCheckpoint(checkpoint)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
		expect(isRunCheckpoint(copy)).toBe(true)
	})

	test('accepts a parked ask presentation with context or assistant fallback in full', () => {
		const withContext = parkedCheckpoint()
		withContext.parkedAsk = { ...defined(withContext.parkedAsk, 'parked ask'), context: `context-${'x'.repeat(20_000)}` }
		expect(isRunCheckpoint(withContext)).toBe(true)
		expect(isRunCheckpoint(JSON.parse(JSON.stringify(withContext)))).toBe(true)

		const withFallback = parkedCheckpoint()
		withFallback.parkedAsk = { ...defined(withFallback.parkedAsk, 'parked ask'), assistantFallback: `assistant-${'y'.repeat(20_000)}` }
		expect(isRunCheckpoint(withFallback)).toBe(true)
		const copy: unknown = JSON.parse(JSON.stringify(withFallback))
		if (!isRunCheckpoint(copy)) throw new Error('expected the copied checkpoint to validate')
		expect(copy.parkedAsk?.assistantFallback).toBe(withFallback.parkedAsk.assistantFallback)
	})

	test('rejects a parked ask with a non-string presentation field', () => {
		for (const parkedAsk of [
			{ roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?', context: 42 },
			{ roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?', assistantFallback: ['not a string'] },
		]) {
			expect(isRunCheckpoint({ ...parkedCheckpoint(), parkedAsk })).toBe(false)
		}
	})

	test('rejects a malformed parked ask', () => {
		for (const parkedAsk of [
			{ roleId: '', toolCallId: 'ask_1', question: 'q' },
			{ roleId: 'main-0-1', toolCallId: 3, question: 'q' },
			{ roleId: 'main-0-1', toolCallId: 'ask_1', question: '' },
			{ roleId: 1, toolCallId: 'ask_1', question: 'q' },
			{ roleId: 'main-0-1', question: 'q' },
			{ roleId: 'main-0-1', toolCallId: 'ask_1', callId: '', question: 'q' },
			{ roleId: 'main-0-1', toolCallId: 'ask_1', questionId: '', question: 'q' },
		]) {
			expect(isRunCheckpoint({ ...parkedCheckpoint(), parkedAsk })).toBe(false)
		}
	})

	test('accepts an empty model tool-call id when the ask identity is carried explicitly', () => {
		const checkpoint = parkedCheckpoint()
		const leaf = checkpoint.frames[0]
		if (leaf === undefined) throw new Error('missing leaf')
		const emptyAsk = askToolCall('', 'which database?')
		leaf.roleState.history = [
			{ role: 'system', content: 'prompt' },
			{ role: 'user', content: 'do it' },
			{ role: 'assistant', content: '', tool_calls: [emptyAsk] },
			{ role: 'tool', content: '{"question":"which database?","parked":true}', tool_call_id: '' },
		]
		checkpoint.parkedAsk = { roleId: 'main-0-1', toolCallId: '', callId: 'tool:generated-1', questionId: 'generated-1', question: 'which database?' }
		expect(isRunCheckpoint(checkpoint)).toBe(true)
	})

	test('rejects a parked ask whose role is not the leaf', () => {
		const checkpoint = parkedCheckpoint()
		checkpoint.parkedAsk = { roleId: 'someone-else', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?' }
		expect(isRunCheckpoint(checkpoint)).toBe(false)
	})

	test('rejects a parked ask on a leaf with a pending suspension', () => {
		const checkpoint = parkedCheckpoint()
		const leaf = checkpoint.frames[0]
		if (leaf === undefined) throw new Error('missing leaf')
		leaf.pending = { callId: 'tool:agent_1', parentCallId: 'role:main-0-1', toolCalls: [agentToolCall()], index: 0, childCard: { status: 'success', summary: 'done' } }
		expect(isRunCheckpoint(checkpoint)).toBe(false)
	})

	test('rejects a parked ask whose last message is not its tool result', () => {
		const checkpoint = parkedCheckpoint()
		const leaf = checkpoint.frames[0]
		if (leaf === undefined) throw new Error('missing leaf')
		leaf.roleState.history.push({ role: 'assistant', content: 'continued' })
		expect(isRunCheckpoint(checkpoint)).toBe(false)
	})

	test('rejects a parked ask with no assistant tool call carrying its id', () => {
		const checkpoint = parkedCheckpoint()
		const leaf = checkpoint.frames[0]
		if (leaf === undefined) throw new Error('missing leaf')
		leaf.roleState.history = [
			{ role: 'system', content: 'prompt' },
			{ role: 'user', content: 'do it' },
			{ role: 'tool', content: '{}', tool_call_id: 'ask_1' },
		]
		expect(isRunCheckpoint(checkpoint)).toBe(false)
	})

	test('rejects a parked ask whose matching call is not ask_human, asks another question, or has malformed arguments', () => {
		const withAskCall = (call: ToolCall): RunCheckpoint => {
			const checkpoint = parkedCheckpoint()
			const leaf = checkpoint.frames[0]
			if (leaf === undefined) throw new Error('missing leaf')
			leaf.roleState.history = [
				{ role: 'system', content: 'prompt' },
				{ role: 'user', content: 'do it' },
				{ role: 'assistant', content: '', tool_calls: [call] },
				{ role: 'tool', content: '{}', tool_call_id: call.id },
			]
			return checkpoint
		}

		expect(isRunCheckpoint(withAskCall({ ...askToolCall(), function: { name: 'finish', arguments: '{"question":"which database?"}' } }))).toBe(false)
		expect(isRunCheckpoint(withAskCall(askToolCall('ask_1', 'a different question')))).toBe(false)
		expect(isRunCheckpoint(withAskCall({ ...askToolCall(), function: { name: 'ask_human', arguments: '{not json' } }))).toBe(false)
	})

	test('rejects a malformed logging level', () => {
		const checkpoint = sampleCheckpoint()
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('missing root')
		const malformed: unknown = { ...checkpoint, frames: [{ ...root, logLevel: 'quiet' }, ...checkpoint.frames.slice(1)] }
		expect(isRunCheckpoint(malformed)).toBe(false)
	})
})

describe('createCheckpointRecorder', () => {
	const guild: LoadedGuild = {
		config: {
			entryRole: 'main',
			roles: {},
			tools: [],
		},
		deployment: {
			model: { name: 'm', apiBase: 'http://x', contextWindow: 32768, supportsImageInput: false, generation: {} },
			executor: { maxAgentDepth: 8, defaultToolTimeoutSeconds: 30, maxCompactionAttempts: 5 },
			contextPolicy: { maxToolOutputChars: 4000 },
		},
		prompts: {},
		tools: {},
	}

	function frameContext(roleName: string, depth: number, overrides: Partial<EngineContext> = {}): EngineContext {
		return { loadedGuild: guild, depth, roleName, task: `task for ${roleName}`, ...overrides }
	}

	function registerRoot(recorder: CheckpointRecorder, registry: RoleRegistry): RoleRegistryEntry {
		const context = frameContext('main', 0, { effort: 'standard', involvement: 'early-engagement' })
		const entry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(context, entry)
		return entry
	}

	test('writes a checkpoint capturing frames root-first with run identity', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const tracker = createContextPressureTracker(4096)
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-9', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: tracker })

		registerRoot(recorder, registry)
		const childContext = frameContext('coder', 1, { parent: 'main', parentRoleId: 'main-0-1' })
		const childEntry = registry.register('coder', 1, 'main-0-1', sampleRoleState({ toolCallCount: 2 }))
		recorder.registerFrame(childContext, childEntry)
		recorder.write()

		expect(written.length).toBe(1)
		const checkpoint = written[0]
		expect(checkpoint).toBeDefined()
		if (checkpoint === undefined) return
		expect(checkpoint.runId).toBe('run-9')
		expect(checkpoint.startTime).toBe('2026-01-01T00:00:00.000Z')
		expect(checkpoint.registryCounter).toBe(2)
		expect(checkpoint.learnedContextCeiling).toBe(4096)
		expect(checkpoint.frames.map((frame: CheckpointFrame) => frame.roleName)).toEqual(['main', 'coder'])
		const leaf = checkpoint.frames[1]
		expect(leaf?.roleState.toolCallCount).toBe(2)
	})

	test('reads live role state at write time, so mutations between writes are captured', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		const entry = registerRoot(recorder, registry)

		entry.roleState.toolCallCount = 7
		entry.roleState.history.push({ role: 'assistant', content: 'progress' })
		recorder.write()

		const checkpoint = written[0]
		expect(checkpoint?.frames[0]?.roleState.toolCallCount).toBe(7)
		expect(checkpoint?.frames[0]?.roleState.history.length).toBe(3)
	})

	test('persists the explicit protected prefix and restores it through a JSON round-trip', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		const entry = registerRoot(recorder, registry)
		entry.roleState.history = [
			{ role: 'system', content: 'prompt' },
			{ role: 'user', content: 'prior task' },
			{ role: 'assistant', content: 'prior result' },
			{ role: 'user', content: 'new task' },
		]
		entry.roleState.protectedPrefixLength = 4
		recorder.write()

		const copy: unknown = JSON.parse(JSON.stringify(written[0]))
		expect(isRunCheckpoint(copy)).toBe(true)
		if (!isRunCheckpoint(copy)) return
		expect(copy.frames[0]?.roleState.protectedPrefixLength).toBe(4)
	})

	test('pending suspension and child card are recorded on the frame and cleared', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		const entry = registerRoot(recorder, registry)

		recorder.setPending(entry.roleId, { callId: 'tool:agent_1', parentCallId: 'role:main-0-1', toolCalls: [agentToolCall()], index: 0 })
		recorder.setPendingChildCard(entry.roleId, { status: 'success', summary: 'child done' })
		recorder.write()
		expect(written[0]?.frames[0]?.pending?.childCard).toEqual({ status: 'success', summary: 'child done' })

		recorder.setPending(entry.roleId, undefined)
		recorder.write()
		expect(written[1]?.frames[0]?.pending).toBeUndefined()
	})

	test('recording a child card with no pending suspension fails fast', () => {
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: () => {}, runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		const entry = registerRoot(recorder, registry)

		expect(() => recorder.setPendingChildCard(entry.roleId, { status: 'success', summary: 'x' })).toThrow()
	})

	test('writes are suppressed while a handler frame is on the stack and resume when it unwinds', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		registerRoot(recorder, registry)

		const handlerContext = frameContext('loop_detector', 1, { parent: 'main', parentRoleId: 'main-0-1', handlerOf: 'main-0-1' })
		const handlerEntry = registry.register('loop_detector', 1, 'main-0-1', sampleRoleState())
		recorder.registerFrame(handlerContext, handlerEntry)
		expect(recorder.write()).toBe(false)
		expect(written.length).toBe(0)

		recorder.unregisterFrame(handlerEntry.roleId)
		expect(recorder.write()).toBe(true)
		expect(written.length).toBe(1)
		expect(written[0]?.frames.map((frame: CheckpointFrame) => frame.roleName)).toEqual(['main'])
	})

	test('unregistered frames disappear from later writes', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		registerRoot(recorder, registry)
		const childEntry = registry.register('coder', 1, 'main-0-1', sampleRoleState())
		recorder.registerFrame(frameContext('coder', 1, { parent: 'main', parentRoleId: 'main-0-1' }), childEntry)
		recorder.write()
		expect(written[0]?.frames.length).toBe(2)

		recorder.unregisterFrame(childEntry.roleId)
		recorder.write()
		expect(written[1]?.frames.length).toBe(1)
	})

	test('frames are ordered by depth even when registered leaf-first (the resume path)', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry(2)
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })

		const leafEntry = registry.register('coder', 1, 'main-0-1', sampleRoleState(), 'coder-1-2')
		recorder.registerFrame(frameContext('coder', 1, { parent: 'main', parentRoleId: 'main-0-1' }), leafEntry)
		const rootEntry = registry.register('main', 0, undefined, sampleRoleState(), 'main-0-1')
		recorder.registerFrame(frameContext('main', 0, { effort: 'standard' }), rootEntry)
		recorder.write()

		expect(written[0]?.frames.map((frame: CheckpointFrame) => frame.roleId)).toEqual(['main-0-1', 'coder-1-2'])
	})

	test('the entry frame alone carries the continuation lineage, even when child contexts inherited it', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		const continuation = { runId: 'run-20260101-000000', task: 'prior task', summary: 'prior summary' }

		// The agent spawn spreads the entry context into children, so the child context carries the same continuation; only the depth-0 frame serializes it.
		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0, { continuation }), rootEntry)
		const childEntry = registry.register('coder', 1, 'main-0-1', sampleRoleState())
		recorder.registerFrame(frameContext('coder', 1, { parent: 'main', parentRoleId: 'main-0-1', continuation }), childEntry)
		recorder.write()

		expect(written[0]?.frames[0]?.continuesFrom).toBe('run-20260101-000000')
		expect(written[0]?.frames[1]?.continuesFrom).toBeUndefined()
	})

	test('the recorder stamps its resume lineage onto the entry frame when the context carries no live continuation', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker(), continuesFrom: 'run-20260101-000000' })

		// The resume path re-registers contexts without a continuation (the briefing is already in the checkpointed history), so the entry frame's lineage comes from the recorder's stamp.
		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0, { effort: 'quick' }), rootEntry)
		const childEntry = registry.register('coder', 1, 'main-0-1', sampleRoleState())
		recorder.registerFrame(frameContext('coder', 1, { parent: 'main', parentRoleId: 'main-0-1' }), childEntry)
		recorder.write()

		expect(written[0]?.frames[0]?.continuesFrom).toBe('run-20260101-000000')
		expect(written[0]?.frames[1]?.continuesFrom).toBeUndefined()
	})

	test('a recorder without a resume lineage stamps nothing when the context carries no continuation', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })

		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0), rootEntry)
		recorder.write()

		expect(written[0]?.frames[0]?.continuesFrom).toBeUndefined()
	})

	test('the entry frame alone carries the context logging level (the resume path re-threads it from frames[0])', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })

		// The entry context gets the run's level from runExecutor and children inherit it through the spread; a frame without it in the test means its context had none.
		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0, { effort: 'standard', logLevel: 'standard' }), rootEntry)
		const childEntry = registry.register('coder', 1, 'main-0-1', sampleRoleState())
		recorder.registerFrame(frameContext('coder', 1, { parent: 'main', parentRoleId: 'main-0-1' }), childEntry)
		recorder.write()

		expect(written[0]?.frames[0]?.logLevel).toBe('standard')
		expect(written[0]?.frames[1]?.logLevel).toBeUndefined()
	})

	test('every frame carries the involvement level from its context, like effort', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })

		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0, { involvement: 'collaborative' }), rootEntry)
		const childEntry = registry.register('coder', 1, 'main-0-1', sampleRoleState())
		recorder.registerFrame(frameContext('coder', 1, { parent: 'main', parentRoleId: 'main-0-1', involvement: 'collaborative' }), childEntry)
		recorder.write()

		expect(written[0]?.frames[0]?.involvement).toBe('collaborative')
		expect(written[0]?.frames[1]?.involvement).toBe('collaborative')
	})

	test('a context without a logging level stamps none', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })

		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0), rootEntry)
		recorder.write()

		expect(written[0]?.frames[0]?.logLevel).toBeUndefined()
	})

	test('the write-capability flag rides the checkpoint once flipped, and is omitted while unset', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const parkTracker = createRunParkTracker()
		const recorder = createCheckpointRecorder({ parkTracker, baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })

		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0), rootEntry)
		recorder.write()
		expect(written[0]?.writeCapableStarted).toBeUndefined()

		parkTracker.writeCapableStarted = true
		recorder.write()
		expect(written[1]?.writeCapableStarted).toBe(true)
	})

	test('the base hash rides the checkpoint once set, and is omitted while unset', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const baseTracker = createRunBaseTracker()
		const recorder = createCheckpointRecorder({ parkTracker: createRunParkTracker(), baseTracker, writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })

		const rootEntry = registry.register('main', 0, undefined, sampleRoleState())
		recorder.registerFrame(frameContext('main', 0), rootEntry)
		recorder.write()
		expect(written[0]?.baseHash).toBeUndefined()

		baseTracker.baseHash = 'abc123'
		recorder.write()
		expect(written[1]?.baseHash).toBe('abc123')
	})

	test('the guard accepts a non-empty baseHash and rejects an empty or non-string one', () => {
		const checkpoint = sampleCheckpoint()
		expect(isRunCheckpoint({ ...checkpoint, baseHash: 'abc123' })).toBe(true)
		expect(isRunCheckpoint({ ...checkpoint, baseHash: '' })).toBe(false)
		expect(isRunCheckpoint({ ...checkpoint, baseHash: 42 })).toBe(false)
	})

	test('serializes the parked ask from the tracker alongside the turn that produced it', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const parkTracker = createRunParkTracker()
		const recorder = createCheckpointRecorder({ parkTracker, baseTracker: createRunBaseTracker(), writeCheckpoint: (c) => written.push(c), runId: 'run-1', startTime: '2026-01-01T00:00:00.000Z', roleRegistry: registry, contextPressureTracker: createContextPressureTracker() })
		const entry = registerRoot(recorder, registry)
		entry.roleState.history = [
			{ role: 'system', content: 'prompt' },
			{ role: 'user', content: 'task' },
			{ role: 'assistant', content: '', tool_calls: [askToolCall()] },
			{ role: 'tool', content: '{"question":"which database?","parked":true}', tool_call_id: 'ask_1' },
		]
		parkTracker.parkedAsk = { roleId: entry.roleId, toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?' }

		recorder.write()

		expect(written[0]?.parkedAsk).toEqual({ roleId: entry.roleId, toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?' })
	})

	test('freeze pins the parked checkpoint: later writes are ignored and freezing again is a no-op', () => {
		const written: RunCheckpoint[] = []
		const registry = createRoleRegistry()
		const recorder = createCheckpointRecorder({
			parkTracker: createRunParkTracker(),
			baseTracker: createRunBaseTracker(),
			writeCheckpoint: (checkpoint) => {
				const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
				if (!isRunCheckpoint(copy)) throw new Error('checkpoint recorder produced a checkpoint its own guard rejects')
				written.push(copy)
			},
			runId: 'run-1',
			startTime: '2026-01-01T00:00:00.000Z',
			roleRegistry: registry,
			contextPressureTracker: createContextPressureTracker(),
		})
		const entry = registerRoot(recorder, registry)

		expect(recorder.write()).toBe(true)
		recorder.freeze()
		entry.roleState.toolCallCount = 99
		expect(recorder.write()).toBe(false)
		recorder.freeze()
		expect(recorder.write()).toBe(false)

		expect(written.length).toBe(1)
		expect(written[0]?.frames[0]?.roleState.toolCallCount).toBe(0)

		recorder.unfreeze()
		expect(recorder.write()).toBe(true)
		expect(written.length).toBe(2)
		expect(written[1]?.frames[0]?.roleState.toolCallCount).toBe(99)
	})
})
