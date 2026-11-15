import { describe, expect, test } from 'bun:test'
import { createTaskQueue, type QueueItemView, type QueueView, type ResumeClarificationRunResult, type ResumeParkedRunResult } from './index.ts'
import type { ParkedAsk, PauseState } from '../park-state.js'
import type { RunContinuation, RunMeta } from '../types.js'
import { SUPERSEDED_SUSPENDED_RUN_MESSAGE } from '../suspension.js'

type QueuedRunSubmitResult = { ok: true; runId: string } | { ok: false; error: 'run_in_progress' | 'run_id_collision' }

interface QueuedRunSubmission {
	task: string
	effort?: string
	involvement?: string
	logLevel?: string
	continuation?: RunContinuation
}

type SubmitQueuedRun = (submission: QueuedRunSubmission) => QueuedRunSubmitResult

interface RunListEntry {
	runId: string
	task: string | null
	status: RunMeta['status'] | 'unknown'
	endTime: string | null
	summary: string | null
}

function isQueueItemShape(value: unknown): value is QueueItemView {
	if (typeof value !== 'object' || value === null) return false
	if (!('id' in value) || typeof value.id !== 'string') return false
	if (!('task' in value) || typeof value.task !== 'string') return false
	if (!('status' in value) || typeof value.status !== 'string') return false
	if (!('queuedAt' in value) || typeof value.queuedAt !== 'string') return false
	return true
}

function isQueueShape(value: unknown): value is QueueView {
	if (typeof value !== 'object' || value === null) return false
	if (!('items' in value) || !Array.isArray(value.items)) return false
	return value.items.every(isQueueItemShape)
}

function parseQueueText(text: string | null): QueueView {
	if (text === null) return { items: [] }
	const parsed: unknown = JSON.parse(text)
	if (!isQueueShape(parsed)) throw new Error('the fake queue store holds a malformed queue')
	return parsed
}

// The text-only queue store standing in for the filesystem leaves: writes are recorded as text so tests can assert the exact write sequence and decoded views.
function fakeQueueStore(initial: QueueSeedItem[] = []): { store: { read: () => string | null; write: (contents: string) => void }; writes: string[]; items: () => readonly QueueItemView[]; written: () => QueueView[]; readCount: () => number } {
	let current: string | null = initial.length === 0 ? null : JSON.stringify({ version: 1, items: initial })
	let reads = 0
	const writes: string[] = []
	return {
		store: {
			read: () => {
				reads += 1
				return current
			},
			write: (contents) => {
				current = contents
				writes.push(contents)
			},
		},
		writes,
		items: () => parseQueueText(current).items,
		written: () => writes.map((text) => parseQueueText(text)),
		readCount: () => reads,
	}
}

// A fake submitRun recording every call, returning scripted results in order.
function fakeSubmit(scripted: QueuedRunSubmitResult[]): { submitRun: SubmitQueuedRun; calls: QueuedRunSubmission[] } {
	const calls: QueuedRunSubmission[] = []
	const submitRun: SubmitQueuedRun = (submission) => {
		calls.push(submission)
		const next = scripted.shift()
		if (next === undefined) throw new Error('the scripted submit results are exhausted')
		return next
	}
	return { calls, submitRun }
}

interface QueueSeedItem extends QueueItemView {
	resumeRunId?: string
	resumeToolCallId?: string
	answerId?: string
	resumeNote?: string
	yieldedPauseAt?: string
}

function waitingItem(overrides: Partial<QueueSeedItem> = {}): QueueSeedItem {
	return {
		id: 'item-1',
		task: 'fix the parser bug',
		status: 'waiting',
		queuedAt: '2026-01-01T00:00:00.000Z',
		...overrides,
	}
}

function meta(overrides: Partial<RunMeta> = {}): RunMeta {
	return {
		runId: 'run-20260101-010000',
		task: 'fix the parser bug',
		status: 'success',
		startTime: '2026-01-01T00:30:00.000Z',
		endTime: '2026-01-01T00:40:00.000Z',
		...overrides,
	}
}

const SUSPENDED_AT = '2026-01-01T02:00:00.000Z'

function suspendedMeta(runId: string): RunMeta {
	return {
		runId,
		task: 'fix the parser bug',
		status: 'suspended',
		startTime: '2026-01-01T00:30:00.000Z',
		suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up and resume.', suspendedAt: SUSPENDED_AT },
	}
}

function suspendedItem(overrides: Partial<QueueSeedItem> = {}): QueueSeedItem {
	const item = waitingItem({ status: 'suspended', runId: 'run-20260101-010000', suspendedAt: SUSPENDED_AT, ...overrides })
	return item.yielded === true && item.yieldedPauseAt === undefined ? { ...item, yieldedPauseAt: item.suspendedAt } : item
}

// Fake run-meta reader over an in-memory record; ids absent from the record read as null (no run directory).
function fakeMetaReader(metas: Record<string, RunMeta>): (runId: string) => string | null {
	return (runId) => {
		const meta = metas[runId]
		return meta === undefined ? null : JSON.stringify(meta)
	}
}

function fakeRunList(): { listRunIds: () => string[]; readRunListSummary: (runId: string) => RunListEntry; runs: RunListEntry[] } {
	const runs: RunListEntry[] = []
	return {
		listRunIds: () => runs.map((run) => run.runId),
		readRunListSummary: (runId) => {
			const run = runs.find((entry) => entry.runId === runId)
			if (run === undefined) throw new Error(`fake run list has no entry for ${runId}`)
			return run
		},
		runs,
	}
}

function fakeSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
	const delays: number[] = []
	return { sleep: async (ms) => { delays.push(ms) }, delays }
}

const NOW = '2026-01-01T03:00:00.000Z'
const MAX_COLLISION_RETRIES = 3
const COLLISION_RETRY_DELAY_MS = 1100

type PauseSeed = ParkedAsk | 'clarification' | { kind: 'clarification'; deliveredAnswerId?: string; deliveredAnswerConsumed?: boolean } | null

function pauseStateOf(seed: PauseSeed | undefined): PauseState | null {
	if (seed === undefined || seed === null) return null
	if (seed === 'clarification') return { kind: 'clarification' }
	if ('kind' in seed) return { kind: 'clarification', ...(seed.deliveredAnswerId !== undefined ? { deliveredAnswerId: seed.deliveredAnswerId } : {}), ...(seed.deliveredAnswerConsumed !== undefined ? { deliveredAnswerConsumed: seed.deliveredAnswerConsumed } : {}) }
	return { kind: 'parked_ask', ask: seed }
}

interface QueueOverOptions {
	metas?: Record<string, RunMeta>
	runList?: ReturnType<typeof fakeRunList>
	hasActiveRun?: () => boolean
	pauseStates?: Record<string, PauseSeed>
	resumeResults?: ResumeParkedRunResult[]
	clarificationResumeResults?: ResumeClarificationRunResult[]
	hasSuspendedRun?: () => boolean
	pausedRunKind?: () => 'provider' | 'operator' | undefined
	canDispatch?: () => boolean
	writeStates?: Record<string, boolean | null>
	resumeYieldedResults?: Array<{ ok: true; runId: string } | { ok: false; error: 'run_in_progress' | 'run_suspended' | 'run_paused' | 'checkpoint_missing' | 'run_not_resumable' | 'run_not_found' | 'pause_intent_clear_failed' }>
}

function queueOver(store: ReturnType<typeof fakeQueueStore>, submit: ReturnType<typeof fakeSubmit>, options: QueueOverOptions = {}): { tick: () => Promise<void>; onRunSettled: (meta: RunMeta) => Promise<void>; observeShutdown: () => void; answer: (id: string, answer: string) => Promise<unknown>; resumeCalls: Array<{ runId: string; parkedAnswer: { question: string; answer: string; toolCallId: string } }>; clarificationResumeCalls: Array<{ runId: string; id: string; question: string; answer: string }>; resumeYieldedCalls: string[]; resumeYieldedNotes: Array<string | undefined> } {
	const sleep = fakeSleep()
	const metas = options.metas ?? {}
	const runList = options.runList ?? fakeRunList()
	const hasActiveRun = options.hasActiveRun ?? (() => false)
	const pauseStates = options.pauseStates ?? {}
	const resumeScript = [...(options.resumeResults ?? [])]
	const clarificationScript = [...(options.clarificationResumeResults ?? [])]
	const resumeYieldedScript = [...(options.resumeYieldedResults ?? [])]
	const resumeCalls: Array<{ runId: string; parkedAnswer: { question: string; answer: string; toolCallId: string } }> = []
	const clarificationResumeCalls: Array<{ runId: string; id: string; question: string; answer: string }> = []
	const resumeYieldedCalls: string[] = []
	const resumeYieldedNotes: Array<string | undefined> = []
	const taskQueue = createTaskQueue({
		notifyStateChanged: () => {},
		queueStore: store.store,
		readRunMetaById: fakeMetaReader(metas),
		listRunIds: runList.listRunIds,
		readRunListSummary: runList.readRunListSummary,
		readPauseStateById: (runId) => pauseStateOf(pauseStates[runId]),
		readWriteCapableStartedById: (runId) => options.writeStates?.[runId] ?? null,
		resumeParkedRun: (runId, parkedAnswer) => {
			resumeCalls.push({ runId, parkedAnswer })
			return resumeScript.shift() ?? { ok: false, error: 'checkpoint_missing' }
		},
		resumeClarificationRun: (runId, clarificationAnswer) => {
			clarificationResumeCalls.push({ runId, ...clarificationAnswer })
			return clarificationScript.shift() ?? { ok: true, runId }
		},
		resumeYieldedRun: (runId, note) => {
			resumeYieldedCalls.push(runId)
			resumeYieldedNotes.push(note)
			return resumeYieldedScript.shift() ?? { ok: true, runId }
		},
		terminatePausedRun: () => ({ ok: false, error: 'not_found' }),
		submitRun: submit.submitRun,
		hasActiveRun,
		hasSuspendedRun: options.hasSuspendedRun ?? (() => store.items().some((entry) => entry.status === 'suspended')),
		pausedRunKind: options.pausedRunKind ?? (() => undefined),
		canDispatch: options.canDispatch ?? (() => true),
		ensureProviderProbe: () => {},
		sleep: sleep.sleep,
		now: () => NOW,
		generateAnswerId: () => 'answer-1',
	})
	return { tick: () => taskQueue.tick(), onRunSettled: (meta) => taskQueue.onRunSettled(meta), observeShutdown: () => taskQueue.observeShutdown(), answer: (id, answer) => taskQueue.answer(id, answer), resumeCalls, clarificationResumeCalls, resumeYieldedCalls, resumeYieldedNotes }
}

function requireItem(items: readonly QueueSeedItem[], id: string): QueueSeedItem {
	const item = items.find((candidate) => candidate.id === id)
	if (item === undefined) throw new Error(`expected queue item ${id}`)
	return item
}

describe('createTaskQueue tick — dispatch', () => {
	test('dispatch-on-idle: the head waiting item is dispatched, marker first, runId filled on acceptance', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const { tick } = queueOver(store, submit)

		await tick()

		expect(submit.calls.length).toBe(1)
		expect(submit.calls[0]?.task).toBe('fix the parser bug')
		expect(store.writes.length).toBe(2)
		const marker = requireItem(store.written()[0]?.items ?? [], 'item-1')
		expect(marker.status).toBe('active')
		expect(marker.runId).toBeUndefined()
		const dispatched = requireItem(store.items(), 'item-1')
		expect(dispatched.status).toBe('active')
		expect(dispatched.runId).toBe('run-20260101-010000')
	})

	test('no-op-when-busy: a queue with no waiting item submits nothing and writes nothing', async () => {
		const store = fakeQueueStore([
			waitingItem({ id: 'running', status: 'active', runId: 'run-20260101-010000' }),
			waitingItem({ id: 'finished', status: 'done', settledAt: '2026-01-01T01:00:00.000Z' }),
		])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'running' }),
			},
		})

		await tick()

		expect(submit.calls.length).toBe(0)
		expect(store.writes.length).toBe(0)
	})

	test('the dispatching marker is restored to waiting in the same cycle when the slot is busy', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: false, error: 'run_in_progress' }])
		const { tick } = queueOver(store, submit)

		await tick()

		expect(submit.calls.length).toBe(1)
		expect(store.writes.length).toBe(2)
		const marker = requireItem(store.written()[0]?.items ?? [], 'item-1')
		expect(marker.status).toBe('active')
		expect(marker.runId).toBeUndefined()
		const restored = requireItem(store.items(), 'item-1')
		expect(restored.status).toBe('waiting')
		expect(restored.runId).toBeUndefined()
	})

	test('a collision retry sleeps past the one-second run-id resolution and re-reads the queue in a fresh cycle', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([
			{ ok: false, error: 'run_id_collision' },
			{ ok: false, error: 'run_id_collision' },
			{ ok: true, runId: 'run-20260101-010000' },
		])
		const { tick } = queueOver(store, submit)
		const readsBefore = store.readCount()

		await tick()

		expect(submit.calls.length).toBe(3)
		expect(store.readCount()).toBeGreaterThan(readsBefore + 1)
		const dispatched = requireItem(store.items(), 'item-1')
		expect(dispatched.status).toBe('active')
		expect(dispatched.runId).toBe('run-20260101-010000')
	})

	test('the collision retry delay is bounded and an exhausted budget releases the item to waiting', async () => {
		const store = fakeQueueStore([waitingItem()])
		const scripted: QueuedRunSubmitResult[] = []
		for (let attempt = 0; attempt <= MAX_COLLISION_RETRIES; attempt++) scripted.push({ ok: false, error: 'run_id_collision' })
		const submit = fakeSubmit(scripted)
		const { tick } = queueOver(store, submit)

		await tick()

		expect(submit.calls.length).toBe(MAX_COLLISION_RETRIES + 1)
		const released = requireItem(store.items(), 'item-1')
		expect(released.status).toBe('waiting')
		expect(released.runId).toBeUndefined()
	})

	test('the sleep delay passed to the injected sleep crosses the run-id second', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([
			{ ok: false, error: 'run_id_collision' },
			{ ok: true, runId: 'run-20260101-010000' },
		])
		const sleep = fakeSleep()
		const runList = fakeRunList()
		const taskQueue = createTaskQueue({
		notifyStateChanged: () => {},
			queueStore: store.store,
			readRunMetaById: fakeMetaReader({}),
			listRunIds: runList.listRunIds,
			readRunListSummary: runList.readRunListSummary,
			readPauseStateById: () => null,
			readWriteCapableStartedById: () => null,
			resumeYieldedRun: () => ({ ok: false, error: 'run_not_resumable' }),
			resumeParkedRun: () => ({ ok: false, error: 'checkpoint_missing' }),
			resumeClarificationRun: () => ({ ok: false, error: 'checkpoint_missing' }),
			terminatePausedRun: () => ({ ok: false, error: 'not_found' }),
			submitRun: submit.submitRun,
			hasActiveRun: () => false,
			hasSuspendedRun: () => false,
			pausedRunKind: () => undefined,
			canDispatch: () => true,
		ensureProviderProbe: () => {},
			sleep: sleep.sleep,
			now: () => NOW,
		generateAnswerId: () => 'answer-1',
		})

		await taskQueue.tick()

		expect(sleep.delays).toEqual([COLLISION_RETRY_DELAY_MS])
		expect(COLLISION_RETRY_DELAY_MS).toBeGreaterThan(1000)
	})
})

describe('createTaskQueue tick — submission threading', () => {
	test('the item\u2019s effort, involvement, and logLevel overrides thread into the submission; a plain item carries none', async () => {
		const store = fakeQueueStore([
			waitingItem({ id: 'overridden', effort: 'thorough', involvement: 'collaborative', logLevel: 'standard' }),
		])
		const submit = fakeSubmit([
			{ ok: true, runId: 'run-20260101-010000' },
			{ ok: true, runId: 'run-20260101-010001' },
		])
		const { tick } = queueOver(store, submit)

		await tick()

		expect(submit.calls[0]?.effort).toBe('thorough')
		expect(submit.calls[0]?.involvement).toBe('collaborative')
		expect(submit.calls[0]?.logLevel).toBe('standard')

		const plainStore = fakeQueueStore([waitingItem()])
		const plainQueue = queueOver(plainStore, fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }]))
		await plainQueue.tick()
		expect(submit.calls[1]?.effort).toBeUndefined()
		expect(submit.calls[1]?.involvement).toBeUndefined()
		expect(submit.calls[1]?.logLevel).toBeUndefined()
	})

	test('a first queue dispatch threads a briefing-only continuation with no runId, composing the task-text fallback for summary-less runs', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const runList = fakeRunList()
		runList.runs.push(
			{ runId: 'run-20251231-000000', task: 'before queueing', status: 'success', endTime: '2025-12-31T00:00:00.000Z', summary: 'before the item was queued' },
			{ runId: 'run-20260101-003000', task: 'add a footer', status: 'success', endTime: '2026-01-01T00:30:00.000Z', summary: null },
		)
		const sleep = fakeSleep()
		const taskQueue = createTaskQueue({
		notifyStateChanged: () => {},
			queueStore: store.store,
			readRunMetaById: fakeMetaReader({}),
			listRunIds: runList.listRunIds,
			readRunListSummary: runList.readRunListSummary,
			readPauseStateById: () => null,
			readWriteCapableStartedById: () => null,
			resumeYieldedRun: () => ({ ok: false, error: 'run_not_resumable' }),
			resumeParkedRun: () => ({ ok: false, error: 'checkpoint_missing' }),
			resumeClarificationRun: () => ({ ok: false, error: 'checkpoint_missing' }),
			terminatePausedRun: () => ({ ok: false, error: 'not_found' }),
			submitRun: submit.submitRun,
			hasActiveRun: () => false,
			hasSuspendedRun: () => false,
			pausedRunKind: () => undefined,
			canDispatch: () => true,
		ensureProviderProbe: () => {},
			sleep: sleep.sleep,
			now: () => NOW,
		generateAnswerId: () => 'answer-1',
		})

		await taskQueue.tick()

		const continuation = submit.calls[0]?.continuation
		expect(continuation).toBeDefined()
		if (continuation === undefined) return
		expect(continuation.runId).toBeUndefined()
		expect(continuation.status).toBeUndefined()
		expect(continuation.result).toBeUndefined()
		expect(continuation.error).toBeUndefined()
		expect(continuation.briefing).toBeDefined()
		const briefing = continuation.briefing ?? []
		expect(briefing.some((line) => line.startsWith('Queued at 2026-01-01T00:00:00.000Z'))).toBe(true)
		expect(briefing).toContain('- run-20260101-003000: add a footer')
		expect(briefing.some((line) => line.includes('run-20251231-000000'))).toBe(false)
	})

	test('an answered item dispatches at the front as a continuation of its parked run, with the question and answer in the briefing', async () => {
		const priorResult = { status: 'needs_clarification' as const, summary: 'waiting for an answer to: which database?', artifacts: ['notes.md'] }
		const store = fakeQueueStore([
			waitingItem({ continuesFrom: 'run-20260101-003000', question: 'which database?', answer: 'postgres' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-003000': meta({
				runId: 'run-20260101-003000',
				task: 'pick a database',
				status: 'needs_clarification',
				result: priorResult,
				}),
			},
		})

		await tick()

		expect(submit.calls.length).toBe(1)
		const continuation = submit.calls[0]?.continuation
		expect(continuation).toBeDefined()
		if (continuation === undefined) return
		expect(continuation.runId).toBe('run-20260101-003000')
		expect(continuation.task).toBe('pick a database')
		expect(continuation.summary).toBe('waiting for an answer to: which database?')
		expect(continuation.status).toBe('needs_clarification')
		expect(continuation.result).toEqual(priorResult)
		expect(continuation.error).toBeUndefined()
		expect(continuation.briefing).toContain('Resuming from your question: which database?')
		expect(continuation.briefing).toContain('The operator answered: postgres')
	})

	test('an interrupted run\u2019s item re-dispatches with the lineage re-pointed at the interrupted run', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010001' }])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'interrupted', error: { kind: 'interrupted', message: 'the service stopped' } }),
			},
		})

		await tick()

		expect(submit.calls.length).toBe(1)
		const continuation = submit.calls[0]?.continuation
		expect(continuation?.runId).toBe('run-20260101-010000')
		expect(continuation?.summary).toBe('')
		expect(continuation?.status).toBe('interrupted')
		expect(continuation?.error).toEqual({ kind: 'interrupted', message: 'the service stopped' })
		expect(continuation?.result).toBeUndefined()
		const requeued = requireItem(store.items(), 'item-1')
		// The dispatching marker replaced the repaired item: waiting no more, with the runId filled on acceptance.
		expect(requeued.status).toBe('active')
		expect(requeued.runId).toBe('run-20260101-010001')
	})

	test('a superseded suspended run\u2019s active item is cancelled instead of re-dispatched', async () => {
		const runId = 'run-20260101-010000'
		const store = fakeQueueStore([waitingItem({ id: 'superseded', status: 'active', runId })])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010001' }])
		const { tick } = queueOver(store, submit, {
			metas: {
				[runId]: meta({ runId, status: 'interrupted', error: { kind: 'interrupted', message: SUPERSEDED_SUSPENDED_RUN_MESSAGE } }),
			},
		})

		await tick()

		expect(submit.calls.length).toBe(0)
		const cancelled = requireItem(store.items(), 'superseded')
		expect(cancelled.status).toBe('cancelled')
		expect(cancelled.settledAt).toBe('2026-01-01T00:40:00.000Z')
	})
})

describe('createTaskQueue tick — boot repair', () => {
	test('an active item whose run meta is terminal settles from that meta before the dispatch', async () => {
		const store = fakeQueueStore([
			waitingItem({ id: 'stale', status: 'active', runId: 'run-20260101-010000' }),
			waitingItem({ id: 'next' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010001' }])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ result: { status: 'success', summary: 'fixed it' }, endTime: '2026-01-01T00:40:00.000Z' }),
			},
		})

		await tick()

		const settled = requireItem(store.items(), 'stale')
		expect(settled.status).toBe('done')
		expect(settled.resultSummary).toBe('fixed it')
		expect(settled.settledAt).toBe('2026-01-01T00:40:00.000Z')
		// The repair write precedes the next item's dispatching marker.
		expect(requireItem(store.written()[0]?.items ?? [], 'stale').status).toBe('done')
		expect(submit.calls[0]?.task).toBe('fix the parser bug')
	})

	test('an active item with no runId binds to the boot-resumed run on an exact task match', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active' }),
		])
		const submit = fakeSubmit([])
		const runList = fakeRunList()
		runList.runs.push({ runId: 'run-20260101-010000', task: 'fix the parser bug', status: 'running', endTime: null, summary: null })
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'running' }),
			},
			runList: runList,
		})

		await tick()

		const bound = requireItem(store.items(), 'item-1')
		expect(bound.status).toBe('active')
		expect(bound.runId).toBe('run-20260101-010000')
		expect(submit.calls.length).toBe(0)
	})

	test('an active item with no runId returns to waiting when the resumed run\u2019s task differs', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010001' }])
		const runList = fakeRunList()
		runList.runs.push({ runId: 'run-20260101-010000', task: 'a different task', status: 'running', endTime: null, summary: null })
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'running', task: 'a different task' }),
			},
			runList: runList,
		})

		await tick()

		expect(requireItem(store.items(), 'item-1').status).toBe('active')
		expect(submit.calls.length).toBe(1)
	})

	test('an active item with no runId returns to waiting when no run was resumed', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010001' }])
		const { tick } = queueOver(store, submit)

		await tick()

		expect(submit.calls.length).toBe(1)
		expect(requireItem(store.items(), 'item-1').status).toBe('active')
	})

	test('an active item with a runId whose meta still reads running stays untouched', async () => {
		const original = waitingItem({ status: 'active', runId: 'run-20260101-010000' })
		const store = fakeQueueStore([original])
		const submit = fakeSubmit([])
		const runList = fakeRunList()
		runList.runs.push({ runId: 'run-20260101-010000', task: 'fix the parser bug', status: 'running', endTime: null, summary: null })
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'running' }),
			},
			runList: runList,
		})

		await tick()

		const untouched = store.items()[0]
		expect(untouched?.status).toBe('active')
		expect(untouched?.runId).toBe('run-20260101-010000')
		expect(store.writes.length).toBe(0)
		expect(submit.calls.length).toBe(0)
	})

	test('an interrupted item returns to waiting with its lineage, question, and answer preserved', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000', continuesFrom: 'run-20260101-003000', question: 'which database?', answer: 'postgres' }),
		])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'interrupted', error: { kind: 'interrupted', message: 'the service stopped' } }),
			},
			runList: fakeRunList(),
			hasActiveRun: () => true,
		})

		await tick()

		const released = requireItem(store.items(), 'item-1')
		expect(released.status).toBe('waiting')
		expect(released.runId).toBeUndefined()
		expect(released.continuesFrom).toBe('run-20260101-010000')
		expect(released.question).toBe('which database?')
		expect(released.answer).toBe('postgres')
		expect(submit.calls.length).toBe(0)
	})

	test('an active item whose run meta is unreadable (a phantom directory) releases to waiting', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000', question: 'which database?', answer: 'postgres' }),
		])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {},
			runList: fakeRunList(),
			hasActiveRun: () => true,
		})

		await tick()

		const released = requireItem(store.items(), 'item-1')
		expect(released.status).toBe('waiting')
		expect(released.runId).toBeUndefined()
		expect(released.question).toBe('which database?')
		expect(released.answer).toBe('postgres')
		expect(store.writes.length).toBe(1)
		expect(submit.calls.length).toBe(0)
	})

	test('the boot tick with a resumed run holding the slot is a true no-op: no marker write, no submit probe', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {},
			runList: fakeRunList(),
			hasActiveRun: () => true,
		})

		await tick()

		expect(store.writes.length).toBe(0)
		expect(submit.calls.length).toBe(0)
		expect(requireItem(store.items(), 'item-1').status).toBe('waiting')
	})

	test('the boot tick with a resumed run holding the slot restores the head item to waiting', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: false, error: 'run_in_progress' }])
		const { tick } = queueOver(store, submit)

		await tick()

		expect(submit.calls.length).toBe(1)
		expect(requireItem(store.items(), 'item-1').status).toBe('waiting')
	})
})

describe('createTaskQueue tick — suspended boot repair and priority', () => {
	test('an active item whose meta is suspended becomes suspended, preserving the run and pause stamp', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000' }),
			waitingItem({ id: 'next' }),
		])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': suspendedMeta('run-20260101-010000'),
			},
		})

		await tick()

		const paused = requireItem(store.items(), 'item-1')
		expect(paused.status).toBe('suspended')
		expect(paused.runId).toBe('run-20260101-010000')
		expect(paused.suspendedAt).toBe(SUSPENDED_AT)
		expect(submit.calls.length).toBe(0)
		expect(requireItem(store.items(), 'next').status).toBe('waiting')
	})

	test('a suspended item whose meta is suspended is left untouched and blocks the waiting item', async () => {
		const original = suspendedItem()
		const store = fakeQueueStore([original, waitingItem({ id: 'next' })])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': suspendedMeta('run-20260101-010000'),
			},
		})

		await tick()

		expect(store.items()).toEqual([original, waitingItem({ id: 'next' })])
		expect(store.writes.length).toBe(0)
		expect(submit.calls.length).toBe(0)
	})

	test('a suspended item whose meta is running is rebound to the active slot', async () => {
		const store = fakeQueueStore([suspendedItem()])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'running' }),
			},
		})

		await tick()

		const active = requireItem(store.items(), 'item-1')
		expect(active.status).toBe('active')
		expect(active.runId).toBe('run-20260101-010000')
		expect(active.suspendedAt).toBeUndefined()
		expect(submit.calls.length).toBe(0)
	})

	test('a suspended item whose meta is terminal settles from the meta', async () => {
		const store = fakeQueueStore([suspendedItem()])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'success', result: { status: 'success', summary: 'fixed it' }, endTime: '2026-01-01T02:05:00.000Z' }),
			},
		})

		await tick()

		const settled = requireItem(store.items(), 'item-1')
		expect(settled.status).toBe('done')
		expect(settled.resultSummary).toBe('fixed it')
		expect(settled.settledAt).toBe('2026-01-01T02:05:00.000Z')
		expect(submit.calls.length).toBe(0)
	})

	test('a suspended item whose meta settled needs_clarification copies the parked presentation', async () => {
		const runId = 'run-20260101-010000'
		const question = 'which database?'
		const store = fakeQueueStore([suspendedItem({ runId })])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: `waiting for an answer to: ${question}` } }) },
			pauseStates: { [runId]: { roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question, assistantFallback: 'visible assistant text' } },
		})

		await tick()

		const repaired = requireItem(store.items(), 'item-1')
		expect(repaired.status).toBe('needs_input')
		expect(repaired.question).toBe(question)
		expect(repaired.assistantFallback).toBe('visible assistant text')
		expect(submit.calls.length).toBe(0)
	})

	test('a suspended item whose meta is missing is cancelled, never dispatched', async () => {
		const store = fakeQueueStore([suspendedItem()])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit)

		await tick()

		const cancelled = requireItem(store.items(), 'item-1')
		expect(cancelled.status).toBe('cancelled')
		expect(cancelled.settledAt).toBe(NOW)
		expect(submit.calls.length).toBe(0)
	})

	test('a suspended item whose meta is unreadable is cancelled, never dispatched', async () => {
		const store = fakeQueueStore([suspendedItem()])
		const submit = fakeSubmit([])
		// A suspended meta without its suspension record fails validation, exactly like a torn meta file.
		const broken: RunMeta = { runId: 'run-20260101-010000', task: 'fix the parser bug', status: 'suspended', startTime: '2026-01-01T00:30:00.000Z' }
		const { tick } = queueOver(store, submit, {
			metas: { 'run-20260101-010000': broken },
		})

		await tick()

		const cancelled = requireItem(store.items(), 'item-1')
		expect(cancelled.status).toBe('cancelled')
		expect(submit.calls.length).toBe(0)
	})

	test('a suspended item outranks every waiting item even when the submission slot is not seeded', async () => {
		const store = fakeQueueStore([suspendedItem(), waitingItem({ id: 'next' })])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': suspendedMeta('run-20260101-010000'),
			},
		})

		await tick()

		expect(submit.calls.length).toBe(0)
		expect(requireItem(store.items(), 'next').status).toBe('waiting')
	})

	test('the submission-level suspended run blocks dispatch even with no suspended item in the file', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([])
		const { tick } = queueOver(store, submit, {
			metas: {},
			runList: fakeRunList(),
			hasActiveRun: () => false,
			pauseStates: {},
			resumeResults: [],
			clarificationResumeResults: [],
			hasSuspendedRun: () => true,
		})

		await tick()

		expect(submit.calls.length).toBe(0)
		expect(store.writes.length).toBe(0)
		expect(requireItem(store.items(), 'item-1').status).toBe('waiting')
	})
})

describe('createTaskQueue same-run answer resume', () => {
	const parkedAsk: ParkedAsk = { roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?' }

	function answeredItem(overrides: Partial<QueueSeedItem> = {}): QueueSeedItem {
		return {
			...waitingItem({ continuesFrom: 'run-20260101-000500', question: 'which database?', answer: 'postgres', ...overrides }),
			resumeRunId: 'run-20260101-000500',
			resumeToolCallId: 'ask_1',
			answerId: 'answer-1',
		}
	}

	function activeAnsweredItem(overrides: Partial<QueueSeedItem> = {}): QueueSeedItem {
		return answeredItem({ status: 'active', runId: 'run-20260101-000500', ...overrides })
	}

	test('dispatches the answered item into the same run: active marker under the parked id, resume payload, no submitRun', async () => {
		const store = fakeQueueStore([answeredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => false,
			pauseStates: { 'run-20260101-000500': parkedAsk },
			resumeResults: [{ ok: true, runId: 'run-20260101-000500' }],
		})

		await harness.tick()

		expect(harness.resumeCalls).toEqual([{ runId: 'run-20260101-000500', parkedAnswer: { question: 'which database?', answer: 'postgres', toolCallId: 'ask_1' } }])
		expect(submit.calls.length).toBe(0)
		const marker = requireItem(store.written()[0]?.items ?? [], 'item-1')
		expect(marker.status).toBe('active')
		expect(marker.runId).toBe('run-20260101-000500')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.get(stored, 'runId')).toBe('run-20260101-000500')
		// The active marker carries the answer, its id, and the resume pointers so a crash keeps the parked call identity.
		expect(Reflect.get(stored, 'answerId')).toBe('answer-1')
		expect(Reflect.get(stored, 'resumeRunId')).toBe('run-20260101-000500')
		expect(Reflect.get(stored, 'resumeToolCallId')).toBe('ask_1')
	})

	test('a clarification answer records only a run pointer and dispatches the same run', async () => {
		let busy = true
		const runId = 'run-20260101-000500'
		const store = fakeQueueStore([waitingItem({ status: 'needs_input', runId, continuesFrom: 'run-20260101-000000', question: 'I need a decision on the schema' })])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'I need a decision on the schema' } }) },
			runList: fakeRunList(),
			hasActiveRun: () => busy,
			pauseStates: { [runId]: 'clarification' },
		})

		await harness.answer('item-1', 'use the v2 schema')

		const answered: unknown = store.items()[0]
		if (typeof answered !== 'object' || answered === null) throw new Error('expected the answered item')
		expect(Reflect.get(answered, 'status')).toBe('waiting')
		expect(Reflect.get(answered, 'resumeRunId')).toBe(runId)
		expect(Reflect.has(answered, 'resumeToolCallId')).toBe(false)
		expect(Reflect.get(answered, 'continuesFrom')).toBe('run-20260101-000000')
		const answerId = Reflect.get(answered, 'answerId')
		if (typeof answerId !== 'string') throw new Error('expected the answer id to be recorded')

		busy = false
		await harness.tick()

		expect(harness.clarificationResumeCalls).toEqual([{ runId, id: answerId, question: 'I need a decision on the schema', answer: 'use the v2 schema' }])
		expect(harness.resumeCalls).toEqual([])
		expect(submit.calls.length).toBe(0)
		const dispatched: unknown = store.items()[0]
		if (typeof dispatched !== 'object' || dispatched === null) throw new Error('expected the dispatched item')
		expect(Reflect.get(dispatched, 'status')).toBe('active')
		expect(Reflect.get(dispatched, 'runId')).toBe(runId)
	})

	test('a clarification checkpoint whose meta question no longer matches records no resume pointer', async () => {
		const runId = 'run-20260101-000500'
		const store = fakeQueueStore([waitingItem({ status: 'needs_input', runId, continuesFrom: 'run-20260101-000000', question: 'the old question' })])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'a different question now' } }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { [runId]: 'clarification' },
		})

		await harness.answer('item-1', 'the answer')

		const answered: unknown = store.items()[0]
		if (typeof answered !== 'object' || answered === null) throw new Error('expected the answered item')
		expect(Reflect.get(answered, 'status')).toBe('waiting')
		expect(Reflect.has(answered, 'resumeRunId')).toBe(false)
		expect(Reflect.get(answered, 'continuesFrom')).toBe(runId)
		expect(harness.clarificationResumeCalls).toEqual([])
	})

	test('not_clarification falls back to the briefed dispatch with the lineage re-pointed at the paused run', async () => {
		const runId = 'run-20260101-000500'
		const store = fakeQueueStore([{ ...waitingItem({ continuesFrom: 'run-20260101-000000', question: 'I need a decision on the schema', answer: 'use the v2 schema' }), resumeRunId: runId, answerId: 'answer-1' }])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-000600' }])
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'I need a decision on the schema' } }) },
			runList: fakeRunList(),
			hasActiveRun: () => false,
			pauseStates: { [runId]: 'clarification' },
			resumeResults: [],
			clarificationResumeResults: [{ ok: false, error: 'not_clarification' }],
		})

		await harness.tick()

		expect(harness.clarificationResumeCalls.length).toBe(1)
		expect(submit.calls.length).toBe(1)
		expect(submit.calls[0]?.continuation?.runId).toBe(runId)
		expect(submit.calls[0]?.continuation?.briefing).toContain('The operator answered: use the v2 schema')
		const dispatched: unknown = store.items()[0]
		if (typeof dispatched !== 'object' || dispatched === null) throw new Error('expected the dispatched item')
		expect(Reflect.get(dispatched, 'status')).toBe('active')
		expect(Reflect.get(dispatched, 'runId')).toBe('run-20260101-000600')
		expect(Reflect.has(dispatched, 'resumeRunId')).toBe(false)
		expect(Reflect.get(dispatched, 'continuesFrom')).toBe(runId)
	})

	test('an answer with no pause state re-points lineage at the paused run for the briefed dispatch', async () => {
		const runId = 'run-20260101-000500'
		const store = fakeQueueStore([waitingItem({ status: 'needs_input', runId, continuesFrom: 'run-20260101-000000', question: 'which database?' })])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-000600' }])
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification' }) },
		})

		await harness.answer('item-1', 'postgres')

		expect(harness.clarificationResumeCalls).toEqual([])
		expect(submit.calls.length).toBe(1)
		expect(submit.calls[0]?.continuation?.runId).toBe(runId)
		expect(submit.calls[0]?.continuation?.briefing).toContain('The operator answered: postgres')
		const dispatched: unknown = store.items()[0]
		if (typeof dispatched !== 'object' || dispatched === null) throw new Error('expected the dispatched item')
		expect(Reflect.get(dispatched, 'status')).toBe('active')
		expect(Reflect.get(dispatched, 'runId')).toBe('run-20260101-000600')
		expect(Reflect.get(dispatched, 'continuesFrom')).toBe(runId)
	})

	test('run_in_progress restores the answered item to waiting with its pointers intact', async () => {
		const store = fakeQueueStore([answeredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => false,
			pauseStates: { 'run-20260101-000500': parkedAsk },
			resumeResults: [{ ok: false, error: 'run_in_progress' }],
		})

		await harness.tick()

		expect(harness.resumeCalls.length).toBe(1)
		expect(submit.calls.length).toBe(0)
		const restored: unknown = store.items()[0]
		if (typeof restored !== 'object' || restored === null) throw new Error('expected the stored item')
		expect(Reflect.get(restored, 'status')).toBe('waiting')
		expect(Reflect.get(restored, 'answer')).toBe('postgres')
		expect(Reflect.get(restored, 'resumeToolCallId')).toBe('ask_1')
	})

	for (const error of ['checkpoint_missing', 'not_parked'] as const) {
		test(`${error} falls back to the briefed dispatch with the question and answer`, async () => {
			const store = fakeQueueStore([answeredItem()])
			const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-000600' }])
			const harness = queueOver(store, submit, {
				metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
				runList: fakeRunList(),
				hasActiveRun: () => false,
				pauseStates: { 'run-20260101-000500': parkedAsk },
				resumeResults: [{ ok: false, error }],
			})

			await harness.tick()

			expect(harness.resumeCalls.length).toBe(1)
			expect(submit.calls.length).toBe(1)
			const continuation = submit.calls[0]?.continuation
			expect(continuation?.runId).toBe('run-20260101-000500')
			expect(continuation?.briefing).toContain('The operator answered: postgres')
			const dispatched: unknown = store.items()[0]
			if (typeof dispatched !== 'object' || dispatched === null) throw new Error('expected the stored item')
			expect(Reflect.get(dispatched, 'status')).toBe('active')
			expect(Reflect.get(dispatched, 'runId')).toBe('run-20260101-000600')
			expect(Reflect.has(dispatched, 'resumeRunId')).toBe(false)
		})
	}

	test('an answer recorded while another run is active resumes after that run settles', async () => {
		let busy = true
		const store = fakeQueueStore([
			waitingItem({ id: 'active', status: 'active', runId: 'run-20260101-000400' }),
			{ ...waitingItem({ id: 'parked', status: 'needs_input', runId: 'run-20260101-000500', question: 'which database?' }) },
		])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: {
				'run-20260101-000400': meta({ runId: 'run-20260101-000400', result: { status: 'success', summary: 'other done' } }),
				'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }),
			},
			runList: fakeRunList(),
			hasActiveRun: () => busy,
			pauseStates: { 'run-20260101-000500': parkedAsk },
			resumeResults: [{ ok: true, runId: 'run-20260101-000500' }],
		})

		await harness.answer('parked', 'postgres')
		expect(harness.resumeCalls.length).toBe(0)
		expect(requireItem(store.items(), 'parked').status).toBe('waiting')

		busy = false
		await harness.onRunSettled(meta({ runId: 'run-20260101-000400', result: { status: 'success', summary: 'other done' } }))

		expect(harness.resumeCalls.length).toBe(1)
		expect(requireItem(store.items(), 'active').status).toBe('done')
		expect(requireItem(store.items(), 'parked').status).toBe('active')
		expect(requireItem(store.items(), 'parked').runId).toBe('run-20260101-000500')
	})

	test('a re-park with a different tool call settles to needs_input with the new question and drops the old answer', async () => {
		const store = fakeQueueStore([activeAnsweredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => false,
			pauseStates: {
			'run-20260101-000500': { roleId: 'main-0-1', toolCallId: 'ask_new', callId: 'tool:ask_new', questionId: 'ask_new', question: 'and the port?' },
			},
		})

		await harness.onRunSettled(meta({ runId: 'run-20260101-000500', status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'waiting for an answer to: and the port?' } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.question).toBe('and the port?')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.has(stored, 'answer')).toBe(false)
		expect(Reflect.has(stored, 'resumeRunId')).toBe(false)
		expect(Reflect.has(stored, 'resumeToolCallId')).toBe(false)
	})

	test('a same-question re-park with a different tool call is delivered, not redelivered, because the active marker keeps the old call id', async () => {
		const store = fakeQueueStore([activeAnsweredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => false,
			pauseStates: {
			'run-20260101-000500': { roleId: 'main-0-1', toolCallId: 'ask_new', callId: 'tool:ask_new', questionId: 'ask_new', question: 'which database?' },
			},
		})

		await harness.onRunSettled(meta({ runId: 'run-20260101-000500', status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'waiting for an answer to: which database?' } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.question).toBe('which database?')
		expect(harness.clarificationResumeCalls.length).toBe(0)
		expect(harness.resumeCalls.length).toBe(0)
	})

	test('a settlement that still names the answered tool call releases the item instead of settling it', async () => {
		const store = fakeQueueStore([activeAnsweredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { 'run-20260101-000500': parkedAsk },
		})

		await harness.onRunSettled(meta({ runId: 'run-20260101-000500', status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'waiting for an answer to: which database?' } }))

		const released = requireItem(store.items(), 'item-1')
		expect(released.status).toBe('waiting')
		expect(released.answer).toBe('postgres')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.get(stored, 'resumeRunId')).toBe('run-20260101-000500')
		expect(Reflect.get(stored, 'resumeToolCallId')).toBe('ask_1')
		expect(submit.calls.length).toBe(0)
	})

	test('an answer-resumed run that directly finishes needs_clarification settles needs_input with the new question', async () => {
		const store = fakeQueueStore([activeAnsweredItem()])
		const submit = fakeSubmit([])
		// No pause state is available, so the settlement maps to needs_input with the new question and drops the old answer.
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
		})

		await harness.onRunSettled(meta({ runId: 'run-20260101-000500', status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'waiting for an answer to: which scope should I use?' } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.question).toBe('which scope should I use?')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.has(stored, 'answer')).toBe(false)
		expect(Reflect.has(stored, 'resumeRunId')).toBe(false)
		expect(Reflect.has(stored, 'resumeToolCallId')).toBe(false)
		expect(harness.resumeCalls.length).toBe(0)
		expect(submit.calls.length).toBe(0)
	})

	test('a delivered clarification answer followed by a same-question re-pause settles needs_input instead of auto-resuming', async () => {
		const runId = 'run-20260101-000500'
		const question = 'I need a decision on the schema'
		const store = fakeQueueStore([{ ...waitingItem({ status: 'active', runId, continuesFrom: 'run-20260101-000000', question, answer: 'use the v2 schema' }), resumeRunId: runId, answerId: 'answer-1' }])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: question } }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { [runId]: { kind: 'clarification', deliveredAnswerId: 'answer-1', deliveredAnswerConsumed: true } },
		})

		await harness.onRunSettled(meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: question } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.question).toBe(question)
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.has(stored, 'answer')).toBe(false)
		expect(Reflect.has(stored, 'answerId')).toBe(false)
		expect(Reflect.has(stored, 'resumeRunId')).toBe(false)
		expect(harness.clarificationResumeCalls.length).toBe(0)
		expect(submit.calls.length).toBe(0)
	})

	test('boot repair retries a checkpointed but unconsumed clarification answer on the same run', async () => {
		const runId = 'run-20260101-000500'
		const question = 'I need a decision on the schema'
		const store = fakeQueueStore([{ ...waitingItem({ status: 'active', runId, continuesFrom: 'run-20260101-000000', question, answer: 'use the v2 schema' }), resumeRunId: runId, answerId: 'answer-1' }])
		const submit = fakeSubmit([])
		let busy = true
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: question } }) },
			runList: fakeRunList(),
			hasActiveRun: () => busy,
			pauseStates: { [runId]: { kind: 'clarification', deliveredAnswerId: 'answer-1', deliveredAnswerConsumed: false } },
		})

		await harness.tick()

		const waiting: unknown = store.items()[0]
		if (typeof waiting !== 'object' || waiting === null) throw new Error('expected the repaired item')
		expect(Reflect.get(waiting, 'status')).toBe('waiting')
		expect(Reflect.get(waiting, 'resumeRunId')).toBe(runId)
		expect(harness.clarificationResumeCalls).toEqual([])

		busy = false
		await harness.tick()

		expect(harness.clarificationResumeCalls).toEqual([{ runId, id: 'answer-1', question, answer: 'use the v2 schema' }])
		expect(harness.resumeCalls).toEqual([])
		expect(submit.calls.length).toBe(0)
		const resumed: unknown = store.items()[0]
		if (typeof resumed !== 'object' || resumed === null) throw new Error('expected the resumed item')
		expect(Reflect.get(resumed, 'status')).toBe('active')
		expect(Reflect.get(resumed, 'runId')).toBe(runId)
	})

	test('a fallback-dispatched item whose new run pauses on clarification settles needs_input without redelivering', async () => {
		const oldRunId = 'run-20260101-000000'
		const newRunId = 'run-20260101-000900'
		const question = 'the new question'
		const store = fakeQueueStore([{ ...waitingItem({ status: 'active', runId: newRunId, continuesFrom: oldRunId, question, answer: 'the old answer' }), answerId: 'old-answer' }])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { [newRunId]: meta({ runId: newRunId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: question } }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { [newRunId]: { kind: 'clarification', deliveredAnswerId: 'old-answer', deliveredAnswerConsumed: false } },
		})

		await harness.onRunSettled(meta({ runId: newRunId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: question } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.has(stored, 'answer')).toBe(false)
		expect(Reflect.has(stored, 'answerId')).toBe(false)
		expect(harness.clarificationResumeCalls.length).toBe(0)
	})

	test('a fallback-dispatched item whose new run parks on the same question settles needs_input without redelivering', async () => {
		const oldRunId = 'run-20260101-000000'
		const newRunId = 'run-20260101-000900'
		const question = 'which database?'
		const store = fakeQueueStore([{ ...waitingItem({ status: 'active', runId: newRunId, continuesFrom: oldRunId, question, answer: 'the old answer' }), answerId: 'old-answer' }])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { [newRunId]: meta({ runId: newRunId, status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { [newRunId]: { roleId: 'main-0-1', toolCallId: 'ask_2', callId: 'tool:ask_2', questionId: 'ask_2', question } },
		})

		await harness.onRunSettled(meta({ runId: newRunId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: `waiting for an answer to: ${question}` } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.has(stored, 'answer')).toBe(false)
		expect(Reflect.has(stored, 'answerId')).toBe(false)
		expect(harness.resumeCalls.length).toBe(0)
	})

	test('a clarification receipt followed by a later parked ask with the same text settles needs_input', async () => {
		const runId = 'run-20260101-000500'
		const question = 'which database?'
		const store = fakeQueueStore([{ ...waitingItem({ status: 'active', runId, continuesFrom: 'run-20260101-000000', question, answer: 'the old clarification answer' }), resumeRunId: runId, answerId: 'answer-1' }])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { [runId]: { roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question } },
		})

		await harness.onRunSettled(meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: `waiting for an answer to: ${question}` } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.has(stored, 'answer')).toBe(false)
		expect(Reflect.has(stored, 'answerId')).toBe(false)
		expect(harness.resumeCalls.length).toBe(0)
	})

	test('boot repair releases an answered item whose parked checkpoint still names its call', async () => {
		const store = fakeQueueStore([activeAnsweredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'needs_clarification' }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { 'run-20260101-000500': parkedAsk },
		})

		await harness.tick()

		const released = requireItem(store.items(), 'item-1')
		expect(released.status).toBe('waiting')
		expect(released.answer).toBe('postgres')
		const stored: unknown = store.items()[0]
		if (typeof stored !== 'object' || stored === null) throw new Error('expected the stored item')
		expect(Reflect.get(stored, 'resumeRunId')).toBe('run-20260101-000500')
		expect(Reflect.get(stored, 'resumeToolCallId')).toBe('ask_1')
		expect(harness.resumeCalls.length).toBe(0)
		expect(submit.calls.length).toBe(0)
	})

	test('an answered item whose run is still running is left untouched, not released', async () => {
		const store = fakeQueueStore([activeAnsweredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', status: 'running' }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
			pauseStates: { 'run-20260101-000500': parkedAsk },
		})

		await harness.tick()

		const untouched = requireItem(store.items(), 'item-1')
		expect(untouched.status).toBe('active')
		expect(untouched.runId).toBe('run-20260101-000500')
		expect(store.writes.length).toBe(0)
	})

	test('an answered item whose resumed run succeeded settles done even after the checkpoint is gone', async () => {
		const store = fakeQueueStore([activeAnsweredItem()])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { 'run-20260101-000500': meta({ runId: 'run-20260101-000500', result: { status: 'success', summary: 'resumed and done' } }) },
			runList: fakeRunList(),
			hasActiveRun: () => true,
		})

		await harness.tick()

		const settled = requireItem(store.items(), 'item-1')
		expect(settled.status).toBe('done')
		expect(settled.resultSummary).toBe('resumed and done')
		expect(harness.resumeCalls.length).toBe(0)
	})
})

describe('createTaskQueue onRunSettled', () => {
	test('error mapping: a failed run marks its item error and the settlement tick dispatches the next item', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000' }),
			waitingItem({ id: 'next' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010001' }])
		const { onRunSettled } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'error', result: { status: 'error', summary: 'could not fix', error: { kind: 'loop_detected', message: 'the test suite hangs' } } }),
			},
		})

		await onRunSettled(meta({ status: 'error', result: { status: 'error', summary: 'could not fix', error: { kind: 'loop_detected', message: 'the test suite hangs' } } }))

		const failed = requireItem(store.items(), 'item-1')
		expect(failed.status).toBe('error')
		expect(failed.resultSummary).toBe('could not fix')
		expect(failed.error).toBe('the test suite hangs')
		expect(failed.settledAt).toBe(NOW)
		expect(submit.calls.length).toBe(1)
		expect(submit.calls[0]?.task).toBe('fix the parser bug')
		// Park ordering: the mapping write precedes the settlement tick's dispatching marker.
		expect(requireItem(store.written()[0]?.items ?? [], 'item-1').status).toBe('error')
		expect(requireItem(store.written()[1]?.items ?? [], 'next').status).toBe('active')
	})

	test('success maps to done with the result summary', async () => {
		const store = fakeQueueStore([waitingItem({ status: 'active', runId: 'run-20260101-010000' })])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit)

		await onRunSettled(meta({ result: { status: 'success', summary: 'fixed it' } }))

		const settled = requireItem(store.items(), 'item-1')
		expect(settled.status).toBe('done')
		expect(settled.resultSummary).toBe('fixed it')
		expect(settled.settledAt).toBe(NOW)
	})

	test('an operator pause maps the active item to suspended with its own pause time and skips the tick', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000' }),
			waitingItem({ id: 'next' }),
		])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit)
		const pausedAt = '2026-01-01T03:00:00.000Z'

		await onRunSettled(meta({ status: 'suspended', endTime: undefined, pause: { message: 'The operator paused this run.', pausedAt } }))

		const paused = requireItem(store.items(), 'item-1')
		expect(paused.status).toBe('suspended')
		expect(paused.suspendedAt).toBe(pausedAt)
		expect(store.writes.length).toBe(1)
		expect(submit.calls.length).toBe(0)
	})

	test('a suspended meta maps the active item to suspended and does not tick or dispatch waiting work', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000' }),
			waitingItem({ id: 'next' }),
		])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit)

		await onRunSettled(suspendedMeta('run-20260101-010000'))

		const paused = requireItem(store.items(), 'item-1')
		expect(paused.status).toBe('suspended')
		expect(paused.runId).toBe('run-20260101-010000')
		expect(paused.suspendedAt).toBe(SUSPENDED_AT)
		expect(paused.settledAt).toBeUndefined()
		expect(paused.resultSummary).toBeUndefined()
		expect(paused.error).toBeUndefined()
		// The mapping is the only write: no settlement tick ran, so the next waiting item was never dispatched.
		expect(store.writes.length).toBe(1)
		expect(submit.calls.length).toBe(0)
		expect(requireItem(store.items(), 'next').status).toBe('waiting')
	})

	test('a re-park preserves the item\u2019s original lineage instead of re-pointing it at the attempt', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000', continuesFrom: 'run-20260101-003000' }),
		])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'needs_clarification' }),
			},
		})

		await onRunSettled(meta({
			status: 'needs_clarification',
			result: { status: 'needs_clarification', summary: 'waiting for an answer to: and the port?' },
		}))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.question).toBe('and the port?')
		expect(parked.continuesFrom).toBe('run-20260101-003000')
		expect(parked.settledAt).toBeUndefined()
		// Nothing else is waiting, so no dispatch followed the park.
		expect(submit.calls.length).toBe(0)
	})

	test('a parked settlement copies the pause presentation onto the needs_input item in full', async () => {
		const runId = 'run-20260101-010000'
		const question = 'which database?'
		const longFallback = `I need this before writing migrations. ${'y'.repeat(20_000)}`
		const store = fakeQueueStore([waitingItem({ status: 'active', runId })])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification' }) },
			pauseStates: { [runId]: { roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question, assistantFallback: longFallback } },
		})

		await onRunSettled(meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: `waiting for an answer to: ${question}` } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.question).toBe(question)
		expect(parked.context).toBeUndefined()
		expect(parked.assistantFallback).toBe(longFallback)
		expect(requireItem(store.written()[0]?.items ?? [], 'item-1').assistantFallback).toBe(longFallback)
	})

	test('a re-park replaces the previous presentation with the new pause state', async () => {
		const runId = 'run-20260101-010000'
		const question = 'and the port?'
		const store = fakeQueueStore([waitingItem({ status: 'active', runId, context: 'stale context', assistantFallback: 'stale fallback' })])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification' }) },
			pauseStates: { [runId]: { roleId: 'main-0-1', toolCallId: 'ask_2', callId: 'tool:ask_2', questionId: 'ask_2', question, context: 'new context' } },
		})

		await onRunSettled(meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: `waiting for an answer to: ${question}` } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.context).toBe('new context')
		expect(parked.assistantFallback).toBeUndefined()
	})

	test('a direct clarification settlement drops any previous presentation', async () => {
		const runId = 'run-20260101-010000'
		const store = fakeQueueStore([waitingItem({ status: 'active', runId, context: 'stale context', assistantFallback: 'stale fallback' })])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification' }) },
			pauseStates: { [runId]: 'clarification' },
		})

		await onRunSettled(meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'I need a decision on the schema' } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.context).toBeUndefined()
		expect(parked.assistantFallback).toBeUndefined()
	})

	test('boot repair of a crash-parked active item copies the pause presentation', async () => {
		const runId = 'run-20260101-010000'
		const question = 'which database?'
		const store = fakeQueueStore([waitingItem({ status: 'active', runId })])
		const submit = fakeSubmit([])
		const harness = queueOver(store, submit, {
			metas: { [runId]: meta({ runId, status: 'needs_clarification', result: { status: 'needs_clarification', summary: `waiting for an answer to: ${question}` } }) },
			pauseStates: { [runId]: { roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question, context: 'explicit context' } },
			hasActiveRun: () => true,
		})

		await harness.tick()

		const repaired = requireItem(store.items(), 'item-1')
		expect(repaired.status).toBe('needs_input')
		expect(repaired.question).toBe(question)
		expect(repaired.context).toBe('explicit context')
		expect(repaired.assistantFallback).toBeUndefined()
		expect(submit.calls.length).toBe(0)
	})

	test('an interrupted meta is never settled: the active item stays untouched and no mapping write happens', async () => {
		const store = fakeQueueStore([waitingItem({ status: 'active', runId: 'run-20260101-010000' })])
		const submit = fakeSubmit([])
		// The run's own meta still reads running, so the settlement tick's repair leaves the item alone and this isolates the settlement mapping's refusal.
		const { onRunSettled } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ status: 'running' }),
			},
			runList: fakeRunList(),
			hasActiveRun: () => true,
		})

		await onRunSettled(meta({ status: 'interrupted', error: { kind: 'interrupted', message: 'the service stopped' } }))

		const untouched = requireItem(store.items(), 'item-1')
		expect(untouched.status).toBe('active')
		expect(untouched.runId).toBe('run-20260101-010000')
		expect(store.writes.length).toBe(0)
		expect(submit.calls.length).toBe(0)
	})

	test('a directly-finished needs_clarification summary is stored verbatim as the question', async () => {
		const store = fakeQueueStore([waitingItem({ status: 'active', runId: 'run-20260101-010000' })])
		const submit = fakeSubmit([])
		const { onRunSettled } = queueOver(store, submit)

		await onRunSettled(meta({ status: 'needs_clarification', result: { status: 'needs_clarification', summary: 'I need a decision on the schema' } }))

		const parked = requireItem(store.items(), 'item-1')
		expect(parked.status).toBe('needs_input')
		expect(parked.question).toBe('I need a decision on the schema')
	})

	test('a settlement of a run the queue does not know writes no mapping but still ticks', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const { onRunSettled } = queueOver(store, submit)

		await onRunSettled(meta({ runId: 'run-20260101-999999' }))

		// No mapping write for the unknown run; the tick itself dispatched the head item (marker + fill).
		expect(store.writes.length).toBe(2)
		expect(submit.calls.length).toBe(1)
	})
})

describe('createTaskQueue briefing', () => {
	test('returns no lines when nothing happened while the item waited', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const { tick } = queueOver(store, submit)

		await tick()

		const briefing = submit.calls[0]?.continuation?.briefing ?? []
		expect(briefing).toEqual([])
	})

	test('when there is something to report it opens with the platform marker and the queued-at line, and ends with the standing instruction', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const runList = fakeRunList()
		runList.runs.push({ runId: 'run-20260101-003000', task: 'add a footer', status: 'success', endTime: '2026-01-01T00:30:00.000Z', summary: 'added a footer' })
		const { tick } = queueOver(store, submit, {
			metas: {},
			runList: runList,
		})

		await tick()

		const briefing = submit.calls[0]?.continuation?.briefing ?? []
		expect(briefing[0]).toBe('[Queued-task briefing — what happened while this task waited in the queue.]')
		expect(briefing[1]).toBe('Queued at 2026-01-01T00:00:00.000Z.')
		expect(briefing[briefing.length - 1]).toContain('The workspace may have changed since this task was queued')
	})

	test('lists runs completed since queuedAt, sorted, with the task-text fallback when the summary is null', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const runList = fakeRunList()
		runList.runs.push(
			{ runId: 'run-20260101-020000', task: 'add a footer', status: 'success', endTime: '2026-01-01T02:00:00.000Z', summary: null },
			{ runId: 'run-20260101-010000', task: 'fix the parser', status: 'success', endTime: '2026-01-01T01:00:00.000Z', summary: 'fixed the parser' },
			{ runId: 'run-20251231-000000', task: 'before queueing', status: 'success', endTime: '2025-12-31T00:00:00.000Z', summary: 'before the item was queued' },
			{ runId: 'run-20260101-030000', task: 'in flight', status: 'running', endTime: null, summary: null },
		)
		const { tick } = queueOver(store, submit, {
			metas: {},
			runList: runList,
		})

		await tick()

		const briefing = submit.calls[0]?.continuation?.briefing ?? []
		expect(briefing.filter((line) => line.startsWith('- run-'))).toEqual([
			'- run-20260101-010000: fixed the parser',
			'- run-20260101-020000: add a footer',
		])
	})

	test('lists queue items cancelled while the item waited', async () => {
		const store = fakeQueueStore([
			waitingItem(),
			waitingItem({ id: 'cancelled-1', status: 'cancelled', settledAt: '2026-01-01T01:00:00.000Z' }),
			waitingItem({ id: 'cancelled-before', status: 'cancelled', settledAt: '2025-12-31T00:00:00.000Z' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const { tick } = queueOver(store, submit)

		await tick()

		const briefing = submit.calls[0]?.continuation?.briefing ?? []
		expect(briefing.filter((line) => line.startsWith('- '))).toEqual(['- fix the parser bug'])
	})

	test('carries the question and the operator\u2019s answer on a needs_input resume', async () => {
		const store = fakeQueueStore([waitingItem({ question: 'which database?', answer: 'postgres' })])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const { tick } = queueOver(store, submit)

		await tick()

		const briefing = submit.calls[0]?.continuation?.briefing ?? []
		expect(briefing).toContain('Resuming from your question: which database?')
		expect(briefing).toContain('The operator answered: postgres')
	})

	test('excludes the continued run from the completed-run briefing while carrying its outcome for the fallback turns', async () => {
		const priorResult = { status: 'error' as const, summary: 'prior failed', artifacts: ['out.txt'] }
		const store = fakeQueueStore([waitingItem({ continuesFrom: 'run-20260101-010000', question: 'which database?', answer: 'postgres' })])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-040000' }])
		const runList = fakeRunList()
		runList.runs.push(
			{ runId: 'run-20260101-010000', task: 'prior task', status: 'success', endTime: '2026-01-01T00:40:00.000Z', summary: 'prior summary' },
			{ runId: 'run-20260101-020000', task: 'another task', status: 'success', endTime: '2026-01-01T02:00:00.000Z', summary: 'another summary' },
		)
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ runId: 'run-20260101-010000', task: 'prior task', status: 'error', result: priorResult }),
			},
			runList: runList,
		})

		await tick()

		const continuation = submit.calls[0]?.continuation
		expect(continuation?.result).toEqual(priorResult)
		expect(continuation?.task).toBe('prior task')
		const briefing = continuation?.briefing ?? []
		expect(briefing.some((line) => line.includes('run-20260101-010000'))).toBe(false)
		expect(briefing).toContain('- run-20260101-020000: another summary')
		expect(briefing).toContain('Resuming from your question: which database?')
		expect(briefing).toContain('The operator answered: postgres')
	})

	test('keeps the continued run in the briefing when a degraded prior meta carries no replayable outcome', async () => {
		const store = fakeQueueStore([waitingItem({ continuesFrom: 'run-20260101-010000', question: 'which database?', answer: 'postgres' })])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-040000' }])
		const runList = fakeRunList()
		runList.runs.push({ runId: 'run-20260101-010000', task: 'prior task', status: 'success', endTime: '2026-01-01T00:40:00.000Z', summary: 'prior summary' })
		const { tick } = queueOver(store, submit, {
			metas: {
				'run-20260101-010000': meta({ runId: 'run-20260101-010000', task: 'prior task', status: 'running' }),
			},
			runList: runList,
		})

		await tick()

		const continuation = submit.calls[0]?.continuation
		expect(continuation?.runId).toBeUndefined()
		expect(continuation?.result).toBeUndefined()
		expect(continuation?.briefing).toContain('- run-20260101-010000: prior summary')
		expect(continuation?.briefing).toContain('Resuming from your question: which database?')
	})

	test('keeps only the most recent runs when the history exceeds the cap', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const runList = fakeRunList()
		for (let index = 0; index < 25; index++) {
			runList.runs.push({
				runId: `run-20260101-${String(index).padStart(6, '0')}`,
				task: `task ${index}`,
				status: 'success',
				endTime: `2026-01-01T00:${String(index).padStart(2, '0')}:00.000Z`,
				summary: `summary ${index}`,
			})
		}
		const { tick } = queueOver(store, submit, {
			metas: {},
			runList: runList,
		})

		await tick()

		const runLines = (submit.calls[0]?.continuation?.briefing ?? []).filter((line) => line.startsWith('- run-'))
		expect(runLines.length).toBe(20)
		expect(runLines[0]).toContain('summary 5')
		expect(runLines[runLines.length - 1]).toContain('summary 24')
	})
})

describe('createTaskQueue shutdown gate', () => {
	test('after the shutdown signal a settled item still maps but no new run starts', async () => {
		const store = fakeQueueStore([
			waitingItem({ status: 'active', runId: 'run-20260101-010000' }),
			waitingItem({ id: 'next' }),
		])
		const submit = fakeSubmit([])
		const { onRunSettled, observeShutdown } = queueOver(store, submit)

		observeShutdown()
		await onRunSettled(meta({ result: { status: 'success', summary: 'done in the drain' } }))

		const settled = requireItem(store.items(), 'item-1')
		expect(settled.status).toBe('done')
		expect(submit.calls.length).toBe(0)
	})

	test('a tick after the shutdown signal dispatches nothing', async () => {
		const store = fakeQueueStore([waitingItem()])
		const submit = fakeSubmit([])
		const { tick, observeShutdown } = queueOver(store, submit)

		observeShutdown()
		await tick()

		expect(submit.calls.length).toBe(0)
		expect(store.writes.length).toBe(0)
	})
})

describe('createTaskQueue tick — yielded operator pauses', () => {
	const OPERATOR_PAUSE = { message: 'The operator paused this run.', pausedAt: SUSPENDED_AT }

	function operatorPausedMeta(runId: string): RunMeta {
		return { runId, task: 'fix the parser bug', status: 'suspended', startTime: '2026-01-01T00:30:00.000Z', pause: OPERATOR_PAUSE }
	}

	test('a yielded item at the head resumes its same run and clears the marker after acceptance', async () => {
		const runId = 'run-20260101-010000'
		const store = fakeQueueStore([suspendedItem({ id: 's1', runId, yielded: true, resumeNote: 'carry on' })])
		const submit = fakeSubmit([])
		const queue = queueOver(store, submit, { metas: { [runId]: operatorPausedMeta(runId) }, hasSuspendedRun: () => false, writeStates: { [runId]: false } })

		await queue.tick()

		expect(queue.resumeYieldedCalls).toEqual([runId])
		expect(submit.calls.length).toBe(0)
		const item = requireItem(store.items(), 's1')
		expect(item.status).toBe('active')
		expect(item.runId).toBe(runId)
		expect(item.yielded).toBeUndefined()
		expect(item.resumeNote).toBeUndefined()
		expect(item.yieldedPauseAt).toBeUndefined()
	})

	test('waiting work ahead of a yielded item dispatches first, then the yielded run resumes when it reaches the head', async () => {
		const yieldedRunId = 'run-20260101-020000'
		const store = fakeQueueStore([
			waitingItem({ id: 'w1' }),
			suspendedItem({ id: 's1', runId: yieldedRunId, yielded: true }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const queue = queueOver(store, submit, { metas: { [yieldedRunId]: operatorPausedMeta(yieldedRunId) }, hasSuspendedRun: () => false })

		await queue.tick()

		expect(submit.calls.length).toBe(1)
		expect(queue.resumeYieldedCalls).toEqual([])
		expect(requireItem(store.items(), 'w1').status).toBe('active')
		expect(requireItem(store.items(), 's1').status).toBe('suspended')
		expect(requireItem(store.items(), 's1').yielded).toBe(true)

		await queue.onRunSettled(meta({ runId: 'run-20260101-010000' }))

		expect(queue.resumeYieldedCalls).toEqual([yieldedRunId])
		expect(requireItem(store.items(), 's1').status).toBe('active')
		expect(requireItem(store.items(), 's1').yielded).toBeUndefined()
	})

	test('a provider suspension still blocks dispatch and yielded resumption', async () => {
		const yieldedRunId = 'run-20260101-020000'
		const store = fakeQueueStore([
			waitingItem({ id: 'w1' }),
			suspendedItem({ id: 's1', runId: yieldedRunId, yielded: true }),
		])
		const submit = fakeSubmit([])
		const queue = queueOver(store, submit, {
			metas: { [yieldedRunId]: operatorPausedMeta(yieldedRunId) },
			hasSuspendedRun: () => true,
			pausedRunKind: () => 'provider',
		})

		await queue.tick()

		expect(submit.calls.length).toBe(0)
		expect(queue.resumeYieldedCalls).toEqual([])
		expect(requireItem(store.items(), 's1').status).toBe('suspended')
		expect(requireItem(store.items(), 's1').yielded).toBe(true)
	})

	test('boot repair restores a yielded active marker to suspended with its yield when the pause identity matches', async () => {
		const runId = 'run-20260101-020000'
		const store = fakeQueueStore([waitingItem({ id: 's1', status: 'active', runId, yielded: true, resumeNote: 'carry on', yieldedPauseAt: OPERATOR_PAUSE.pausedAt })])
		const queue = queueOver(store, fakeSubmit([]), { metas: { [runId]: operatorPausedMeta(runId) }, hasActiveRun: () => true })

		await queue.tick()

		const item = requireItem(store.items(), 's1')
		expect(item.status).toBe('suspended')
		expect(item.runId).toBe(runId)
		expect(item.yielded).toBe(true)
	})

	test('boot repair drops the yield when the suspended meta is a provider suspension', async () => {
		const runId = 'run-20260101-020000'
		const store = fakeQueueStore([waitingItem({ id: 's1', status: 'active', runId, yielded: true, resumeNote: 'carry on', yieldedPauseAt: OPERATOR_PAUSE.pausedAt })])
		const queue = queueOver(store, fakeSubmit([]), { metas: { [runId]: suspendedMeta(runId) }, hasActiveRun: () => true })

		await queue.tick()

		const item = requireItem(store.items(), 's1')
		expect(item.status).toBe('suspended')
		expect(item.yielded).toBeUndefined()
		expect(item.resumeNote).toBeUndefined()
		expect(item.yieldedPauseAt).toBeUndefined()
	})

	test('boot repair drops the yield when a new operator pause has a different pausedAt', async () => {
		const runId = 'run-20260101-020000'
		const newPause = { message: 'The operator paused this run.', pausedAt: '2026-01-01T04:00:00.000Z' }
		const newPauseMeta: RunMeta = { runId, task: 'fix the parser bug', status: 'suspended', startTime: '2026-01-01T00:30:00.000Z', pause: newPause }
		const store = fakeQueueStore([waitingItem({ id: 's1', status: 'active', runId, yielded: true, resumeNote: 'carry on', yieldedPauseAt: OPERATOR_PAUSE.pausedAt })])
		const queue = queueOver(store, fakeSubmit([]), { metas: { [runId]: newPauseMeta }, hasActiveRun: () => true })

		await queue.tick()

		const item = requireItem(store.items(), 's1')
		expect(item.status).toBe('suspended')
		expect(item.yielded).toBeUndefined()
		expect(item.resumeNote).toBeUndefined()
		expect(item.yieldedPauseAt).toBeUndefined()
	})

	test('suspended yielded repair adopts the current pause time and drops the marker for a different pause or provider suspension', async () => {
		const runId = 'run-20260101-020000'
		const oldPauseAt = '2026-01-01T01:00:00.000Z'
		const newPause = { message: 'The operator paused this run.', pausedAt: '2026-01-01T04:00:00.000Z' }
		const newPauseMeta: RunMeta = { runId, task: 'fix the parser bug', status: 'suspended', startTime: '2026-01-01T00:30:00.000Z', pause: newPause }
		const operatorStore = fakeQueueStore([suspendedItem({ id: 's1', runId, suspendedAt: oldPauseAt, yielded: true, resumeNote: 'carry on', yieldedPauseAt: oldPauseAt })])
		const operatorQueue = queueOver(operatorStore, fakeSubmit([]), { metas: { [runId]: newPauseMeta }, hasActiveRun: () => true })

		await operatorQueue.tick()

		const repaused = requireItem(operatorStore.items(), 's1')
		expect(repaused.status).toBe('suspended')
		expect(repaused.suspendedAt).toBe(newPause.pausedAt)
		expect(repaused.yielded).toBeUndefined()
		expect(repaused.resumeNote).toBeUndefined()
		expect(repaused.yieldedPauseAt).toBeUndefined()

		const providerStore = fakeQueueStore([suspendedItem({ id: 's2', runId, suspendedAt: oldPauseAt, yielded: true, resumeNote: 'carry on', yieldedPauseAt: oldPauseAt })])
		const providerQueue = queueOver(providerStore, fakeSubmit([]), { metas: { [runId]: suspendedMeta(runId) }, hasActiveRun: () => true })

		await providerQueue.tick()

		const suspended = requireItem(providerStore.items(), 's2')
		expect(suspended.status).toBe('suspended')
		expect(suspended.suspendedAt).toBe(SUSPENDED_AT)
		expect(suspended.yielded).toBeUndefined()
		expect(suspended.resumeNote).toBeUndefined()
		expect(suspended.yieldedPauseAt).toBeUndefined()
	})

	test('the scheduler threads the yielded item\u2019s resume note into the same-run resume', async () => {
		const runId = 'run-20260101-020000'
		const store = fakeQueueStore([suspendedItem({ id: 's1', runId, yielded: true, resumeNote: 'wait for the queue' })])
		const queue = queueOver(store, fakeSubmit([]), { metas: { [runId]: operatorPausedMeta(runId) }, hasSuspendedRun: () => false })

		await queue.tick()

		expect(queue.resumeYieldedCalls).toEqual([runId])
		expect(queue.resumeYieldedNotes).toEqual(['wait for the queue'])
	})

	test('boot repair of an active yielded marker reaches the head and resumes the run', async () => {
		const runId = 'run-20260101-020000'
		const store = fakeQueueStore([waitingItem({ id: 's1', status: 'active', runId, yielded: true, yieldedPauseAt: OPERATOR_PAUSE.pausedAt })])
		const queue = queueOver(store, fakeSubmit([]), { metas: { [runId]: operatorPausedMeta(runId) }, hasSuspendedRun: () => false })

		await queue.tick()

		expect(queue.resumeYieldedCalls).toEqual([runId])
		const item = requireItem(store.items(), 's1')
		expect(item.status).toBe('active')
		expect(item.yielded).toBeUndefined()
	})

	test('a settled suspension does not carry the yield into the new pause', async () => {
		const runId = 'run-20260101-020000'
		const store = fakeQueueStore([waitingItem({ id: 's1', status: 'active', runId, yielded: true })])
		const queue = queueOver(store, fakeSubmit([]), { metas: { [runId]: suspendedMeta(runId) } })

		await queue.onRunSettled(suspendedMeta(runId))

		const item = requireItem(store.items(), 's1')
		expect(item.status).toBe('suspended')
		expect(item.yielded).toBeUndefined()
	})

	test('a yielded resume failure restores suspended plus yielded for every transient conflict', async () => {
		const runId = 'run-20260101-020000'
		for (const error of ['run_in_progress', 'run_paused', 'pause_intent_clear_failed'] as const) {
			const store = fakeQueueStore([suspendedItem({ id: 's1', runId, yielded: true, resumeNote: 'keep me', yieldedPauseAt: OPERATOR_PAUSE.pausedAt })])
			const queue = queueOver(store, fakeSubmit([]), {
				metas: { [runId]: operatorPausedMeta(runId) },
				hasSuspendedRun: () => false,
				resumeYieldedResults: [{ ok: false, error }],
			})

			await queue.tick()

			const restored = requireItem(store.items(), 's1')
			expect(restored.status).toBe('suspended')
			expect(restored.yielded).toBe(true)
		}
	})

	test('an unresumable yielded head is cancelled and the work behind it dispatches', async () => {
		const runId = 'run-20260101-020000'
		const store = fakeQueueStore([
			suspendedItem({ id: 's1', runId, yielded: true }),
			waitingItem({ id: 'w1' }),
		])
		const submit = fakeSubmit([{ ok: true, runId: 'run-20260101-010000' }])
		const queue = queueOver(store, submit, {
			metas: { [runId]: operatorPausedMeta(runId) },
			hasSuspendedRun: () => false,
			resumeYieldedResults: [{ ok: false, error: 'checkpoint_missing' }],
		})

		await queue.tick()

		expect(requireItem(store.items(), 's1').status).toBe('cancelled')
		expect(submit.calls.length).toBe(1)
		expect(requireItem(store.items(), 'w1').status).toBe('active')
	})
})
