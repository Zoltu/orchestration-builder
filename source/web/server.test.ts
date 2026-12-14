import { describe, expect, test } from 'bun:test'
import { createWebHumanBackend, type WebHumanBackend } from '../executor/human-backend.ts'
import { createInterruptChannel, createInterruptQueue, type InterruptChannel } from '../executor/interrupts.ts'
import { createOperatorPauseChannel } from '../executor/operator-pause.ts'
import { createRunState } from '../executor/run-state.ts'
import { createReadPauseStateById, createReadWriteCapableStartedById, createResumeClarificationRun, createResumeErroredOrSuspendedRun, createResumeParkedRun, createResumeYieldedRun, createRunSubmission, createTerminatePausedRun, type ResumeRun, type RunSubmission, type StartRun } from '../executor/run-submission.ts'
import { createTaskQueue, type QueueItemView, type QueueView } from '../executor/queue/index.ts'
import type { RunCheckpoint } from '../executor/checkpoint.ts'
import { createListCurrentRunIds, type ListRunIds, type ProjectSettings, type ReadProjectSettings, type ReadRunFormat, type WriteProjectSettings, type RunSnapshotRaw, type RunSnapshotStats, type RunSummaryStats } from '../executor/persistence.ts'
import type { DeploymentConfig, EffortLevel, GuildConfig, InvolvementLevel, LogEvent, LogLevel, RunContinuation, RunMeta } from '../executor/types.js'
import type { HealthView } from '../executor/index.js'
import { isObject, isRunMeta } from '../executor/validation.ts'
import { parseLogEvents, parseRunMeta, type RunSnapshot } from '../run-log/index.js'
import { BODY_OMITTED_PLACEHOLDER, createMaterializationBudget, materializeEventForDisplay, materializeEventWithBudget } from '../run-log/store/index.js'
import type { BuildInfo } from './build-info.ts'
import { createTaskThreadCoreReader, createTaskThreadReader, createThreadJournalStore } from '../task-thread/index.ts'
import type { TaskThreadReaderResult, TaskThreadResponse, TaskThreadSummarySnapshot } from '../task-thread/index.ts'
import type { TaskSummary } from '../task-thread/summary.ts'
import { createRunListCache } from './run-list-cache.ts'
import { applyFlowFrame, createFlowFeedResponder, emptyFlowFeedState } from './static/ts/flow-feed/index.js'
import type { FlowFeedResponderOptions } from './static/ts/flow-feed/index.js'
import type { InteractionModel } from './static/ts/interaction-model.js'
import { applyRunListFrame, createRunListFeedResponder, emptyRunListFeedState } from './static/ts/run-list-feed/index.js'
import type { RunSummary } from './static/ts/run-list-feed/index.js'
import { createRequestHandler, type RequestHandler } from './request-handler.ts'
import type { RunDiagnostics } from './run-diagnostics.ts'
import { createServeStatic, createServeTypeScriptSource, resolveStaticAsset, resolveTypeScriptSourceAsset, type ServeAssetFile, type TypeScriptSourceFilesystem } from './server.ts'

function flowModelFromFrame(frame: unknown): InteractionModel {
	const result = applyFlowFrame(emptyFlowFeedState(), frame)
	if (result.model === null) throw new Error(`expected a flow frame with a model, received ${result.outcome}`)
	return result.model
}

function runSummariesFromFrame(frame: unknown): RunSummary[] {
	const result = applyRunListFrame(emptyRunListFeedState(), frame)
	if (result.summaries === null) throw new Error(`expected a run-list frame with summaries, received ${result.outcome}`)
	return result.summaries
}

function isQueueItemShape(value: unknown): value is QueueItemView {
	if (typeof value !== 'object' || value === null) return false
	if (!('id' in value) || typeof value.id !== 'string') return false
	if (!('task' in value) || typeof value.task !== 'string') return false
	if (!('status' in value) || typeof value.status !== 'string') return false
	if (!('queuedAt' in value) || typeof value.queuedAt !== 'string') return false
	return true
}

function parseQueueText(text: string | null): QueueView {
	if (text === null) return { items: [] }
	const parsed: unknown = JSON.parse(text)
	if (typeof parsed !== 'object' || parsed === null) throw new Error('the fake queue store holds a malformed queue')
	if (!('items' in parsed) || !Array.isArray(parsed.items) || !parsed.items.every(isQueueItemShape)) throw new Error('the fake queue store holds a malformed queue')
	return { items: parsed.items }
}

// A text-only queue store standing in for the filesystem leaves, so the /api/queue route tests and the POST /api/runs enqueue path observe the queue's exact state and write/submit ordering.
interface QueueSeedItem extends QueueItemView {
	resumeRunId?: string
	resumeToolCallId?: string
}

function createInMemoryQueueStore(initial: QueueSeedItem[] = []): { store: { read: () => string | null; write: (contents: string) => void }; snapshot: () => QueueView; writes: string[]; events: string[] } {
	let current: string | null = initial.length === 0 ? null : JSON.stringify({ version: 1, items: initial })
	const writes: string[] = []
	const events: string[] = []
	return {
		store: {
			read: () => current,
			write: (contents) => {
				current = contents
				writes.push(contents)
				events.push('queue.write')
			},
		},
		snapshot: () => parseQueueText(current),
		writes,
		events,
	}
}

function queueItem(id: string, task = 'fix the parser bug', overrides: Partial<QueueItemView> = {}): QueueItemView {
	return {
		id,
		task,
		status: 'waiting',
		queuedAt: '2026-01-01T00:00:00.000Z',
		...overrides,
	}
}

function snapshotFor(runId: string, status: RunMeta['status'] = 'success', overrides: Partial<RunMeta> = {}): RunSnapshotRaw {
	return {
		metaText: JSON.stringify({
			runId,
			guildPath: 'guild',
			benchmarkPath: 'bench',
			task: `task for ${runId}`,
			status,
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			...overrides,
		}),
		logText: [
			JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'llm_call', payload: { role: 'planner', roleId: 'planner:1', usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } } }),
			JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'role_finished', payload: { role: 'planner', callId: 'role:planner:1', status: 'success' } }),
		].join('\n'),
	}
}

const snapshots = new Map<string, RunSnapshotRaw>([
	['run-1', snapshotFor('run-1')],
	['run-2', snapshotFor('run-2', 'error', {
		result: { status: 'error', summary: 'failed', artifacts: ['output.txt', 'logs/run.txt'] },
		error: { kind: 'llm_unavailable', message: 'connection refused' },
	})],
	['run-3', {
		metaText: JSON.stringify({
			runId: 'run-3',
			guildPath: 'guild',
			benchmarkPath: 'bench',
			task: 'task for run-3',
			status: 'needs_clarification',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
		}),
		logText: [
			JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'llm_call', payload: { role: 'planner', roleId: 'planner:1' } }),
			JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'ask_human', payload: { id: 'q1', question: 'Which framework?', context: 'src/index.ts', callId: 'tool:q1', parentCallId: 'role:planner:1' } }),
			JSON.stringify({ timestamp: '2026-01-01T00:00:30.000Z', type: 'human_answer', payload: { id: 'q1', answer: 'react', callId: 'tool:q1' } }),
			JSON.stringify({ timestamp: '2026-01-01T00:00:31.000Z', type: 'ask_human', payload: { id: 'q2', question: 'Still unsure?', callId: 'tool:q2', parentCallId: 'role:planner:1' } }),
		].join('\n'),
	}],
	// A run startup reconciliation could not resume: terminal 'interrupted' meta with the reconciliation's error record.
	['run-interrupted', {
		metaText: JSON.stringify({
			runId: 'run-interrupted',
			guildPath: 'guild',
			benchmarkPath: 'bench',
			task: 'task for run-interrupted',
			status: 'interrupted',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:02:00.000Z',
			error: { kind: 'interrupted', message: 'The service stopped while this run was in progress and it could not be resumed (no valid checkpoint).' },
		}),
		logText: [
			JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_start', payload: { role: 'planner', roleId: 'planner-0-1', callId: 'role:planner-0-1', depth: 0, task: 'task for run-interrupted' } }),
			JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'llm_call', payload: { role: 'planner', roleId: 'planner-0-1', usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 } } }),
		].join('\n'),
	}],
	// A run still marked running, so the continuation API can exercise the "prior run must be terminal" rejection.
	['run-active', snapshotFor('run-active', 'running')],
])

// A terminal prior run with a shape-valid run id and a result summary, so the continuation API's happy path can resolve a real briefing from its meta.
snapshots.set('run-20260101-000000', {
	metaText: JSON.stringify({
		runId: 'run-20260101-000000',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'prior run task',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
		result: { status: 'success', summary: 'prior run finished cleanly', artifacts: ['output/report.md', 'dist/app.js'] },
	}),
	logText: '',
})

// An error-ended run with a shape-valid run id, so the resume endpoint's happy path has a resumable target: the terminal error meta is what the endpoint validates against, and the harness's checkpoint store (not this map) decides whether the run has a checkpoint.
snapshots.set('run-20260101-000100', {
	metaText: JSON.stringify({
		runId: 'run-20260101-000100',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-20260101-000100',
		status: 'error',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
		result: { status: 'error', summary: 'LLM unavailable: connection refused' },
		error: { kind: 'llm_unavailable', message: 'connection refused' },
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'llm_call', payload: { role: 'orchestrator', usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'llm_unavailable', payload: { role: 'orchestrator', message: 'connection refused' } }),
	].join('\n'),
})

// An interrupted run with a shape-valid run id, so the resume endpoint can prove a terminal-but-not-error run is refused (409), not unknown (404).
snapshots.set('run-20260101-000300', {
	metaText: JSON.stringify({
		runId: 'run-20260101-000300',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-20260101-000300',
		status: 'interrupted',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:02:00.000Z',
		error: { kind: 'interrupted', message: 'The service stopped while this run was in progress and it could not be resumed (no valid checkpoint).' },
	}),
	logText: '',
})

// 'run-19990101-000000' is run-id shaped but has no run directory, so the continuation validation's known-run check is exercisable (the default fabrication would otherwise invent a meta for any id).
const unknownRunIds = new Set(['never-started', 'run-19990101-000000'])

const sampleGuildConfig: GuildConfig = {
	entryRole: 'orchestrator',
	roles: {
		orchestrator: { systemPrompt: 'prompts/orchestrator.md', tools: ['agent', 'ask_human', 'finish'] },
		coder: { systemPrompt: 'prompts/coder.md', tools: ['read_file', 'write_file', 'finish'] },
	},
	tools: ['tools/agent.json', 'tools/finish.json'],
}

const sampleDeployment: DeploymentConfig = {
	model: {
		name: 'qwen3.6:35b',
		apiBase: 'http://llama-server:8080/v1',
		contextWindow: 262144,
		supportsImageInput: false,
		generation: { temperature: 0.2, maxTokens: 32768 },
	},
	executor: {
		maxAgentDepth: 8,
		defaultToolTimeoutSeconds: 30,
		maxCompactionAttempts: 5,
	},
	contextPolicy: { maxToolOutputChars: 8000 },
}

function rawSnapshotById(runId: string): RunSnapshotRaw {
	if (unknownRunIds.has(runId)) return { metaText: null, logText: '' }
	return snapshots.get(runId) ?? snapshotFor(runId)
}

function readRunMetaById(runId: string): string | null {
	return rawSnapshotById(runId).metaText
}

// No fixture run carries a generated summary; a real read would miss the file and return null, so the harness reads null for every run.
function readRunSummaryById(_runId: string): string | null {
	return null
}

// In-memory plan documents keyed by run id: run-1 carries a plan so the run view's plan surfacing is exercised end to end, and every other run reads null (no plan document written).
const plans = new Map<string, string>([
	['run-1', '# Plan\n\n1. read the code\n2. fix the bug'],
])

function readRunPlanById(runId: string): string | null {
	return plans.get(runId) ?? null
}

// No fixture run carries a generated summary; the run-list cache's freshness key sees a permanently absent summary.txt, which the summary reader below mirrors.
function readRunSummaryStats(runId: string): RunSummaryStats {
	const raw = rawSnapshotById(runId)
	return {
		meta: raw.metaText === null ? null : { size: raw.metaText.length, mtimeMs: 1 },
		summary: null,
	}
}

// Composed over the fixture readers the same way serve.ts composes it over the real ones.
const readRunListSummary = createRunListCache({ readRunSummaryStats, readRunMetaById, readRunSummaryById }, 64)

function listRunIds(): string[] {
	return Array.from(snapshots.keys())
}

interface InMemorySettings {
	read: ReadProjectSettings
	write: WriteProjectSettings
	snapshot: () => ProjectSettings
}

function createInMemorySettings(initial: ProjectSettings = {}): InMemorySettings {
	let current: ProjectSettings = initial
	return {
		read: () => current,
		write: (settings) => {
			current = settings
		},
		snapshot: () => current,
	}
}

// A run with more than MAX_LOG_LINES (200) events so pagination is exercisable end to end.
function longLogRun(id: string): RunSnapshotRaw {
	const lines: string[] = []
	for (let i = 0; i < 250; i++) {
		lines.push(JSON.stringify({ timestamp: `t${String(i).padStart(3, '0')}`, type: 'llm_call', payload: { role: 'planner' } }))
	}
	return {
		metaText: JSON.stringify({
			runId: id,
			guildPath: 'guild',
			benchmarkPath: 'bench',
			task: `task for ${id}`,
			status: 'success',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
		}),
		logText: lines.join('\n'),
	}
}

snapshots.set('run-long', longLogRun('run-long'))

// A run whose llm_call events carry cached prompt tokens, so the budgets token breakdown exercises the cached-vs-uncached prompt split end to end.
snapshots.set('run-cached', {
	metaText: JSON.stringify({
		runId: 'run-cached',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-cached',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'llm_call', payload: { role: 'planner', usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120, cachedPromptTokens: 60 } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'tool_call', payload: { role: 'planner', tool: 'read_file' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:03.000Z', type: 'llm_call', payload: { role: 'coder', usage: { promptTokens: 200, completionTokens: 50, totalTokens: 250 } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:04.000Z', type: 'role_finished', payload: { role: 'coder', status: 'success' } }),
	].join('\n'),
})

// A run whose log carries the role-tree events and the rich llm_call/tool_call/tool_result payloads, so the /api/runs/:id view exercises the tree shape and the paired raw-payload detail end to end.
snapshots.set('run-tree', {
	metaText: JSON.stringify({
		runId: 'run-tree',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-tree',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_start', payload: { role: 'orchestrator', roleId: 'orchestrator:1', callId: 'role:orchestrator:1', depth: 0, task: 'task for run-tree' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'llm_call', payload: { role: 'orchestrator', roleId: 'orchestrator:1', messageCount: 2, sent: [{ role: 'system', content: 'p' }, { role: 'user', content: 'task for run-tree' }], received: { content: 'delegating', toolCalls: [{ id: 'c1', function: { name: 'agent', arguments: '{"role":"coder","task":"code"}' } }] }, finishReason: 'tool_calls', usage: { promptTokens: 50, completionTokens: 10, totalTokens: 60 } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:03.000Z', type: 'tool_call', payload: { role: 'orchestrator', tool: 'agent', arguments: '{"role":"coder","task":"code"}' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:04.000Z', type: 'agent_call', payload: { parent: 'orchestrator', child: 'coder', depth: 1 } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:05.000Z', type: 'role_start', payload: { role: 'coder', roleId: 'coder:1', callId: 'role:coder:1', parentCallId: 'role:orchestrator:1', depth: 1, parent: 'orchestrator', task: 'code' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:06.000Z', type: 'tool_result', payload: { role: 'orchestrator', tool: 'agent', kind: 'success', result: { kind: 'success', data: { status: 'success', summary: 'coded' } } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:07.000Z', type: 'role_finished', payload: { role: 'coder', callId: 'role:coder:1', depth: 1, status: 'success', parent: 'orchestrator' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:08.000Z', type: 'role_finished', payload: { role: 'orchestrator', callId: 'role:orchestrator:1', depth: 0, status: 'success' } }),
	].join('\n'),
})

// A run whose llm_call events carry the delta protocol (docs/reference.md "Log events"): turn 1 is a full snapshot, turn 2 a delta slice, and a third event is the same conversation logged as a full snapshot — so the detail endpoint's server-side fold can be compared against it byte for byte.
snapshots.set('run-delta', {
	metaText: JSON.stringify({
		runId: 'run-delta',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-delta',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_start', payload: { role: 'coder', roleId: 'coder:1', callId: 'role:coder:1', depth: 0, task: 'task for run-delta' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'llm_call', payload: { role: 'coder', roleId: 'coder:1', messageCount: 2, sentFrom: 0, sent: [{ role: 'system', content: 'p' }, { role: 'user', content: 'task for run-delta' }], received: { content: 'working', toolCalls: [] }, usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:03.000Z', type: 'llm_call', payload: { role: 'coder', roleId: 'coder:1', messageCount: 4, sentFrom: 2, sent: [{ role: 'assistant', content: 'working', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"x"}' } }] }, { role: 'tool', content: 'ok' }], received: { content: 'done', toolCalls: [] }, finishReason: 'stop', usage: { promptTokens: 30, completionTokens: 5, totalTokens: 35 } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:04.000Z', type: 'llm_call', payload: { role: 'coder', roleId: 'coder:1', messageCount: 4, sentFrom: 0, sent: [{ role: 'system', content: 'p' }, { role: 'user', content: 'task for run-delta' }, { role: 'assistant', content: 'working', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"x"}' } }] }, { role: 'tool', content: 'ok' }], received: { content: 'done', toolCalls: [] }, finishReason: 'stop', usage: { promptTokens: 30, completionTokens: 5, totalTokens: 35 } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:05.000Z', type: 'role_finished', payload: { role: 'coder', callId: 'role:coder:1', depth: 0, status: 'success' } }),
	].join('\n'),
})

// A run with a real (non-control) tool call and result carrying raw arguments and a full result, plus role task and summary text — the detail material the flow endpoint's ?operation= variant resolves on demand.
snapshots.set('run-flow-details', {
	metaText: JSON.stringify({
		runId: 'run-flow-details',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-flow-details',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_start', payload: { role: 'coder', roleId: 'coder:1', callId: 'role:coder:1', depth: 0, task: 'do the work' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'tool_call', payload: { role: 'coder', tool: 'read_file', callId: 'tool:read_file:1', parentCallId: 'role:coder:1', arguments: '{"path":"README.md"}' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:03.000Z', type: 'tool_result', payload: { role: 'coder', tool: 'read_file', callId: 'tool:read_file:1', kind: 'success', result: { kind: 'success', data: { content: '# Project' } } } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:04.000Z', type: 'role_finished', payload: { role: 'coder', callId: 'role:coder:1', depth: 0, status: 'success', summary: 'done' } }),
	].join('\n'),
})

// A run whose orchestrator delegates to coder twice (first errors, second succeeds) — mirrors a retry — so the per-invocation tree, the per-invocation status, and the inline error surfacing are all exercised end to end.
snapshots.set('run-retry', {
	metaText: JSON.stringify({
		runId: 'run-retry',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-retry',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:02:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_start', payload: { role: 'orchestrator', roleId: 'orchestrator:1', callId: 'role:orchestrator:1', depth: 0, task: 'task for run-retry' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'role_start', payload: { role: 'coder', roleId: 'coder:1', callId: 'role:coder:1', parentCallId: 'role:orchestrator:1', depth: 1, parent: 'orchestrator', task: 'first attempt' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:03.000Z', type: 'role_finished', payload: { role: 'coder', callId: 'role:coder:1', depth: 1, status: 'error', summary: 'file not found', error: { kind: 'invalid_arguments', message: 'no such file' }, parent: 'orchestrator' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:04.000Z', type: 'role_start', payload: { role: 'coder', roleId: 'coder:2', callId: 'role:coder:2', parentCallId: 'role:orchestrator:1', depth: 1, parent: 'orchestrator', task: 'second attempt' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:05.000Z', type: 'role_finished', payload: { role: 'coder', callId: 'role:coder:2', depth: 1, status: 'success', summary: 'wrote the file', parent: 'orchestrator' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:06.000Z', type: 'role_finished', payload: { role: 'orchestrator', callId: 'role:orchestrator:1', depth: 0, status: 'success', summary: 'done after retry' } }),
	].join('\n'),
})

// A run whose meta carries an effort level and a human-involvement level, so the /api/runs/:id surfacing and the list summary are exercised end to end for both channels.
snapshots.set('run-effort', {
	metaText: JSON.stringify({
		runId: 'run-effort',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-effort',
		effort: 'thorough',
		involvement: 'collaborative',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
		continuesFrom: 'run-20260101-000000',
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', type: 'effort_set', payload: { effort: 'thorough' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:00.500Z', type: 'involvement_set', payload: { involvement: 'collaborative' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_finished', payload: { role: 'planner', status: 'success' } }),
	].join('\n'),
})

// A run with a three-deep delegation chain (orchestrator-0 → coder-1 → coder-1-2), a sibling instance (coder-2), and unrelated event types between them, so the log endpoint's ?instance= filter is exercisable end to end: the scoped instance's turns and lifecycle plus its full ancestor chain come back, everything else stays out.
snapshots.set('run-chain', {
	metaText: JSON.stringify({
		runId: 'run-chain',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-chain',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: 't000', type: 'role_start', payload: { role: 'orchestrator', roleId: 'orchestrator-0', depth: 0 } }),
		JSON.stringify({ timestamp: 't001', type: 'llm_call_start', payload: { role: 'orchestrator', roleId: 'orchestrator-0' } }),
		JSON.stringify({ timestamp: 't002', type: 'llm_call', payload: { role: 'orchestrator', roleId: 'orchestrator-0' } }),
		JSON.stringify({ timestamp: 't003', type: 'role_start', payload: { role: 'coder', roleId: 'coder-1', depth: 1, parent: 'orchestrator', parentRoleId: 'orchestrator-0' } }),
		JSON.stringify({ timestamp: 't004', type: 'llm_call_start', payload: { role: 'coder', roleId: 'coder-1' } }),
		JSON.stringify({ timestamp: 't005', type: 'llm_call', payload: { role: 'coder', roleId: 'coder-1' } }),
		JSON.stringify({ timestamp: 't006', type: 'role_start', payload: { role: 'coder', roleId: 'coder-1-2', depth: 2, parent: 'coder', parentRoleId: 'coder-1' } }),
		JSON.stringify({ timestamp: 't007', type: 'llm_call_start', payload: { role: 'coder', roleId: 'coder-1-2' } }),
		JSON.stringify({ timestamp: 't008', type: 'llm_call', payload: { role: 'coder', roleId: 'coder-1-2' } }),
		JSON.stringify({ timestamp: 't009', type: 'role_finished', payload: { role: 'coder', roleId: 'coder-1-2', depth: 2, status: 'success' } }),
		JSON.stringify({ timestamp: 't010', type: 'tool_call', payload: { role: 'coder', roleId: 'coder-1-2', tool: 'write_file' } }),
		JSON.stringify({ timestamp: 't011', type: 'role_finished', payload: { role: 'coder', roleId: 'coder-1', depth: 1, status: 'success' } }),
		JSON.stringify({ timestamp: 't012', type: 'role_start', payload: { role: 'coder', roleId: 'coder-2', depth: 1, parent: 'orchestrator', parentRoleId: 'orchestrator-0' } }),
		JSON.stringify({ timestamp: 't013', type: 'llm_call', payload: { role: 'coder', roleId: 'coder-2' } }),
		JSON.stringify({ timestamp: 't014', type: 'role_finished', payload: { role: 'coder', roleId: 'coder-2', depth: 1, status: 'success' } }),
		JSON.stringify({ timestamp: 't015', type: 'llm_unavailable', payload: { role: 'orchestrator', message: 'endpoint down' } }),
		JSON.stringify({ timestamp: 't016', type: 'role_finished', payload: { role: 'orchestrator', roleId: 'orchestrator-0', depth: 0, status: 'success' } }),
	].join('\n'),
})

// A log whose child names its parent instance by id but the named start is genuinely absent (a torn or foreign log): the ancestry walk must stop rather than invent or crash.
snapshots.set('run-chain-orphan', {
	metaText: JSON.stringify({
		runId: 'run-chain-orphan',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-chain-orphan',
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: 't000', type: 'role_start', payload: { role: 'orchestrator', roleId: 'orchestrator-0', depth: 0 } }),
		JSON.stringify({ timestamp: 't001', type: 'role_start', payload: { role: 'coder', roleId: 'coder-1', depth: 1, parent: 'orchestrator', parentRoleId: 'orchestrator-9' } }),
		JSON.stringify({ timestamp: 't002', type: 'llm_call', payload: { role: 'coder', roleId: 'coder-1' } }),
		JSON.stringify({ timestamp: 't003', type: 'role_finished', payload: { role: 'coder', roleId: 'coder-1', depth: 1, status: 'success' } }),
		JSON.stringify({ timestamp: 't004', type: 'role_finished', payload: { role: 'orchestrator', roleId: 'orchestrator-0', depth: 0, status: 'success' } }),
	].join('\n'),
})

// A log whose scoped instance's turn failed (the failure paths emit no llm_call): the role-named failure event must ride the filtered set, so the client's turn pairing closes the failed turn's bracket instead of rendering it eternally in flight.
snapshots.set('run-chain-failure', {
	metaText: JSON.stringify({
		runId: 'run-chain-failure',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-chain-failure',
		status: 'error',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}),
	logText: [
		JSON.stringify({ timestamp: 't000', type: 'role_start', payload: { role: 'orchestrator', roleId: 'orchestrator-0', depth: 0 } }),
		JSON.stringify({ timestamp: 't001', type: 'role_start', payload: { role: 'coder', roleId: 'coder-1', depth: 1, parent: 'orchestrator', parentRoleId: 'orchestrator-0' } }),
		JSON.stringify({ timestamp: 't002', type: 'llm_call_start', payload: { role: 'coder', roleId: 'coder-1' } }),
		JSON.stringify({ timestamp: 't003', type: 'llm_unavailable', payload: { role: 'coder', message: 'endpoint down' } }),
		JSON.stringify({ timestamp: 't004', type: 'role_finished', payload: { role: 'coder', roleId: 'coder-1', depth: 1, status: 'error' } }),
		JSON.stringify({ timestamp: 't005', type: 'role_finished', payload: { role: 'orchestrator', roleId: 'orchestrator-0', depth: 0, status: 'success' } }),
	].join('\n'),
})

snapshots.set('run-20260101-000700', {
	metaText: JSON.stringify({
		runId: 'run-20260101-000700',
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task: 'task for run-20260101-000700',
		status: 'suspended',
		startTime: '2026-01-01T00:00:00.000Z',
		suspension: { category: 'transient', disposition: 'recoverable', resumePolicy: 'auto', message: 'Provider temporarily unavailable; retrying automatically.', suspendedAt: '2026-01-01T00:02:00.000Z', resumeAttempts: 1 },
	}),
	logText: [
		JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_start', payload: { role: 'orchestrator', roleId: 'orchestrator-0-1', depth: 0, task: 'task for run-20260101-000700' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'llm_call_start', payload: { role: 'orchestrator', roleId: 'orchestrator-0-1' } }),
		JSON.stringify({ timestamp: '2026-01-01T00:02:00.000Z', type: 'provider_failure', payload: { role: 'orchestrator', roleId: 'orchestrator-0-1', category: 'transient', httpStatus: 503, attempts: 3, partialOutput: false, detail: 'SECRET PROVIDER BODY', message: 'The model provider is temporarily unavailable' } }),
	].join('\n'),
})

interface HandlerHarness {
	handler: RequestHandler
	submission: RunSubmission
	taskQueue: ReturnType<typeof createTaskQueue>
	settings: InMemorySettings
	queue: { store: { read: () => string | null; write: (contents: string) => void }; snapshot: () => QueueView; writes: string[]; events: string[] }
	interruptChannel: InterruptChannel
	humanBackend: WebHumanBackend
	staticCalls: string[]
	lastEffort: () => EffortLevel | undefined
	lastInvolvement: () => InvolvementLevel | undefined
	lastLogLevel: () => LogLevel | undefined
	lastContinuation: () => RunContinuation | undefined
	lastQueueTracked: () => boolean | undefined
	resolveActive: () => (meta: RunMeta) => void
	resolveResumed: () => (meta: RunMeta) => void
	resumedCheckpoints: () => RunCheckpoint[]
	resumedNotes: () => Array<string | undefined>
	checkpoints: Map<string, string>
	runMeta: (runId: string) => string | null
	runLogs: Map<string, LogEvent[]>
}

// Builds a fresh handler whose startRun and resumeRun park on caller-controlled resolvers, so each test drives its own run lifecycle without touching shared state. The static leaf is a recording fake; every dependency is in-memory. runIdCollides makes runDirectoryExists report an existing directory for the generated id, exercising the submit-level run_id_collision refusal. build seeds the image build identifier GET /api/config surfaces (null, as from a source checkout, unless a test passes one). initialCheckpoints seeds the in-memory checkpoint store (raw state.json text by run id) the resume submission and the resumable flag read.
// The queue store and the scheduler are wired exactly as serve.ts wires them: the handler's mutations and the POST /api/runs enqueue go through the same in-memory leaves, the scheduler dispatches through the submission, and a settled run promise maps its item and ticks onward.
function createTestProviderSuspension(): { adoptSuspendedRun(runId: string): void, noticeSuspension(meta: RunMeta): void, releaseSuspension(runId: string): void } {
	let suspendedRunId: string | undefined
	return {
		adoptSuspendedRun: (runId) => {
			suspendedRunId = runId
		},
		noticeSuspension: (meta) => {
			if (meta.status === 'suspended') suspendedRunId = meta.runId
		},
		releaseSuspension: (runId) => {
			if (suspendedRunId === runId) suspendedRunId = undefined
		},
	}
}

function createHandlerHarness(options: { runIdCollides?: boolean, build?: BuildInfo | null, initialQueueItems?: QueueSeedItem[], initialCheckpoints?: Map<string, string>, initialMetas?: Map<string, string>, flowFeedOptions?: FlowFeedResponderOptions, listRunIds?: ListRunIds, readRunFormat?: ReadRunFormat, canDispatch?: () => boolean, health?: HealthView, readTaskThread?: (runId: string, request?: { limit?: number, before?: string }) => TaskThreadReaderResult, requestTaskThreadSummary?: (runId: string) => TaskThreadSummarySnapshot, deletePauseRequest?: () => boolean, readRunDiagnostics?: (runId: string) => RunDiagnostics | null, readRunLogAgentText?: (runId: string, roleId: string) => string | null, materializeRunLogEventForDisplay?: (runId: string, event: LogEvent) => LogEvent, snapshotOverrides?: Map<string, RunSnapshotRaw>, readAgentIndexEvents?: (runId: string) => LogEvent[] | null, createRunLogDisplayMaterializer?: (runId: string) => (event: LogEvent) => LogEvent } = {}): HandlerHarness {
	let resolveActive: (meta: RunMeta) => void = () => {}
	let resolveResumed: (meta: RunMeta) => void = () => {}
	let capturedEffort: EffortLevel | undefined
	let capturedInvolvement: InvolvementLevel | undefined
	let capturedLogLevel: LogLevel | undefined
	let capturedContinuation: RunContinuation | undefined
	let capturedQueueTracked: boolean | undefined
	const resumed: RunCheckpoint[] = []
	const resumedNotes: Array<string | undefined> = []
	const startRun: StartRun = (_runId, _task, effort, involvement, logLevel, continuation, queueTracked) => {
		capturedEffort = effort
		capturedInvolvement = involvement
		capturedLogLevel = logLevel
		capturedContinuation = continuation
		capturedQueueTracked = queueTracked
		return new Promise<RunMeta>((resolve) => {
			resolveActive = resolve
		})
	}
	// Metas a fake run start/resume has written, layered over the fixture snapshots: the real executor writes a running meta as its first act (and the resumed meta flip is what the UI reads), so the fake mirrors that write synchronously at call time — the same point the real writeMeta lands inside submission.resume.
	const metaOverrides = new Map<string, string>(options.initialMetas ?? [])
	const harnessRawSnapshot = (runId: string): RunSnapshotRaw => {
		const base = options.snapshotOverrides?.get(runId) ?? rawSnapshotById(runId)
		return { metaText: metaOverrides.get(runId) ?? base.metaText, logText: base.logText }
	}
	const harnessReadRunMetaById = (runId: string): string | null => harnessRawSnapshot(runId).metaText
	const harnessReadRunSnapshot = (runId: string): RunSnapshot => {
		const raw = harnessRawSnapshot(runId)
		return { meta: parseRunMeta(raw.metaText), logEvents: parseLogEvents(raw.logText) }
	}
	const harnessReadRunSnapshotStats = (runId: string): RunSnapshotStats => {
		const raw = harnessRawSnapshot(runId)
		return {
			meta: raw.metaText === null ? null : { size: raw.metaText.length, mtimeMs: 1 },
			log: raw.logText === '' ? null : { size: raw.logText.length, mtimeMs: 1 },
		}
	}
	const checkpoints = new Map<string, string>(options.initialCheckpoints ?? [])
	const runLogs = new Map<string, LogEvent[]>()
	const resumeRun: ResumeRun = (checkpoint, options) => {
		resumed.push(checkpoint)
		resumedNotes.push(options?.resumeNote)
		metaOverrides.set(checkpoint.runId, JSON.stringify({ runId: checkpoint.runId, guildPath: 'guild', task: `task for ${checkpoint.runId}`, status: 'running', startTime: checkpoint.startTime }))
		const runPromise = new Promise<RunMeta>((resolve) => {
			resolveResumed = resolve
		})
		// The settled meta is the resume path's second write (the terminal meta over the running one), so the fake mirrors it on resolution — a twice-errored resume must find the re-written error meta on the next request.
		void runPromise.then((meta) => {
			metaOverrides.set(checkpoint.runId, JSON.stringify(meta))
		})
		return runPromise
	}
	let nextId = 0
	const settings = createInMemorySettings()
	const queue = createInMemoryQueueStore(options.initialQueueItems ?? [])
	const providerSuspension = createTestProviderSuspension()
	const submission = createRunSubmission({ providerSuspension, onRunSettled: (meta) => taskQueue.onRunSettled(meta), startRun, resumeRun, generateRunId: () => `run-20260101-09${String(nextId++).padStart(4, '0')}`, runDirectoryExists: () => options.runIdCollides ?? false, readProjectSettings: settings.read, notifyStateChanged: () => {} })
	// The queue module references the submission and the submission's settlement hook references the queue; each closure captures the other's binding lazily, exactly as serve.ts composes them.
	const readCheckpointById = (runId: string): string | null => checkpoints.get(runId) ?? null
	const readPauseStateById = createReadPauseStateById(readCheckpointById)
	const readWriteCapableStartedById = createReadWriteCapableStartedById(readCheckpointById)
	const resumeParkedRun = createResumeParkedRun({ runSubmission: submission, readRunMetaById: harnessReadRunMetaById, readCheckpointById, deletePauseRequest: () => true })
	const resumeClarificationRun = createResumeClarificationRun({ runSubmission: submission, readRunMetaById: harnessReadRunMetaById, readCheckpointById, deletePauseRequest: () => true })
	const resumeYieldedRun = createResumeYieldedRun({ runSubmission: submission, readRunMetaById: harnessReadRunMetaById, readCheckpointById, deletePauseRequest: () => true })
	const terminatePausedRun = createTerminatePausedRun({
		readRunMetaById: harnessReadRunMetaById,
		readRunLogEvents: (runId) => runLogs.get(runId) ?? [],
		writeMetaFor: (runId) => (meta) => {
			metaOverrides.set(runId, JSON.stringify(meta))
		},
		deleteCheckpointFor: (runId) => () => {
			checkpoints.delete(runId)
		},
		appendLogFor: (runId) => (event) => {
			const events = runLogs.get(runId) ?? []
			events.push(event)
			runLogs.set(runId, events)
		},
		clearPausedRun: (runId) => submission.clearPausedRun(runId),
		notifyStateChanged: () => {},
	})
	const rawListRunIds = options.listRunIds ?? listRunIds
	const readRunFormat = options.readRunFormat ?? (() => 'current')
	const visibleListRunIds = createListCurrentRunIds(rawListRunIds, readRunFormat)
	const taskQueue = createTaskQueue({
		queueStore: queue.store,
		notifyStateChanged: () => {},
		readRunMetaById: harnessReadRunMetaById,
		listRunIds: rawListRunIds,
		readRunListSummary,
		readPauseStateById,
		resumeParkedRun,
		readWriteCapableStartedById,
		resumeYieldedRun,
		resumeClarificationRun,
		terminatePausedRun,
		submitRun: (queued) => {
			queue.events.push('submitRun')
			return submission.submit(queued.task, queued.effort, queued.involvement, queued.logLevel, queued.continuation)
		},
		hasActiveRun: () => submission.activeRunId() !== undefined,
		hasSuspendedRun: () => submission.pausedRunId() !== undefined,
		pausedRunKind: () => submission.pausedRunKind(),
		canDispatch: options.canDispatch ?? (() => true),
		ensureProviderProbe: () => {},
		sleep: async () => {},
		now: () => new Date().toISOString(),
		generateAnswerId: () => 'answer-1',
	})
	const interruptChannel = createInterruptChannel()
	const operatorPauseChannel = createOperatorPauseChannel()
	const humanBackend = createWebHumanBackend({ notifyStateChanged: () => {} })
	const staticCalls: string[] = []
	// The explicit error-resume submission, composed over the fakes exactly as serve.ts composes it over the real leaves.
	const resumeErroredOrSuspendedRun = createResumeErroredOrSuspendedRun({
		runSubmission: submission,
		readRunMetaById: harnessReadRunMetaById,
		readCheckpointById: (runId) => checkpoints.get(runId) ?? null,
		deletePauseRequest: options.deletePauseRequest ?? (() => true),
		taskQueue,
	})
	const flowFeedResponder = createFlowFeedResponder(options.flowFeedOptions ?? { epoch: 'test-epoch', historyLimit: 64, maxRuns: 8 })
	const runListFeedResponder = createRunListFeedResponder({ epoch: 'test-epoch', historyLimit: 64 })
	const handler = createRequestHandler(
		{
			guildConfig: sampleGuildConfig,
			deployment: sampleDeployment,
			tools: {},
			runState: createRunState({ humanBackend, interruptChannel }),
			runSubmission: submission,
			readRunSnapshot: harnessReadRunSnapshot,
			readRunLogAgentText: options.readRunLogAgentText ?? (() => null),
			readAgentIndexEvents: options.readAgentIndexEvents ?? (() => null),
			createRunLogDisplayMaterializer: options.createRunLogDisplayMaterializer ?? ((runId) => {
				const injected = options.materializeRunLogEventForDisplay
				return injected === undefined ? (event) => event : (event) => injected(runId, event)
			}),
			readRunMetaById: harnessReadRunMetaById,
			readRunListSummary,
			readRunPlanById,
			readRunSnapshotStats: harnessReadRunSnapshotStats,
			readTaskThread: options.readTaskThread ?? (() => null),
			requestTaskThreadSummary: options.requestTaskThreadSummary ?? (() => ({ state: 'none', summary: null })),
			readProjectSettings: settings.read,
			writeProjectSettings: settings.write,
			taskQueue,
			resumeErroredOrSuspendedRun,
			listRunIds: visibleListRunIds,
			runCheckpointExists: (runId) => checkpoints.has(runId),
			writePauseRequest: () => ({ ok: true, requestedAt: '2026-01-01T00:00:00.000Z' }),
			deletePauseRequest: options.deletePauseRequest ?? (() => true),
			operatorPauseChannel,
			build: options.build ?? null,
			flowFeedResponder,
			runListFeedResponder,
			readHealth: () => options.health ?? { provider: { state: 'unknown', category: 'unknown', since: '2026-01-01T00:00:00.000Z', lastCheckedAt: '2026-01-01T00:00:00.000Z', consecutiveFailures: 0 }, suspendedRunId: null, resumePolicy: null, disposition: null, escalateAfter: null, escalated: false },
			readRunDiagnostics: options.readRunDiagnostics ?? (() => null),
			readWriteCapableStartedById,
		},
		async (requestPath) => {
			staticCalls.push(requestPath)
			return new Response('static body', { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
		},
	)
	return {
		handler,
		submission,
		taskQueue,
		settings,
		queue,
		interruptChannel,
		humanBackend,
		staticCalls,
		lastEffort: () => capturedEffort,
		lastInvolvement: () => capturedInvolvement,
		lastLogLevel: () => capturedLogLevel,
		lastContinuation: () => capturedContinuation,
		lastQueueTracked: () => capturedQueueTracked,
		resolveActive: () => resolveActive,
		resolveResumed: () => resolveResumed,
		resumedCheckpoints: () => resumed,
		resumedNotes: () => resumedNotes,
		checkpoints,
		runMeta: harnessReadRunMetaById,
		runLogs,
	}
}

function terminalMeta(runId: string, task: string): RunMeta {
	return {
		runId,
		guildPath: 'guild',
		benchmarkPath: 'bench',
		task,
		status: 'success',
		startTime: '2026-01-01T00:00:00.000Z',
		endTime: '2026-01-01T00:01:00.000Z',
	}
}

// A minimal valid checkpoint for the resume tests: a single depth-0 frame (an active entry role).
function resumeCheckpoint(runId: string): RunCheckpoint {
	return {
		version: 3,
		runId,
		startTime: '2026-01-01T00:00:00.000Z',
		registryCounter: 1,
		frames: [
			{
				roleId: 'orchestrator-0-1',
				roleName: 'orchestrator',
				depth: 0,
				task: `task for ${runId}`,
				roleState: {
					history: [
						{ role: 'system', content: 'prompt' },
						{ role: 'user', content: 'task' },
					],
					protectedPrefixLength: 2,
					lastPromptTokens: 10,
					recentCompactionPromptTokens: [],
					recentToolCalls: [],
					toolCallCount: 1,
					generatedTokens: 5,
					contextExceededAttempts: 0,
					loopCheckToolCallWatermark: 0,
					loopCheckTokenWatermark: 0,
				},
			},
		],
	}
}

function parkedCheckpoint(runId: string): RunCheckpoint {
	const checkpoint = resumeCheckpoint(runId)
	const entry = checkpoint.frames[0]
	if (entry === undefined) throw new Error('checkpoint has no entry frame')
	return {
		...checkpoint,
		parkedAsk: { roleId: 'orchestrator-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'which database?' },
		frames: [
			{
				...entry,
				roleState: {
					...entry.roleState,
					history: [
						{ role: 'system', content: 'prompt' },
						{ role: 'user', content: 'task' },
						{ role: 'assistant', content: '', tool_calls: [{ id: 'ask_1', type: 'function', function: { name: 'ask_human', arguments: '{"question":"which database?"}' } }] },
						{ role: 'tool', content: '{"question":"which database?","parked":true}', tool_call_id: 'ask_1' },
					],
				},
			},
		],
	}
}

function get(path: string): Request {
	return new Request(`http://handler.test${path}`)
}

// body is optional because POST /api/queue/:id/requeue carries no body.
function post(path: string, body?: string): Request {
	return new Request(`http://handler.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, ...(body !== undefined ? { body } : {}) })
}

function taskThreadResponse(runId: string): TaskThreadResponse {
	return {
		formatVersion: 1,
		runId,
		identity: {
			runId,
			status: 'success',
			title: 'Fix the parser',
			description: 'Fix the parser.',
			currentTask: null,
			originalTask: null,
			lineage: {
				rootRunId: runId,
				parentRunId: null,
				continuationCount: 0,
				resumeCount: 0,
				resumeCountComplete: true,
				depth: 0,
				complete: true,
				missingParentRunId: null,
				truncatedReason: null,
			},
			latestHumanEvent: null,
		},
		entries: [],
		pagination: { hasMoreOlder: false, nextCursor: null },
		threadFingerprint: 'fingerprint',
		runs: [{ runId, effort: 'thorough', involvement: 'collaborative' }],
		summary: null,
		summaryState: 'none',
		truncated: { entries: false, text: false, lineage: false },
	}
}

function put(path: string, body: string): Request {
	return new Request(`http://handler.test${path}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body })
}

function patch(path: string, body: string): Request {
	return new Request(`http://handler.test${path}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body })
}

function del(path: string): Request {
	return new Request(`http://handler.test${path}`, { method: 'DELETE' })
}

describe('static asset resolution', () => {
	test('maps / to index.html', () => {
		expect(resolveStaticAsset('/static', '/')).toEqual({ resolvedPath: '/static/index.html', contentType: 'text/html; charset=utf-8' })
	})

	test('resolves a nested asset with its content type', () => {
		expect(resolveStaticAsset('/static', '/vendor/hyperapp.js')).toEqual({ resolvedPath: '/static/vendor/hyperapp.js', contentType: 'text/javascript; charset=utf-8' })
	})

	test('rejects a path that escapes the static directory via ..', () => {
		expect(resolveStaticAsset('/static', '/../source/web/server.ts')).toBeNull()
	})

	test('falls back to a binary content type for unknown extensions', () => {
		expect(resolveStaticAsset('/static', '/data.bin')).toEqual({ resolvedPath: '/static/data.bin', contentType: 'application/octet-stream' })
	})

	test('refuses to resolve a raw .ts source', () => {
		expect(resolveStaticAsset('/static', '/ts/app.ts')).toBeNull()
	})

	test('maps a module URL to its TypeScript source with the js content type', () => {
		expect(resolveTypeScriptSourceAsset('/static', '/x.js')).toEqual({ resolvedPath: '/static/ts/x.ts', contentType: 'text/javascript; charset=utf-8' })
	})

	test('maps a nested module URL beneath the ts directory', () => {
		expect(resolveTypeScriptSourceAsset('/static', '/views/panel.js')).toEqual({ resolvedPath: '/static/ts/views/panel.ts', contentType: 'text/javascript; charset=utf-8' })
	})

	test('does not map vendor assets, non-module paths, or escapes', () => {
		expect(resolveTypeScriptSourceAsset('/static', '/vendor/hyperapp.js')).toBeNull()
		expect(resolveTypeScriptSourceAsset('/static', '/page.html')).toBeNull()
		expect(resolveTypeScriptSourceAsset('/static', '/../../outside.js')).toBeNull()
	})
})

describe('serve-time TypeScript mapping', () => {
	// A fake asset-file leaf standing in for the real files on disk: a member of `files` serves fixed bytes, everything else is absent. The TypeScript sources live in an in-memory map, so no filesystem is touched; the transpiler itself is the real Bun.Transpiler.
	function createMappingHarness(typeScriptSources: Map<string, string>, files: Set<string>) {
		const filesystem: TypeScriptSourceFilesystem = { readSource: (sourcePath) => typeScriptSources.get(sourcePath) ?? null }
		const realFilesServed: string[] = []
		const serveAssetFile: ServeAssetFile = (asset) => {
			if (!files.has(asset.resolvedPath)) return null
			realFilesServed.push(asset.resolvedPath)
			return new Response('real file bytes', { headers: { 'content-type': asset.contentType, 'cache-control': 'no-store' } })
		}
		const serveStatic = createServeStatic({ staticDir: '/static', pageTitle: 'Mission Control', serveAssetFile, serveTypeScriptSource: createServeTypeScriptSource(filesystem) })
		return { serveStatic, realFilesServed: () => realFilesServed }
	}

	test('serves /x.js from the transpiled ts/x.ts source', async () => {
		const { serveStatic } = createMappingHarness(new Map([['/static/ts/x.ts', 'export const answer: number = 42\n']]), new Set())
		const response = await serveStatic('/x.js')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
		expect(response.headers.get('cache-control')).toBe('no-store')
		const body = await response.text()
		expect(body).toContain('42')
		expect(body).not.toContain(': number')
	})

	test('falls back to the real root file when no TS source exists', async () => {
		const { serveStatic, realFilesServed } = createMappingHarness(new Map(), new Set(['/static/x.js']))
		const response = await serveStatic('/x.js')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
		expect(await response.text()).toBe('real file bytes')
		expect(realFilesServed()).toEqual(['/static/x.js'])
	})

	test('the TS source wins over a real root file at the same module URL', async () => {
		const { serveStatic, realFilesServed } = createMappingHarness(new Map([['/static/ts/x.ts', 'export const answer: number = 42\n']]), new Set(['/static/x.js']))
		const response = await serveStatic('/x.js')
		expect(response.status).toBe(200)
		const body = await response.text()
		expect(body).toContain('42')
		expect(body).not.toContain(': number')
		expect(body).not.toBe('real file bytes')
		expect(realFilesServed()).toEqual([])
	})

	test('a .. that the ts/ prefix absorbs back inside the root maps there and still 404s for a missing target', async () => {
		expect(resolveTypeScriptSourceAsset('/static', '/../x.js')).toEqual({ resolvedPath: '/static/x.ts', contentType: 'text/javascript; charset=utf-8' })
		const { serveStatic } = createMappingHarness(new Map(), new Set())
		const response = await serveStatic('/../x.js')
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('a malformed TS source rejects the request instead of falling back to a 404', async () => {
		const { serveStatic } = createMappingHarness(new Map([['/static/ts/x.ts', 'export const answer: number = ;\n']]), new Set(['/static/x.js']))
		await expect(serveStatic('/x.js')).rejects.toThrow()
	})

	test('vendor assets are never remapped even when a same-named TS source exists', async () => {
		const { serveStatic, realFilesServed } = createMappingHarness(new Map([['/static/ts/vendor/hyperapp.ts', 'export const fake = true\n']]), new Set(['/static/vendor/hyperapp.js']))
		const response = await serveStatic('/vendor/hyperapp.js')
		expect(await response.text()).toBe('real file bytes')
		expect(realFilesServed()).toEqual(['/static/vendor/hyperapp.js'])
	})

	test('a raw .ts source request is a 404 even when the source exists on disk', async () => {
		const { serveStatic } = createMappingHarness(new Map([['/static/ts/x.ts', 'export const answer: number = 42\n']]), new Set(['/static/ts/x.ts']))
		const response = await serveStatic('/ts/x.ts')
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('a .. escape through the mapping is a 404', async () => {
		const { serveStatic } = createMappingHarness(new Map(), new Set())
		const response = await serveStatic('/../../outside.js')
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})
})

describe('static serving title substitution', () => {
	const INDEX_HTML = '<!DOCTYPE html><html><head><title>Adaptive Orchestrator</title></head><body><div id="app"></div></body></html>'

	// A fake asset reader standing in for the filesystem leaves: index.html serves the fixture document, missing.js is absent, everything else a JS body. The TypeScript leaf always reads null (no converted sources in this harness), so a mapped .js request falls through to the real-file leaf. The static dir is never touched.
	function createTitleHarness(pageTitle: string, indexHtml: string = INDEX_HTML) {
		const servedPaths: string[] = []
		const serveAssetFile: ServeAssetFile = (asset) => {
			servedPaths.push(asset.resolvedPath)
			if (asset.resolvedPath === '/static/missing.js') return null
			if (asset.resolvedPath === '/static/index.html') return new Response(indexHtml, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
			return new Response('app.js bytes', { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
		}
		const serveTypeScriptSource: ServeAssetFile = () => null
		return { serveStatic: createServeStatic({ staticDir: '/static', pageTitle, serveAssetFile, serveTypeScriptSource }), servedPaths: () => servedPaths }
	}

	test('substitutes the configured title into the index page served at /', async () => {
		const { serveStatic } = createTitleHarness('Mission Control')
		const response = await serveStatic('/')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(await response.text()).toBe(INDEX_HTML.replace('<title>Adaptive Orchestrator</title>', '<title>Mission Control</title>'))
	})

	test('substitutes the title when the index page is requested by name', async () => {
		const { serveStatic } = createTitleHarness('Mission Control')
		const response = await serveStatic('/index.html')
		expect(await response.text()).toContain('<title>Mission Control</title>')
	})

	test('escapes an HTML-shaped title so the served page cannot be injected', async () => {
		const { serveStatic } = createTitleHarness('</title><script>alert(1)</script>')
		const body = await (await serveStatic('/')).text()
		expect(body).toContain('<title>&lt;/title&gt;&lt;script&gt;alert(1)&lt;/script&gt;</title>')
		expect(body).not.toContain('<script>alert(1)</script>')
	})

	test('other assets pass through without a title read', async () => {
		const { serveStatic } = createTitleHarness('Mission Control')
		const response = await serveStatic('/app.js')
		expect(await response.text()).toBe('app.js bytes')
	})

	test('an index body with no title element is served unchanged', async () => {
		const titleLess = '<!DOCTYPE html><html><body><h1>no title here</h1></body></html>'
		const { serveStatic } = createTitleHarness('Mission Control', titleLess)
		const response = await serveStatic('/')
		expect(await response.text()).toBe(titleLess)
	})

	test('an absent asset is a JSON 404', async () => {
		const { serveStatic } = createTitleHarness('Mission Control')
		const response = await serveStatic('/missing.js')
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})
})

describe('request handler static fallback', () => {
	test('GET /favicon.ico returns 204 without consulting the static leaf', async () => {
		const { handler, staticCalls } = createHandlerHarness()
		const response = await handler(get('/favicon.ico'))
		expect(response.status).toBe(204)
		expect(staticCalls).toEqual([])
	})

	test('an unmatched GET path is delegated to the static leaf with the raw path', async () => {
		const { handler, staticCalls } = createHandlerHarness()
		const response = await handler(get('/app.js'))
		expect(response.status).toBe(200)
		expect(await response.text()).toBe('static body')
		expect(staticCalls).toEqual(['/app.js'])
	})

	test('an unmatched method and path returns the JSON 404 without consulting the static leaf', async () => {
		const { handler, staticCalls } = createHandlerHarness()
		const response = await handler(post('/nope', '{}'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
		expect(staticCalls).toEqual([])
	})
})

describe('GET /api/config', () => {
	test('returns the safe config subset derived from the loaded Guild', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/config'))
		expect(response.status).toBe(200)
		const config = await response.json()
		expect(config.model).toEqual({ name: 'qwen3.6:35b', apiBase: 'http://llama-server:8080/v1', contextWindow: 262144 })
		expect(config.executor).toEqual({
			maxAgentDepth: 8,
			defaultToolTimeoutSeconds: 30,
			maxCompactionAttempts: 5,
		})
		expect(config.entryRole).toBe('orchestrator')
		expect(config.roles).toEqual({
			orchestrator: { tools: ['agent', 'ask_human', 'finish'] },
			coder: { tools: ['read_file', 'write_file', 'finish'] },
		})
		expect(config.build).toBeNull()
	})

	test('carries the baked image build identifier through to the response', async () => {
		const { handler } = createHandlerHarness({ build: { sha: '9f3a2b7c4d1e5a6b', builtAt: '2026-09-25T12:00:00Z' } })
		const response = await handler(get('/api/config'))
		const config = await response.json()
		expect(config.build).toEqual({ sha: '9f3a2b7c4d1e5a6b', builtAt: '2026-09-25T12:00:00Z' })
	})

	test('includes the provider base URL but structurally omits the api key from the response', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/config'))
		const config = await response.json()
		expect(config.model).not.toHaveProperty('apiKey')
		expect(config.model.apiBase).toBe('http://llama-server:8080/v1')
		const serialized = JSON.stringify(config)
		expect(serialized).not.toContain('secret-key')
	})

	test('includes the entry role and every role declared in the Guild', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/config'))
		const config = await response.json()
		expect(config.entryRole).toBe('orchestrator')
		expect(Object.keys(config.roles).sort()).toEqual(['coder', 'orchestrator'])
		expect(config.roles.orchestrator.tools).toEqual(['agent', 'ask_human', 'finish'])
		expect(config.roles.coder.tools).toEqual(['read_file', 'write_file', 'finish'])
	})
})

describe('GET /api/run alias', () => {
	test('returns the active (most recent) run view', async () => {
		const { handler, submission, resolveActive } = createHandlerHarness()
		submission.submit('bootstrap task')
		const response = await handler(get('/api/run'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.runId).toBe('run-20260101-090000')
		expect(view.task).toBe('task for run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'bootstrap task'))
		await submission.awaitActive()
	})

	test('returns 404 no_run when no run has ever been started', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/run'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'no_run' })
	})

	test('keeps surfacing the most recent run after it completes', async () => {
		const { handler, submission, resolveActive } = createHandlerHarness()
		submission.submit('bootstrap task')
		resolveActive()(terminalMeta('run-20260101-090000', 'bootstrap task'))
		await submission.awaitActive()

		const response = await handler(get('/api/run'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.runId).toBe('run-20260101-090000')
	})
})

describe('GET /api/runs (list)', () => {
	test('returns the known runs as a newest-first snapshot envelope', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs'))
		expect(response.status).toBe(200)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(response.headers.get('etag')).toBeNull()
		const envelope = await response.json()
		expect(envelope.kind).toBe('snapshot')
		const list = runSummariesFromFrame(envelope)
		expect(Array.isArray(list)).toBe(true)
		expect(list.length).toBe(19)
		expect(list.map((entry) => entry.runId)).toEqual([
			'run-tree', 'run-retry', 'run-long', 'run-interrupted', 'run-flow-details', 'run-effort', 'run-delta', 'run-chain-orphan', 'run-chain-failure', 'run-chain', 'run-cached', 'run-active', 'run-3', 'run-20260101-000700', 'run-20260101-000300', 'run-20260101-000100', 'run-20260101-000000', 'run-2', 'run-1',
		])
		expect(list).toContainEqual({
			runId: 'run-interrupted',
			status: 'interrupted',
			task: 'task for run-interrupted',
			effort: null,
			involvement: null,
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:02:00.000Z',
			result: null,
			error: { kind: 'interrupted', message: 'The service stopped while this run was in progress and it could not be resumed (no valid checkpoint).' },
			continuesFrom: null,
			suspension: null,
			pause: null,
			summary: null,
		})
		expect(list).toContainEqual({
			runId: 'run-effort',
			status: 'success',
			task: 'task for run-effort',
			effort: 'thorough',
			involvement: 'collaborative',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			result: null,
			error: null,
			continuesFrom: 'run-20260101-000000',
			suspension: null,
			pause: null,
			summary: null,
		})
		expect(list).toContainEqual({
			runId: 'run-2',
			status: 'error',
			task: 'task for run-2',
			effort: null,
			involvement: null,
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			result: { status: 'error', summary: 'failed', artifacts: ['output.txt', 'logs/run.txt'] },
			error: { kind: 'llm_unavailable', message: 'connection refused' },
			continuesFrom: null,
			suspension: null,
			pause: null,
			summary: null,
		})
	})

	test('carries a non-null continuesFrom on a continuation run entity', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs'))
		const envelope = await response.json()
		const continuation = runSummariesFromFrame(envelope).find((entry) => entry.runId === 'run-effort')
		if (continuation === undefined) throw new Error('expected the continuation fixture in the run list')
		expect(continuation.continuesFrom).toBe('run-20260101-000000')
	})

	test('omits runs whose manifest is not current', async () => {
		const formats = new Map<string, ReturnType<ReadRunFormat>>([
			['run-gate-current', 'current'],
			['run-gate-missing', 'missing'],
			['run-gate-old', 'old'],
			['run-gate-newer', 'newer'],
			['run-gate-malformed', 'malformed'],
		])
		const { handler } = createHandlerHarness({
			listRunIds: () => [...formats.keys()],
			readRunFormat: (runId) => formats.get(runId) ?? 'missing',
		})

		const response = await handler(get('/api/runs'))
		const envelope = await response.json()

		expect(runSummariesFromFrame(envelope).map((entry) => entry.runId)).toEqual(['run-gate-current'])
	})
})

describe('GET /api/runs/:id', () => {
	test('returns the full run view for a known run id', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-1'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.runId).toBe('run-1')
		expect(view.status).toBe('success')
		expect(view.roles.length).toBe(1)
		expect(view.roles[0].role).toBe('planner')
		expect(view.recentLog.length).toBe(2)
		expect(view.recentLog[0].text).toBe('planner · llm call')
		expect(view.recentLog[0].index).toBe(0)
		expect(view.error).toBeNull()
		expect(view.currentActivity.role).toBe('planner')
		expect(view.currentActivity.summary).toBe('planner · finished (success)')
	})

	test('recentLog entries carry no payload or detail sections — heavy bodies live on the window endpoint', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-tree'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.recentLog.length).toBeGreaterThan(0)
		for (const entry of view.recentLog) {
			expect(entry).toEqual({ index: entry.index, timestamp: entry.timestamp, type: entry.type, text: entry.text })
		}
		// The raw llm_call sent/received bodies must not appear anywhere in the polled run view.
		const serialized = JSON.stringify(view)
		expect(serialized).not.toContain('"sent"')
		expect(serialized).not.toContain('"received"')
	})

	test('returns the run plan markdown when the run has a plan document', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-1'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.plan).toBe('# Plan\n\n1. read the code\n2. fix the bug')
	})

	test('returns plan null when the run has no plan document', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-2'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.plan).toBeNull()
	})

	test('returns budgets derived from the log and meta', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-1'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.budgets).toEqual({
			elapsedSeconds: 60,
			toolCalls: 0,
			tokensUsed: 120,
			tokenBreakdown: { promptTokens: 100, cachedPromptTokens: 0, completionTokens: 20, totalTokens: 120 },
		})
	})

	test('returns budgets that split cached from uncached prompt tokens', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-cached'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.budgets.toolCalls).toBe(1)
		expect(view.budgets.tokensUsed).toBe(370)
		expect(view.budgets.tokenBreakdown).toEqual({
			promptTokens: 300,
			cachedPromptTokens: 60,
			completionTokens: 70,
			totalTokens: 370,
		})
	})

	test('surfaces error, artifacts, currentActivity, and readable recentLog for a failed run', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-2'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.error).toEqual({ kind: 'llm_unavailable', message: 'connection refused' })
		expect(view.result.artifacts).toEqual(['output.txt', 'logs/run.txt'])
		expect(view.currentActivity.summary).toBe('planner · finished (success)')
		expect(view.recentLog[0].text).toBe('planner · llm call')
		expect(view.recentLog[1].text).toBe('planner · finished (success)')
	})

	test('an interrupted run renders as a terminal state with the reconciliation error, not as in progress', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-interrupted'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.status).toBe('interrupted')
		expect(view.error).toEqual({ kind: 'interrupted', message: 'The service stopped while this run was in progress and it could not be resumed (no valid checkpoint).' })
		expect(view.endTime).toBe('2026-01-01T00:02:00.000Z')
	})

	test('returns 404 for an unknown run id', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/never-started'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('a malformed percent-encoding in the run id path is a 404, not a crash', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/%'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('returns questionHistory pairing ask_human with human_answer events', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-3'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.questionHistory.length).toBe(2)
		expect(view.questionHistory[0]).toEqual({
			id: 'q1',
			question: 'Which framework?',
			context: 'src/index.ts',
			askedAt: '2026-01-01T00:00:02.000Z',
			answer: 'react',
			answeredAt: '2026-01-01T00:00:30.000Z',
		})
		expect(view.questionHistory[1]).toEqual({
			id: 'q2',
			question: 'Still unsure?',
			askedAt: '2026-01-01T00:00:31.000Z',
		})
	})

	test('exposes the role tree for a tree-bearing run', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-tree'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.roleTree).not.toBeNull()
		expect(view.roleTree.length).toBe(1)
		expect(view.roleTree[0].role).toBe('orchestrator')
		expect(view.roleTree[0].children.length).toBe(1)
		expect(view.roleTree[0].children[0].role).toBe('coder')
		expect(view.roleTree[0].children[0].parent).toBe('orchestrator')
	})

	test('a retry run shows two distinct coder invocations with their own statuses and surfaces the error summary inline', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-retry'))
		expect(response.status).toBe(200)
		const view = await response.json()
		// The tree has two coder invocations under one orchestrator, each with its own status — not one merged node.
		expect(view.roleTree.length).toBe(1)
		const root = view.roleTree[0]
		expect(root.role).toBe('orchestrator')
		expect(root.children.length).toBe(2)
		expect(root.children[0].role).toBe('coder')
		expect(root.children[0].status).toBe('error')
		expect(root.children[0].summary).toBe('file not found')
		expect(root.children[1].role).toBe('coder')
		expect(root.children[1].status).toBe('success')
		expect(root.children[1].summary).toBe('wrote the file')
		// The completed run has no active invocation.
		expect(root.active).toBe(false)
		expect(root.children[0].active).toBe(false)
		expect(root.children[1].active).toBe(false)

		// The erroring coder's role_finished shows status only in the one-line text (the model's full prose is kept out of the row); its summary is reachable through the window endpoint's detail variant.
		const errorFinish = view.recentLog.find((entry: { type: string; text: string }) => entry.type === 'role_finished' && entry.text === 'coder · finished (error)')
		expect(errorFinish).toBeDefined()
	})

	test('includes the run effort from meta.effort, or null when the run\'s meta carries no effort', async () => {
		const { handler } = createHandlerHarness()
		const withEffort = await handler(get('/api/runs/run-effort'))
		expect(withEffort.status).toBe(200)
		expect((await withEffort.json()).effort).toBe('thorough')

		const withoutEffort = await handler(get('/api/runs/run-1'))
		expect(withoutEffort.status).toBe(200)
		expect((await withoutEffort.json()).effort).toBeNull()
	})

	test('includes the run involvement from meta.involvement, or null when the run\'s meta carries none', async () => {
		const { handler } = createHandlerHarness()
		const withInvolvement = await handler(get('/api/runs/run-effort'))
		expect(withInvolvement.status).toBe(200)
		expect((await withInvolvement.json()).involvement).toBe('collaborative')

		const withoutInvolvement = await handler(get('/api/runs/run-1'))
		expect(withoutInvolvement.status).toBe(200)
		expect((await withoutInvolvement.json()).involvement).toBeNull()
	})
})

describe('GET /api/runs/:id/thread', () => {
	test('returns the reader response with no-store', async () => {
		const thread = taskThreadResponse('run-20260101-000200')
		const { handler } = createHandlerHarness({ readTaskThread: (runId) => runId === 'run-20260101-000200' ? thread : null })
		const response = await handler(get('/api/runs/run-20260101-000200/thread'))
		expect(response.status).toBe(200)
		expect(response.headers.get('cache-control')).toBe('no-store')
		const body = await response.json()
		expect(body).toEqual(thread)
		expect(body.runs).toEqual([{ runId: 'run-20260101-000200', effort: 'thorough', involvement: 'collaborative' }])
	})

	test('parses limit and before leniently before reading', async () => {
		const requests: Array<{ limit?: number, before?: string } | undefined> = []
		const { handler } = createHandlerHarness({
			readTaskThread: (runId, request) => {
				requests.push(request)
				return taskThreadResponse(runId)
			},
		})
		await handler(get('/api/runs/run-20260101-000200/thread?limit=250&before=entry-7'))
		await handler(get('/api/runs/run-20260101-000200/thread?limit=oops&before='))
		await handler(get('/api/runs/run-20260101-000200/thread?limit=1.5'))
		expect(requests[0]).toEqual({ limit: 250, before: 'entry-7' })
		expect(requests[1]).toEqual({ before: '' })
		expect(requests[2]).toEqual({ before: undefined })
	})

	test('returns 400 invalid_cursor for a provided cursor that names no entry', async () => {
		const { handler } = createHandlerHarness({
			readTaskThread: (runId, request) => request?.before === 'missing-entry' || request?.before === '' ? { kind: 'invalid_cursor' } : taskThreadResponse(runId),
		})
		for (const path of ['/api/runs/run-20260101-000200/thread?before=missing-entry', '/api/runs/run-20260101-000200/thread?before=']) {
			const response = await handler(get(path))
			expect(response.status).toBe(400)
			expect(response.headers.get('cache-control')).toBe('no-store')
			expect(await response.json()).toEqual({ ok: false, error: 'invalid_cursor' })
		}
	})

	test('returns 404 for an unknown run or a null reader result', async () => {
		const { handler } = createHandlerHarness({ readTaskThread: () => null })
		const response = await handler(get('/api/runs/run-19990101-000000/thread'))
		expect(response.status).toBe(404)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('rejects traversal-shaped run ids before reading', async () => {
		let readerCalls = 0
		const { handler } = createHandlerHarness({
			readTaskThread: () => {
				readerCalls++
				return taskThreadResponse('run-20260101-000200')
			},
		})
		const response = await handler(get('/api/runs/..%2Frun-20260101-000200/thread'))
		expect(response.status).toBe(404)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(readerCalls).toBe(0)
	})

	test('a malformed percent-encoding on the thread path is a no-store 404', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/%/thread'))
		expect(response.status).toBe(404)
		expect(response.headers.get('cache-control')).toBe('no-store')
	})

	test('does not trigger summary generation on GET', async () => {
		let summaryRequests = 0
		const thread = taskThreadResponse('run-20260101-000200')
		const { handler } = createHandlerHarness({
			readTaskThread: () => thread,
			requestTaskThreadSummary: () => {
				summaryRequests++
				return { state: 'pending', summary: null }
			},
		})
		const response = await handler(get('/api/runs/run-20260101-000200/thread'))
		expect(response.status).toBe(200)
		expect(summaryRequests).toBe(0)
	})
})

describe('POST /api/runs/:id/thread/summary', () => {
	test('queues generation and returns the current state with 202', async () => {
		let requestedRunId: string | null = null
		const { handler } = createHandlerHarness({
			requestTaskThreadSummary: (runId) => {
				requestedRunId = runId
				return { state: 'pending', summary: null }
			},
		})
		const response = await handler(post('/api/runs/run-20260101-000000/thread/summary'))
		expect(response.status).toBe(202)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(await response.json()).toEqual({ state: 'pending', summary: null })
		expect(requestedRunId === 'run-20260101-000000').toBe(true)
	})

	test('returns a ready state with 202', async () => {
		const summary: TaskSummary = { formatVersion: 1, runId: 'run-20260101-000000', fingerprint: 'fingerprint', title: 'Ready title', description: 'Ready description.', generatedAt: '2026-01-01T00:00:00.000Z' }
		const { handler } = createHandlerHarness({ requestTaskThreadSummary: () => ({ state: 'ready', summary }) })
		const response = await handler(post('/api/runs/run-20260101-000000/thread/summary'))
		expect(response.status).toBe(202)
		expect(await response.json()).toEqual({ state: 'ready', summary })
	})

	test('rejects traversal-shaped run ids before triggering generation', async () => {
		let summaryRequests = 0
		const { handler } = createHandlerHarness({
			requestTaskThreadSummary: () => {
				summaryRequests++
				return { state: 'pending', summary: null }
			},
		})
		const response = await handler(post('/api/runs/..%2Frun-20260101-000000/thread/summary'))
		expect(response.status).toBe(404)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(summaryRequests).toBe(0)
	})

	test('returns 404 for an unknown run without triggering generation', async () => {
		let summaryRequests = 0
		const { handler } = createHandlerHarness({
			requestTaskThreadSummary: () => {
				summaryRequests++
				return { state: 'pending', summary: null }
			},
		})
		const response = await handler(post('/api/runs/run-19990101-000000/thread/summary'))
		expect(response.status).toBe(404)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(summaryRequests).toBe(0)
	})
})

describe('GET /api/runs/:id/log', () => {
	test('returns the default first page with total, offset, and limit', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-long/log'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.runId).toBe('run-long')
		expect(body.total).toBe(250)
		expect(body.offset).toBe(0)
		expect(body.limit).toBe(50)
		expect(body.events.length).toBe(50)
		// Each event is a raw window row: its log-wide index plus the identity fields and payload.
		expect(body.events[0]).toEqual({ index: 0, timestamp: 't000', type: 'llm_call', payload: { role: 'planner' } })
		expect(body.events[49].index).toBe(49)
		expect(body.events[49].timestamp).toBe('t049')
	})

	test('returns a later page with explicit offset and limit, indices log-wide', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-long/log?offset=240&limit=20'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.total).toBe(250)
		expect(body.offset).toBe(240)
		expect(body.limit).toBe(20)
		expect(body.events.length).toBe(10)
		expect(body.events[0]).toEqual({ index: 240, timestamp: 't240', type: 'llm_call', payload: { role: 'planner' } })
		expect(body.events[9].timestamp).toBe('t249')
	})

	test('caps the limit at the window maximum', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-long/log?limit=100000'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.limit).toBe(200)
		expect(body.events.length).toBe(200)
	})

	test('returns an empty page with the correct total when offset is past the end', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-long/log?offset=300&limit=10'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.total).toBe(250)
		expect(body.offset).toBe(300)
		expect(body.events).toEqual([])
	})

	test('treats invalid query params as defaults', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-long/log?offset=abc&limit=-5'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.offset).toBe(0)
		expect(body.limit).toBe(50)
		expect(body.events.length).toBe(50)
	})

	test('detail=<index> serves one event\'s paired detail sections', async () => {
		const { handler } = createHandlerHarness()
		// run-tree's event 1 is an llm_call carrying paired sent/received detail bodies.
		const response = await handler(get('/api/runs/run-tree/log?detail=1'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.index).toBe(1)
		expect(body.detailSections.map((s: { label: string }) => s.label)).toEqual(['sent', 'received', 'finish reason', 'usage'])
		expect(body.detailSections[2].content).toBe('tool_calls')
	})

	test('detail=<index> folds an llm_call delta into the full conversation, identical to a full-snapshot twin', async () => {
		const { handler } = createHandlerHarness()
		// run-delta's event 2 is the delta turn; event 3 is the same conversation logged as a full snapshot.
		const deltaResponse = await handler(get('/api/runs/run-delta/log?detail=2'))
		expect(deltaResponse.status).toBe(200)
		const delta = await deltaResponse.json()
		expect(delta.index).toBe(2)
		expect(delta.detailSections.map((s: { label: string }) => s.label)).toEqual(['sent', 'received', 'finish reason', 'usage'])
		const twinResponse = await handler(get('/api/runs/run-delta/log?detail=3'))
		const twin = await twinResponse.json()
		expect(delta.detailSections).toEqual(twin.detailSections)
		// The folded sent section carries the whole 4-message conversation, not just the delta slice.
		const sentSection = delta.detailSections.find((s: { label: string }) => s.label === 'sent')
		expect(sentSection.content).toHaveLength(4)
		expect(sentSection.content[1]).toEqual({ role: 'user', content: 'task for run-delta' })
	})

	test('detail=<index> on the full-snapshot turn serves it unchanged', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-delta/log?detail=1'))
		const body = await response.json()
		const sentSection = body.detailSections.find((s: { label: string }) => s.label === 'sent')
		expect(sentSection.content).toEqual([{ role: 'system', content: 'p' }, { role: 'user', content: 'task for run-delta' }])
	})

	test('detail=<index> serves the raw tool arguments and the full un-truncated result', async () => {
		const { handler } = createHandlerHarness()
		const toolCallResponse = await handler(get('/api/runs/run-tree/log?detail=2'))
		const toolCall = await toolCallResponse.json()
		expect(toolCall.detailSections.map((s: { label: string }) => s.label)).toEqual(['arguments'])
		expect(toolCall.detailSections[0].content).toBe('{"role":"coder","task":"code"}')

		const toolResultResponse = await handler(get('/api/runs/run-tree/log?detail=5'))
		const toolResult = await toolResultResponse.json()
		expect(toolResult.detailSections.map((s: { label: string }) => s.label)).toEqual(['result'])
		expect(toolResult.detailSections[0].content).toEqual({ kind: 'success', data: { status: 'success', summary: 'coded' } })
	})

	test('detail=<index> returns detailSections null for an event without sections', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-tree/log?detail=0'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.index).toBe(0)
		expect(body.detailSections).toBeNull()
	})

	test('detail=<index> returns 404 for an out-of-range or malformed index', async () => {
		const { handler } = createHandlerHarness()
		const outOfRange = await handler(get('/api/runs/run-tree/log?detail=999'))
		expect(outOfRange.status).toBe(404)
		expect(await outOfRange.json()).toEqual({ ok: false, error: 'not_found' })
		const malformed = await handler(get('/api/runs/run-tree/log?detail=abc'))
		expect(malformed.status).toBe(404)
		const negative = await handler(get('/api/runs/run-tree/log?detail=-1'))
		expect(negative.status).toBe(404)
		// An empty value must not collapse to event 0 (Number('') is 0): it is malformed, not an identity.
		const empty = await handler(get('/api/runs/run-tree/log?detail='))
		expect(empty.status).toBe(404)
		expect(await empty.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('returns 404 for an unknown run id', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/never-started/log'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('a malformed percent-encoding in the path is a 404, not a crash', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/%/log'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('format=text returns the page as a downloadable plain-text log', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-1/log?format=text'))
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('text/plain')
		expect(response.headers.get('content-disposition')).toBe('attachment; filename="run-1.log"')
		const text = await response.text()
		const lines = text.split('\n')
		expect(lines.length).toBe(2)
		expect(lines[0]).toBe('2026-01-01T00:00:01.000Z\tllm_call\tplanner · llm call')
		expect(lines[1]).toBe('2026-01-01T00:00:02.000Z\trole_finished\tplanner · finished (success)')
	})

	test('format=text honors offset and limit', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-long/log?format=text&offset=0&limit=3'))
		expect(response.status).toBe(200)
		const lines = (await response.text()).split('\n')
		expect(lines.length).toBe(3)
		expect(lines[0]).toContain('t000')
		expect(lines[2]).toContain('t002')
	})

	test('format=text returns 404 for an unknown run id', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/never-started/log?format=text'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('?instance=<roleId> scopes the window to the instance\'s turns, its own lifecycle, and its full ancestor chain\'s lifecycle', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain/log?instance=coder-1-2'))
		expect(response.status).toBe(200)
		const body = await response.json()
		// Own lifecycle + turns (6..9), each ancestor's lifecycle only (coder-1: 3 and 11; orchestrator-0: 0 and 16). The ancestors' turns (1, 2, 4, 5), the sibling instance (12..14), the unrelated types (10, 15), and the root's turn-failure event stay out.
		expect(body.total).toBe(8)
		expect(body.events.map((event: { index: number }) => event.index)).toEqual([0, 3, 6, 7, 8, 9, 11, 16])
	})

	test('the filtered rows keep their log-wide indexes, timestamps, types, and payloads', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain/log?instance=coder-1-2'))
		const body = await response.json()
		expect(body.events[2]).toEqual({ index: 6, timestamp: 't006', type: 'role_start', payload: { role: 'coder', roleId: 'coder-1-2', depth: 2, parent: 'coder', parentRoleId: 'coder-1' } })
		expect(body.events[7]).toEqual({ index: 16, timestamp: 't016', type: 'role_finished', payload: { role: 'orchestrator', roleId: 'orchestrator-0', depth: 0, status: 'success' } })
	})

	test('offset and limit window the filtered sequence, with global indexes preserved', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain/log?instance=coder-1-2&offset=2&limit=3'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.total).toBe(8)
		expect(body.offset).toBe(2)
		expect(body.limit).toBe(3)
		expect(body.events.map((event: { index: number }) => event.index)).toEqual([6, 7, 8])
	})

	test('scoping a mid-chain instance keeps its own turns but not its children\'s lifecycle', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain/log?instance=coder-1'))
		const body = await response.json()
		// Own turns (4, 5) and own lifecycle (3, 11), the root's lifecycle (0, 16). The child's lifecycle (6, 9) and turns stay out (children are not ancestors), and the root's role-named failure event (15) names another role.
		expect(body.total).toBe(6)
		expect(body.events.map((event: { index: number }) => event.index)).toEqual([0, 3, 4, 5, 11, 16])
	})

	test('an unknown roleId returns an empty 200, not a 404', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain/log?instance=nobody'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.total).toBe(0)
		expect(body.events).toEqual([])
		expect(body.offset).toBe(0)
	})

	test('an empty instance value serves the unfiltered window', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain/log?instance='))
		const body = await response.json()
		expect(body.total).toBe(17)
	})

	test('a genuinely absent ancestor start ends the ancestry walk', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain-orphan/log?instance=coder-1'))
		const body = await response.json()
		// The naming field points at an id with no role_start in the log; the walk stops — orchestrator-0's lifecycle (0, 4) is not linked by it and stays out.
		expect(body.total).toBe(3)
		expect(body.events.map((event: { index: number }) => event.index)).toEqual([1, 2, 3])
	})

	test('the instance\'s role-named turn-failure events ride the filtered set', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-chain-failure/log?instance=coder-1'))
		const body = await response.json()
		// The llm_unavailable at index 3 carries no roleId — only the role name — but closes the failed turn's bracket in the client's pairing, so it is kept.
		expect(body.total).toBe(6)
		expect(body.events.map((event: { index: number }) => event.index)).toEqual([0, 1, 2, 3, 4, 5])
	})

	test('?detail= serves the log-global event regardless of the instance filter', async () => {
		const { handler } = createHandlerHarness()
		// run-tree's event 2 is a tool_call; the detail fold is addressed by log-global index even when an instance scope rides along.
		const response = await handler(get('/api/runs/run-tree/log?instance=coder&detail=2'))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(body.index).toBe(2)
		expect(body.detailSections.map((section: { label: string }) => section.label)).toEqual(['arguments'])
	})

	test('v2 bodies materialize only the selected page and support scoped agent detail indices', async () => {
		const runId = 'run-v2-log'
		const sentRef = `sha256:${'1'.repeat(64)}`
		const receivedRef = `sha256:${'2'.repeat(64)}`
		const argsRef = `sha256:${'3'.repeat(64)}`
		const resultRef = `sha256:${'4'.repeat(64)}`
		const summaryRef = `sha256:${'5'.repeat(64)}`
		const wireRef = `sha256:${'6'.repeat(64)}`
		const sentBody = [{ role: 'system', content: 'SENT BODY' }, { role: 'user', content: 'task' }]
		const receivedBody = { content: 'RECEIVED BODY', toolCalls: [] }
		const bodies = new Map<string, unknown>([[sentRef, sentBody], [receivedRef, receivedBody], [argsRef, '{"path":"x"}'], [resultRef, { ok: true }], [summaryRef, 'SUMMARY BODY']])
		const roleEvents = [
			{ timestamp: 't1', type: 'role_start', payload: { role: 'planner', roleId: 'planner-0-1', depth: 0 } },
			{ timestamp: 't2', type: 'llm_call', payload: { role: 'planner', roleId: 'planner-0-1', messageCount: 2, sentFrom: 0, usage: { totalTokens: 3 } }, bodyRefs: { sent: sentRef, received: receivedRef, wireSent: wireRef } },
			{ timestamp: 't3', type: 'tool_call', payload: { role: 'planner', roleId: 'planner-0-1', tool: 'write_file' }, bodyRefs: { arguments: argsRef } },
			{ timestamp: 't4', type: 'tool_result', payload: { role: 'planner', roleId: 'planner-0-1', tool: 'write_file', kind: 'success' }, bodyRefs: { result: resultRef } },
			{ timestamp: 't5', type: 'role_finished', payload: { role: 'planner', roleId: 'planner-0-1', status: 'success' }, bodyRefs: { summary: summaryRef } },
		].map((event, index) => ({ ...event, seq: index + 1 }))
		const runEvents = [{ timestamp: 't0', type: 'effort_set', payload: { effort: 'quick' }, seq: 0 }, ...roleEvents]
		const snapshotOverrides = new Map<string, RunSnapshotRaw>([[runId, {
			metaText: JSON.stringify({ runId, guildPath: 'guild', benchmarkPath: 'bench', task: 'v2 task', status: 'success', startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-01T00:01:00.000Z' }),
			logText: runEvents.map((event) => JSON.stringify(event)).join('\n'),
		}]])
		const agentText = roleEvents.map((event) => JSON.stringify(event)).join('\n')
		let materializeCalls = 0
		const { handler } = createHandlerHarness({
			snapshotOverrides,
			readRunLogAgentText: (requestedRunId, roleId) => requestedRunId === runId && roleId === 'planner-0-1' ? agentText : null,
			materializeRunLogEventForDisplay: (_runId, event) => {
				materializeCalls++
				return materializeEventForDisplay(event, (ref) => {
					if (!bodies.has(ref)) throw new Error(`missing body ${ref}`)
					return bodies.get(ref)
				})
			},
		})

		materializeCalls = 0
		const windowBody = await (await handler(get(`/api/runs/${runId}/log?offset=2&limit=1`))).json()
		expect(materializeCalls).toBe(1)
		expect(windowBody.events[0].index).toBe(2)
		expect(windowBody.events[0].payload.sent).toEqual(sentBody)
		expect(windowBody.events[0].payload.received).toEqual(receivedBody)
		expect(windowBody.events[0].payload).not.toHaveProperty('wireSent')

		materializeCalls = 0
		const detailBody = await (await handler(get(`/api/runs/${runId}/log?detail=2`))).json()
		expect(materializeCalls).toBe(1)
		expect(detailBody.detailSections.map((section: { label: string }) => section.label)).toEqual(['sent', 'received', 'usage'])
		expect(detailBody.detailSections[0].content).toEqual(sentBody)
		expect(detailBody.detailSections[1].content).toEqual(receivedBody)

		materializeCalls = 0
		const textResponse = await handler(get(`/api/runs/${runId}/log?format=text&offset=2&limit=1`))
		expect(materializeCalls).toBe(1)
		expect(await textResponse.text()).toContain('t2')

		materializeCalls = 0
		const scopedBody = await (await handler(get(`/api/runs/${runId}/log?instance=planner-0-1&offset=1&limit=1`))).json()
		expect(materializeCalls).toBe(1)
		expect(scopedBody.total).toBe(5)
		expect(scopedBody.events[0].index).toBe(2)
		expect(scopedBody.events[0].timestamp).toBe('t2')
		expect(scopedBody.events[0].payload.sent).toEqual(sentBody)

		materializeCalls = 0
		const scopedDetail = await (await handler(get(`/api/runs/${runId}/log?instance=planner-0-1&detail=2`))).json()
		expect(materializeCalls).toBe(1)
		expect(scopedDetail.index).toBe(2)
		expect(scopedDetail.detailSections[0].content).toEqual(sentBody)

		const scopedSummary = await (await handler(get(`/api/runs/${runId}/log?instance=planner-0-1&detail=5`))).json()
		expect(scopedSummary.detailSections[0]).toEqual({ label: 'summary', content: 'SUMMARY BODY' })
		const unscopedResult = await (await handler(get(`/api/runs/${runId}/log?detail=4`))).json()
		expect(unscopedResult.detailSections[0]).toEqual({ label: 'result', content: { ok: true } })

		const unknownScope = await (await handler(get(`/api/runs/${runId}/log?instance=nobody&offset=0&limit=5`))).json()
		expect(unknownScope.total).toBe(0)
		expect(unknownScope.events).toEqual([])
	})


	test('scoped v2 windows use global seq indices and merge ancestor lifecycle from the role index', async () => {
		const runId = 'run-v2-scoped-seq'
		const sentRef = `sha256:${'7'.repeat(64)}`
		const sentBody = [{ role: 'user', content: 'GLOBAL SENT BODY' }]
		const rootStart = { timestamp: 't0', type: 'role_start', payload: { role: 'root', roleId: 'root-0-1', callId: 'role:root-0-1', depth: 0 }, seq: 0 }
		const childStart = { timestamp: 't1', type: 'role_start', payload: { role: 'child', roleId: 'child-1-2', callId: 'role:child-1-2', parentRoleId: 'root-0-1', parentCallId: 'role:root-0-1', depth: 1 }, seq: 1 }
		const grandStart = { timestamp: 't2', type: 'role_start', payload: { role: 'grand', roleId: 'grand-2-3', callId: 'role:grand-2-3', parentRoleId: 'child-1-2', parentCallId: 'role:child-1-2', depth: 2 }, seq: 2 }
		const grandLlm = { timestamp: 't3', type: 'llm_call', payload: { role: 'grand', roleId: 'grand-2-3', messageCount: 1, sentFrom: 0 }, bodyRefs: { sent: sentRef }, seq: 3 }
		const interrupt = { timestamp: 't4', type: 'interrupt', payload: { trigger: 'inquiry', message: 'status?' }, seq: 4 }
		const providerFailure = { timestamp: 't5', type: 'provider_failure', payload: { role: 'grand', roleId: 'grand-2-3', category: 'billing', message: 'provider said no', detail: 'SECRET PROVIDER DETAIL' }, seq: 5 }
		const runEvents = [rootStart, childStart, grandStart, grandLlm, interrupt, providerFailure]
		const agentEvents = [grandStart, grandLlm, providerFailure]
		const snapshotOverrides = new Map<string, RunSnapshotRaw>([[runId, {
			metaText: JSON.stringify({ runId, guildPath: 'guild', benchmarkPath: 'bench', task: 'scoped seq', status: 'running', startTime: '2026-01-01T00:00:00.000Z' }),
			logText: runEvents.map((event) => JSON.stringify(event)).join('\n'),
		}]])
		const { handler } = createHandlerHarness({
			snapshotOverrides,
			readRunLogAgentText: (requestedRunId, roleId) => requestedRunId === runId && roleId === 'grand-2-3' ? agentEvents.map((event) => JSON.stringify(event)).join('\n') : null,
			readAgentIndexEvents: (requestedRunId) => requestedRunId === runId ? [rootStart, childStart, grandStart] : null,
			materializeRunLogEventForDisplay: (_runId, event) => materializeEventForDisplay(event, (ref) => ref === sentRef ? sentBody : null),
		})

		const scoped = await (await handler(get(`/api/runs/${runId}/log?instance=grand-2-3&offset=0&limit=20`))).json()
		expect(scoped.total).toBe(5)
		expect(scoped.events.map((event: { index: number }) => event.index)).toEqual([0, 1, 2, 3, 5])
		expect(scoped.events.map((event: { type: string }) => event.type)).toEqual(['role_start', 'role_start', 'role_start', 'llm_call', 'provider_failure'])
		const scopedProvider = scoped.events[4]
		expect(scopedProvider.payload).not.toHaveProperty('detail')
		expect(scopedProvider.payload.message).toBe('provider said no')

		const unscoped = await (await handler(get(`/api/runs/${runId}/log?offset=0&limit=20`))).json()
		expect(unscoped.events.map((event: { index: number }) => event.index)).toEqual([0, 1, 2, 3, 4, 5])

		const detail = await (await handler(get(`/api/runs/${runId}/log?instance=grand-2-3&detail=3`))).json()
		expect(detail.index).toBe(3)
		expect(detail.detailSections[0]).toEqual({ label: 'sent', content: sentBody })
	})
})

describe('run route safety', () => {
	test('rejects traversal and absolute run ids before reading the log or flow stores', async () => {
		const { handler } = createHandlerHarness()
		for (const path of [
			'/api/runs/..%2Frun-tree/log',
			'/api/runs/%2Fetc%2Fpasswd/log',
			'/api/runs/..%2Frun-tree/flow',
			'/api/runs/%2Fetc%2Fpasswd/flow',
		]) {
			const response = await handler(get(path))
			expect(response.status).toBe(404)
			expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
		}
	})
})

describe('v2 read-surface materialization', () => {
	test('run view materializes externalized control text without reading tool or llm bodies', async () => {
		const runId = 'run-v2-runview'
		const questionRef = `sha256:${'1'.repeat(64)}`
		const contextRef = `sha256:${'2'.repeat(64)}`
		const resultRef = `sha256:${'3'.repeat(64)}`
		const sentRef = `sha256:${'4'.repeat(64)}`
		const events = [
			{ timestamp: 't0', type: 'ask_human', seq: 0, payload: { id: 'q1', callId: 'ask:1', parentCallId: 'role:root-0-1' }, bodyRefs: { question: questionRef, context: contextRef } },
			{ timestamp: 't1', type: 'tool_result', seq: 1, payload: { role: 'root', tool: 'read_file', kind: 'success' }, bodyRefs: { result: resultRef } },
			{ timestamp: 't2', type: 'llm_call', seq: 2, payload: { role: 'root', roleId: 'root-0-1' }, bodyRefs: { sent: sentRef } },
		]
		const calls: string[] = []
		const snapshotOverrides = new Map<string, RunSnapshotRaw>([[runId, {
			metaText: JSON.stringify({ runId, task: 't', status: 'success', startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-01T00:01:00.000Z' }),
			logText: events.map((event) => JSON.stringify(event)).join('\n'),
		}]])
		const { handler } = createHandlerHarness({
			snapshotOverrides,
			materializeRunLogEventForDisplay: (_runId, event) => {
				calls.push(event.type)
				if (event.type === 'ask_human') return { ...event, payload: { id: 'q1', callId: 'ask:1', parentCallId: 'role:root-0-1', question: 'CONTROL QUESTION', context: 'CONTROL CONTEXT' } }
				throw new Error(`unexpected materialization of ${event.type}`)
			},
		})
		const body = await (await handler(get(`/api/runs/${runId}`))).json()
		expect(calls).toEqual(['ask_human'])
		expect(body.questionHistory[0].question).toBe('CONTROL QUESTION')
		expect(body.questionHistory[0].context).toBe('CONTROL CONTEXT')
	})

	test('base flow materializes control events but never tool or llm bodies', async () => {
		const runId = 'run-v2-flow-control'
		const taskRef = `sha256:${'5'.repeat(64)}`
		const questionRef = `sha256:${'6'.repeat(64)}`
		const contextRef = `sha256:${'7'.repeat(64)}`
		const messageRef = `sha256:${'8'.repeat(64)}`
		const argsRef = `sha256:${'9'.repeat(64)}`
		const sentRef = `sha256:${'a'.repeat(64)}`
		const events = [
			{ timestamp: 't0', type: 'role_start', seq: 0, payload: { role: 'root', roleId: 'root-0-1', callId: 'role:root-0-1', depth: 0 }, bodyRefs: { task: taskRef } },
			{ timestamp: 't1', type: 'ask_human', seq: 1, payload: { id: 'q1', callId: 'ask:1', parentCallId: 'role:root-0-1' }, bodyRefs: { question: questionRef, context: contextRef } },
			{ timestamp: 't2', type: 'plan_modification', seq: 2, payload: { target: 'root-0-1' }, bodyRefs: { message: messageRef } },
			{ timestamp: 't3', type: 'tool_call', seq: 3, payload: { role: 'root', roleId: 'root-0-1', tool: 'read_file', callId: 'tool:1', parentCallId: 'role:root-0-1' }, bodyRefs: { arguments: argsRef } },
			{ timestamp: 't4', type: 'llm_call', seq: 4, payload: { role: 'root', roleId: 'root-0-1' }, bodyRefs: { sent: sentRef } },
		]
		const calls: string[] = []
		const snapshotOverrides = new Map<string, RunSnapshotRaw>([[runId, {
			metaText: JSON.stringify({ runId, task: 't', status: 'running', startTime: '2026-01-01T00:00:00.000Z' }),
			logText: events.map((event) => JSON.stringify(event)).join('\n'),
		}]])
		const { handler } = createHandlerHarness({
			snapshotOverrides,
			materializeRunLogEventForDisplay: (_runId, event) => {
				calls.push(event.type)
				if (event.type === 'role_start') return { ...event, payload: { role: 'root', roleId: 'root-0-1', callId: 'role:root-0-1', depth: 0, task: 'CONTROL TASK' } }
				if (event.type === 'ask_human') return { ...event, payload: { id: 'q1', callId: 'ask:1', parentCallId: 'role:root-0-1', question: 'CONTROL QUESTION', context: 'CONTROL CONTEXT' } }
				if (event.type === 'plan_modification') return { ...event, payload: { target: 'root-0-1', message: 'CONTROL PLAN' } }
				throw new Error(`unexpected materialization of ${event.type}`)
			},
		})
		const response = await handler(get(`/api/runs/${runId}/flow`))
		expect(response.status).toBe(200)
		expect(calls).toEqual(['role_start', 'ask_human', 'plan_modification'])
		const model = flowModelFromFrame(await response.json())
		expect(model.participants.filter((participant) => participant.kind === 'human').length).toBeGreaterThanOrEqual(2)
	})

	test('a poll succeeds when the materialization budget stops further body reads', async () => {
		const runId = 'run-v2-budget'
		const refs: Record<string, string> = {}
		for (let index = 0; index < 20; index++) refs[`field${index}`] = `sha256:${String(index).padStart(64, '0')}`
		const events = [{ timestamp: 't0', type: 'llm_call', seq: 0, payload: { role: 'root', roleId: 'root-0-1' }, bodyRefs: refs }]
		const snapshotOverrides = new Map<string, RunSnapshotRaw>([[runId, {
			metaText: JSON.stringify({ runId, task: 't', status: 'running', startTime: '2026-01-01T00:00:00.000Z' }),
			logText: events.map((event) => JSON.stringify(event)).join('\n'),
		}]])
		const reads: string[] = []
		const bodyStore = {
			size: () => 2 * 1024 * 1024,
			readWithSize: (ref: string) => {
				reads.push(ref)
				return { value: `VALUE ${ref}`, bytes: 2 * 1024 * 1024 }
			},
		}
		const budget = createMaterializationBudget(bodyStore, 3 * 1024 * 1024)
		const { handler } = createHandlerHarness({
			snapshotOverrides,
			createRunLogDisplayMaterializer: () => (event) => materializeEventWithBudget(event, budget),
		})
		const response = await handler(get(`/api/runs/${runId}/log?offset=0&limit=1`))
		expect(response.status).toBe(200)
		const body = await response.json()
		expect(reads.length).toBe(1)
		expect(body.events[0].payload.field0).toContain('VALUE')
		expect(Object.values(body.events[0].payload)).toContain(BODY_OMITTED_PLACEHOLDER)
	})

})

describe('GET /api/runs/:id/flow', () => {
	test('returns the InteractionModel envelope for a known run with the root human and entry role', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-tree/flow'))
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('application/json')
		const envelope = await response.json()
		expect(envelope.kind).toBe('snapshot')
		const model = flowModelFromFrame(envelope)
		expect(model.status).toBe('success')
		expect(model.participants.map((p: { role: string }) => p.role)).toEqual(['human', 'orchestrator', 'coder'])
		expect(model.participants[0]).toEqual({ id: 'human:root', role: 'human', kind: 'human' })
		// run-tree delegates orchestrator → coder then unwinds: two calls and two returns.
		expect(model.operations.map((o: { kind: string }) => o.kind)).toEqual(['call', 'call', 'return', 'return'])
		const firstOperation = model.operations[0]
		const secondOperation = model.operations[1]
		const coderParticipant = model.participants[2]
		if (firstOperation === undefined || secondOperation === undefined || coderParticipant === undefined) throw new Error('expected the run-tree model to carry the delegation chain')
		expect(firstOperation.source).toBe('human:root')
		expect(secondOperation.destination).toBe(coderParticipant.id)
		// A terminal run has nothing in flight.
		expect(model.operations.every((o: { lifecycle: string }) => o.lifecycle === 'settled')).toBe(true)
	})

	test('returns 404 for an unknown run id', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/never-started/flow'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('an interrupted run carries the terminal interrupted status into the flow model', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-interrupted/flow'))
		expect(response.status).toBe(200)
		const model = flowModelFromFrame(await response.json())
		expect(model.status).toBe('interrupted')
	})

	test('operations carry no details — the polled model ships identities only', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-flow-details/flow'))
		expect(response.status).toBe(200)
		const envelope = await response.json()
		const model = flowModelFromFrame(envelope)
		expect(model.operations.length).toBeGreaterThan(0)
		for (const operation of model.operations) {
			expect(operation).not.toHaveProperty('details')
		}
		// The heavy task/arguments/result bodies must not appear anywhere in the polled flow model.
		const serialized = JSON.stringify(envelope)
		expect(serialized).not.toContain('do the work')
		expect(serialized).not.toContain('README.md')
		expect(serialized).not.toContain('details')
	})

	test('?operation=<id> serves that single operation\'s details', async () => {
		const { handler } = createHandlerHarness()
		// run-flow-details: op-1 is the role call (task text), op-2 the tool call (arguments), op-3 the tool return (result), op-4 the finish return (summary).
		const callResponse = await handler(get('/api/runs/run-flow-details/flow?operation=op-1'))
		expect(callResponse.status).toBe(200)
		expect(await callResponse.json()).toEqual({ operationId: 'op-1', details: 'do the work' })
		const finishResponse = await handler(get('/api/runs/run-flow-details/flow?operation=op-4'))
		expect(await finishResponse.json()).toEqual({ operationId: 'op-4', details: 'done' })
	})

	test('?operation=<id> for an operation with no detail material resolves to details null, not a 404', async () => {
		const { handler } = createHandlerHarness()
		// run-tree's op-3 is the coder's return: a real operation whose role_finished carried no summary, so there is no detail material to format.
		const response = await handler(get('/api/runs/run-tree/flow?operation=op-3'))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ operationId: 'op-3', details: null })
	})

	test('?operation=<id> pretty-prints a tool call\'s raw arguments and serves the full result', async () => {
		const { handler } = createHandlerHarness()
		const argumentsResponse = await handler(get('/api/runs/run-flow-details/flow?operation=op-2'))
		const argumentsBody = await argumentsResponse.json()
		expect(argumentsBody.operationId).toBe('op-2')
		expect(JSON.parse(argumentsBody.details.replace(/^```json\n|\n```$/g, ''))).toEqual({ path: 'README.md' })

		const resultResponse = await handler(get('/api/runs/run-flow-details/flow?operation=op-3'))
		const resultBody = await resultResponse.json()
		expect(JSON.parse(resultBody.details.replace(/^```json\n|\n```$/g, ''))).toEqual({ kind: 'success', data: { content: '# Project' } })
	})

	test('?operation=<unknown id> returns 404', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/run-flow-details/flow?operation=op-999'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('?operation=<id> returns 404 for an unknown run id', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/runs/never-started/flow?operation=op-1'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('v2 flow detail materializes bodies while the base poll never reads them', async () => {
		const runId = 'run-v2-flow'
		const argsRef = `sha256:${'a'.repeat(64)}`
		const resultRef = `sha256:${'b'.repeat(64)}`
		const summaryRef = `sha256:${'c'.repeat(64)}`
		const bodies = new Map<string, unknown>([[argsRef, '{"path":"README.md"}'], [resultRef, { kind: 'success', data: { content: '# Project' } }], [summaryRef, 'MATERIALIZED SUMMARY']])
		const snapshotOverrides = new Map<string, RunSnapshotRaw>([[runId, {
			metaText: JSON.stringify({ runId, guildPath: 'guild', benchmarkPath: 'bench', task: 'task for v2 flow', status: 'success', startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-01T00:01:00.000Z' }),
			logText: [
				JSON.stringify({ timestamp: '2026-01-01T00:00:01.000Z', type: 'role_start', payload: { role: 'coder', roleId: 'coder:1', callId: 'role:coder:1', depth: 0, task: 'do the work' } }),
				JSON.stringify({ timestamp: '2026-01-01T00:00:02.000Z', type: 'tool_call', payload: { role: 'coder', tool: 'read_file', callId: 'tool:read_file:1', parentCallId: 'role:coder:1' }, bodyRefs: { arguments: argsRef } }),
				JSON.stringify({ timestamp: '2026-01-01T00:00:03.000Z', type: 'tool_result', payload: { role: 'coder', tool: 'read_file', callId: 'tool:read_file:1', kind: 'success' }, bodyRefs: { result: resultRef } }),
				JSON.stringify({ timestamp: '2026-01-01T00:00:04.000Z', type: 'role_finished', payload: { role: 'coder', callId: 'role:coder:1', depth: 0, status: 'success' }, bodyRefs: { summary: summaryRef } }),
			].join('\n'),
		}]])
		let materializeCalls = 0
		const { handler } = createHandlerHarness({
			snapshotOverrides,
			materializeRunLogEventForDisplay: (_runId, event) => {
				materializeCalls++
				return materializeEventForDisplay(event, (ref) => {
					if (!bodies.has(ref)) throw new Error(`missing body ${ref}`)
					return bodies.get(ref)
				})
			},
		})

		materializeCalls = 0
		const base = await handler(get(`/api/runs/${runId}/flow`))
		expect(base.status).toBe(200)
		expect(materializeCalls).toBe(0)

		const toolDetail = await (await handler(get(`/api/runs/${runId}/flow?operation=op-2`))).json()
		expect(toolDetail.details).toContain('README.md')
		const resultDetail = await (await handler(get(`/api/runs/${runId}/flow?operation=op-3`))).json()
		expect(resultDetail.details).toContain('# Project')
		const summaryDetail = await (await handler(get(`/api/runs/${runId}/flow?operation=op-4`))).json()
		expect(summaryDetail.details).toBe('MATERIALIZED SUMMARY')
	})


})

describe('GET /api/run/flow alias', () => {
	test('matches /api/runs/:id/flow for the active run', async () => {
		const { handler, submission, resolveActive } = createHandlerHarness()
		submission.submit('bootstrap task')
		const activeId = submission.activeRunId()
		expect(activeId).toBe('run-20260101-090000')

		const aliasResponse = await handler(get('/api/run/flow'))
		expect(aliasResponse.status).toBe(200)
		const byIdResponse = await handler(get(`/api/runs/${activeId}/flow`))
		expect(byIdResponse.status).toBe(200)
		expect(await aliasResponse.json()).toEqual(await byIdResponse.json())

		resolveActive()(terminalMeta('run-20260101-090000', 'bootstrap task'))
		await submission.awaitActive()
	})

	test('returns 404 no_run when no run has ever been started', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/run/flow'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'no_run' })
	})
})

describe('GET /api/demo/scenarios', () => {
	test('lists every demo fixture with id, label, frame count, and participants', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/demo/scenarios'))
		expect(response.status).toBe(200)
		const list = await response.json()
		expect(Array.isArray(list)).toBe(true)
		expect(list.length).toBeGreaterThan(0)
		const sample = list[0]
		expect(typeof sample.id).toBe('string')
		expect(typeof sample.label).toBe('string')
		expect(typeof sample.frameCount).toBe('number')
		expect(Array.isArray(sample.participants)).toBe(true)
		expect(sample.participants[0]).toEqual({ id: 'human:root', role: 'human', kind: 'human' })
		expect(list.some((entry: { id: string }) => entry.id === 'delegation-chain')).toBe(true)
	})
})

describe('GET /api/demo/flow/:scenario/:frame', () => {
	test('returns the adapter-derived InteractionModel for a frame (root human + the entry role)', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/demo/flow/single-role-completion/0'))
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toContain('application/json')
		const model = await response.json()
		expect(model.status).toBe('running')
		expect(model.participants.map((p: { role: string }) => p.role)).toEqual(['human', 'coder'])
		expect(model.participants[0]).toEqual({ id: 'human:root', role: 'human', kind: 'human' })
		const call = model.operations[0]
		expect(call.kind).toBe('call')
		expect(call.source).toBe('human:root')
		expect(call.lifecycle).toBe('in_flight')
	})

	test('a later frame reflects adapter lifecycle (the lingering tool return at the tool_result frame)', async () => {
		// tool_result is the 8th event (index 7) of the delegation-chain fixture.
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/demo/flow/delegation-chain/7'))
		const model = await response.json()
		const inFlightReturns = model.operations.filter((o: { kind: string; lifecycle: string }) => o.kind === 'return' && o.lifecycle === 'in_flight')
		expect(inFlightReturns.length).toBe(1)
	})

	test('returns 404 for an unknown scenario', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/demo/flow/no-such-scenario/0'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('returns 404 for an out-of-range frame', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/demo/flow/single-role-completion/999'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('a malformed frame index is a 404, not a crash', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/demo/flow/single-role-completion/abc'))
		expect(response.status).toBe(404)
	})

	test('a malformed percent-encoding in the path is a 404, not a crash', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/demo/flow/%/0'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('?operation=<id> resolves one frame operation\'s details (the delegation task text)', async () => {
		const { handler } = createHandlerHarness()
		// delegation-chain frame 2: the planner role_start just landed, so op-2 is its call.
		const response = await handler(get('/api/demo/flow/delegation-chain/2?operation=op-2'))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ operationId: 'op-2', details: 'Plan the approach.' })
	})

	test('?operation=<id> returns 404 for an unknown operation or scenario', async () => {
		const { handler } = createHandlerHarness()
		const unknownOperation = await handler(get('/api/demo/flow/single-role-completion/0?operation=op-9'))
		expect(unknownOperation.status).toBe(404)
		const unknownScenario = await handler(get('/api/demo/flow/no-such-scenario/0?operation=op-1'))
		expect(unknownScenario.status).toBe(404)
		const outOfRangeFrame = await handler(get('/api/demo/flow/single-role-completion/999?operation=op-1'))
		expect(outOfRangeFrame.status).toBe(404)
	})
})

describe('POST /api/runs', () => {
	test('accepts a task when no run is active and returns 201 with the run id', async () => {
		const { handler, submission, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'a new task' })))
		expect(response.status).toBe(201)
		const body = await response.json()
		expect(body.runId).toBe('run-20260101-090000')
		expect(submission.activeRunId()).toBe('run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'a new task'))
		await submission.awaitActive()
	})

	test('rejects a second submit while a run is active with 409 run_in_progress', async () => {
		const { handler, submission, resolveActive } = createHandlerHarness()
		submission.submit('first')
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'second' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_in_progress' })

		resolveActive()(terminalMeta('run-20260101-090000', 'first'))
		await submission.awaitActive()
	})

	test('rejects a submit while a run is suspended with 409 run_suspended', async () => {
		const { handler, submission } = createHandlerHarness({
			initialQueueItems: [queueItem('suspended-item', 'paused task', { status: 'suspended', runId: 'run-20260101-000500', suspendedAt: '2026-01-01T00:02:00.000Z' })],
		})
		submission.adoptSuspendedRun('run-20260101-000500')
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'second' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_suspended' })
	})

	test('rejects a submit while an operator pause holds priority with 409 run_paused', async () => {
		const { handler, submission } = createHandlerHarness()
		submission.adoptOperatorPausedRun('run-20260101-000500')
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'second' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_paused' })
	})

	test('rejects a submit whose generated id collides with an existing run directory with 409 run_id_collision', async () => {
		const { handler, submission } = createHandlerHarness({ runIdCollides: true })
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'a colliding task' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_id_collision' })
		// The collision refuses the submission outright: no run was started or tracked.
		expect(submission.activeRunId()).toBeUndefined()
	})

	test('rejects a submit while a resumed run is still active, then accepts after it settles', async () => {
		const { handler, submission, resolveResumed } = createHandlerHarness()
		submission.resume(resumeCheckpoint('run-restored'))

		const response = await handler(post('/api/runs', JSON.stringify({ task: 'second' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_in_progress' })

		resolveResumed()(terminalMeta('run-restored', 'restored task'))
		await submission.awaitActive()
		const accepted = await handler(post('/api/runs', JSON.stringify({ task: 'second' })))
		expect(accepted.status).toBe(201)
	})

	test('rejects a body missing the task field with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ notTask: 'x' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects malformed json with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', '{ not json'))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('threads a valid effort override into the dispatched run', async () => {
		const { handler, submission, lastEffort, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'careful task', effort: 'thorough' })))
		expect(response.status).toBe(201)
		// The request's effort is recorded on the enqueued item and threads into its run as the override.
		expect(lastEffort()).toBe('thorough')

		resolveActive()(terminalMeta('run-20260101-090000', 'careful task'))
		await submission.awaitActive()
	})

	test('applies the project default when effort is omitted', async () => {
		const { handler, submission, settings, lastEffort, resolveActive } = createHandlerHarness()
		settings.write({ effort: 'quick' })
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'defaulted task' })))
		expect(response.status).toBe(201)
		expect(lastEffort()).toBe('quick')

		resolveActive()(terminalMeta('run-20260101-090000', 'defaulted task'))
		await submission.awaitActive()
	})

	test('rejects an unknown effort tier with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', effort: 'copious' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects a numeric effort with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', effort: 2 })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('threads a valid logLevel override into the started run', async () => {
		const { handler, submission, lastLogLevel, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'quiet task', logLevel: 'standard' })))
		expect(response.status).toBe(201)
		expect(lastLogLevel()).toBe('standard')

		resolveActive()(terminalMeta('run-20260101-090000', 'quiet task'))
		await submission.awaitActive()
	})

	test('applies the project log-level default when logLevel is omitted', async () => {
		const { handler, submission, settings, lastLogLevel, resolveActive } = createHandlerHarness()
		settings.write({ effort: 'quick', logLevel: 'standard' })
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'defaulted task' })))
		expect(response.status).toBe(201)
		expect(lastLogLevel()).toBe('standard')

		resolveActive()(terminalMeta('run-20260101-090000', 'defaulted task'))
		await submission.awaitActive()
	})

	test('rejects an unknown logLevel with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', logLevel: 'quiet' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects a numeric logLevel with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', logLevel: 1 })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('threads a valid involvement override into the dispatched run', async () => {
		const { handler, submission, lastInvolvement, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'collaborative task', involvement: 'collaborative' })))
		expect(response.status).toBe(201)
		expect(lastInvolvement()).toBe('collaborative')

		resolveActive()(terminalMeta('run-20260101-090000', 'collaborative task'))
		await submission.awaitActive()
	})

	test('applies the project involvement default when involvement is omitted', async () => {
		const { handler, submission, settings, lastInvolvement, resolveActive } = createHandlerHarness()
		settings.write({ involvement: 'autonomous' })
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'defaulted task' })))
		expect(response.status).toBe(201)
		expect(lastInvolvement()).toBe('autonomous')

		resolveActive()(terminalMeta('run-20260101-090000', 'defaulted task'))
		await submission.awaitActive()
	})

	test('rejects an unknown involvement level with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', involvement: 'hands-off' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects a numeric involvement with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', involvement: 2 })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('accepts a valid continuesFrom and threads the scheduler-assembled continuation into the started run', async () => {
		const { handler, submission, lastContinuation, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'pick up where that left off', continuesFrom: 'run-20260101-000000' })))
		expect(response.status).toBe(201)
		// The item records the request's continuesFrom; the dispatching scheduler re-reads the prior run's terminal meta and assembles the continuation — the prior run's task and full result plus the interim briefing (whose run lines carry the ids the stale-task fast path cites).
		const continuation = lastContinuation()
		expect(continuation?.runId).toBe('run-20260101-000000')
		expect(continuation?.task).toBe('prior run task')
		expect(continuation?.summary).toBe('prior run finished cleanly')
		expect(continuation?.status).toBe('success')
		expect(continuation?.result).toEqual({ status: 'success', summary: 'prior run finished cleanly', artifacts: ['output/report.md', 'dist/app.js'] })
		expect(continuation?.error).toBeUndefined()
		expect(Array.isArray(continuation?.briefing)).toBe(true)

		resolveActive()(terminalMeta('run-20260101-090000', 'pick up where that left off'))
		await submission.awaitActive()
	})

	test('threads the prior error result and run-level error into an error continuation', async () => {
		const { handler, submission, lastContinuation, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'retry after the failure', continuesFrom: 'run-20260101-000100' })))
		expect(response.status).toBe(201)
		const continuation = lastContinuation()
		expect(continuation?.runId).toBe('run-20260101-000100')
		expect(continuation?.task).toBe('task for run-20260101-000100')
		expect(continuation?.status).toBe('error')
		expect(continuation?.result).toEqual({ status: 'error', summary: 'LLM unavailable: connection refused' })
		expect(continuation?.error).toEqual({ kind: 'llm_unavailable', message: 'connection refused' })

		resolveActive()(terminalMeta('run-20260101-090000', 'retry after the failure'))
		await submission.awaitActive()
	})

	test('threads an interrupted continuation with its status and run-level error and no result', async () => {
		const { handler, submission, lastContinuation, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'continue after the interruption', continuesFrom: 'run-20260101-000300' })))
		expect(response.status).toBe(201)
		const continuation = lastContinuation()
		expect(continuation?.runId).toBe('run-20260101-000300')
		expect(continuation?.status).toBe('interrupted')
		expect(continuation?.result).toBeUndefined()
		expect(continuation?.error).toEqual({ kind: 'interrupted', message: 'The service stopped while this run was in progress and it could not be resumed (no valid checkpoint).' })

		resolveActive()(terminalMeta('run-20260101-090000', 'continue after the interruption'))
		await submission.awaitActive()
	})

	test('accepts a continuation with an empty task, standing the prior run\u2019s task text in', async () => {
		const { handler, submission, queue, lastContinuation, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: '', continuesFrom: 'run-20260101-000000' })))
		expect(response.status).toBe(201)
		// The composed continuation uses the prior run's task either way; the queued item (and so the dispatched run's task) carries the prior task text too, since the run re-runs it.
		const continuation = lastContinuation()
		expect(continuation?.runId).toBe('run-20260101-000000')
		expect(continuation?.task).toBe('prior run task')
		expect(continuation?.summary).toBe('prior run finished cleanly')
		const items = queue.snapshot().items
		expect(items[0]?.task).toBe('prior run task')

		resolveActive()(terminalMeta('run-20260101-090000', 'prior run task'))
		await submission.awaitActive()
	})

	test('accepts a continuation with the task field absent entirely', async () => {
		const { handler, submission, lastContinuation, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ continuesFrom: 'run-20260101-000000' })))
		expect(response.status).toBe(201)
		expect(lastContinuation()?.task).toBe('prior run task')

		resolveActive()(terminalMeta('run-20260101-090000', 'prior run task'))
		await submission.awaitActive()
	})

	test('still rejects an empty task without continuesFrom with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const emptyString = await handler(post('/api/runs', JSON.stringify({ task: '' })))
		expect(emptyString.status).toBe(400)
		const missingField = await handler(post('/api/runs', JSON.stringify({})))
		expect(missingField.status).toBe(400)
		expect(await missingField.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects an empty task with an unknown continuesFrom with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: '', continuesFrom: 'run-19990101-000000' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects a present-but-non-string task even with a valid continuesFrom with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 42, continuesFrom: 'run-20260101-000000' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('threads a briefing-only continuation when continuesFrom is absent', async () => {
		const { handler, submission, lastContinuation, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'a fresh task' })))
		expect(response.status).toBe(201)
		// A first queue dispatch records no lineage: the continuation carries only the interim briefing, and meta.continuesFrom stays honest.
		const continuation = lastContinuation()
		expect(continuation?.runId).toBeUndefined()
		expect(continuation?.task).toBe('a fresh task')
		expect(Array.isArray(continuation?.briefing)).toBe(true)

		resolveActive()(terminalMeta('run-20260101-090000', 'a fresh task'))
		await submission.awaitActive()
	})

	test('rejects an unknown continuesFrom run id with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', continuesFrom: 'run-19990101-000000' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects continuing a run whose meta still says running with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', continuesFrom: 'run-active' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('rejects a malformed continuesFrom with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'x', continuesFrom: 'not-a-run-id' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('an idle submit enqueues at the head and dispatches through the scheduler within the request', async () => {
		const { handler, submission, queue, lastQueueTracked, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'a new task' })))
		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({ runId: 'run-20260101-090000' })
		// The queue store saw the item, dispatched: active with the run id, recorded log-level absent when the request carried none.
		const items = queue.snapshot().items
		expect(items.length).toBe(1)
		expect(items[0]?.status).toBe('active')
		expect(items[0]?.runId).toBe('run-20260101-090000')
		expect(items[0]?.logLevel).toBeUndefined()
		expect(items[0]?.continuesFrom).toBeUndefined()
		// The dispatch marks the run queue-tracked — the bit that activates pre-write parking.
		expect(lastQueueTracked()).toBe(true)
		expect(submission.activeRunId()).toBe('run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'a new task'))
		await submission.awaitActive()
	})

	test('the HTTP path keeps the crash-safe ordering: the dispatching marker is written before submitRun, then the runId is filled', async () => {
		const { handler, submission, queue, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'a new task' })))
		expect(response.status).toBe(201)
		// The fake store records its writes and the submit port records the submit, so this is the exact call order: head enqueue, dispatching marker, submitRun, accepted dispatch.
		expect(queue.events).toEqual(['queue.write', 'queue.write', 'submitRun', 'queue.write'])
		const written = queue.writes.map((text) => parseQueueText(text))
		const marker = written[1]?.items[0]
		expect(marker?.status).toBe('active')
		expect(marker?.runId).toBeUndefined()
		expect(written[2]?.items[0]?.runId).toBe('run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'a new task'))
		await submission.awaitActive()
	})

	test('a boot-equivalent tick keeps the same ordering: marker write before submitRun, then the runId fill', async () => {
		const { taskQueue, submission, queue, resolveActive } = createHandlerHarness({ initialQueueItems: [queueItem('seed', 'boot task')] })
		await taskQueue.tick()
		expect(queue.events).toEqual(['queue.write', 'submitRun', 'queue.write'])
		const written = queue.writes.map((text) => parseQueueText(text))
		expect(written[0]?.items[0]?.status).toBe('active')
		expect(written[0]?.items[0]?.runId).toBeUndefined()
		expect(written[1]?.items[0]?.runId).toBe('run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'boot task'))
		await submission.awaitActive()
	})

	test('the request logLevel, continuesFrom, effort, and involvement are recorded on the enqueued item', async () => {
		const { handler, submission, queue, resolveActive } = createHandlerHarness()
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'quiet continuation', logLevel: 'standard', continuesFrom: 'run-20260101-000000', effort: 'thorough', involvement: 'collaborative' })))
		expect(response.status).toBe(201)
		const items = queue.snapshot().items
		expect(items[0]?.logLevel).toBe('standard')
		expect(items[0]?.continuesFrom).toBe('run-20260101-000000')
		expect(items[0]?.effort).toBe('thorough')
		expect(items[0]?.involvement).toBe('collaborative')

		resolveActive()(terminalMeta('run-20260101-090000', 'quiet continuation'))
		await submission.awaitActive()
	})

	test('a submit while a run is in flight returns 409 and enqueues nothing', async () => {
		const { handler, submission, queue, resolveActive } = createHandlerHarness()
		const started = await handler(post('/api/runs', JSON.stringify({ task: 'first' })))
		expect(started.status).toBe(201)
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'second' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_in_progress' })
		// Checked before enqueueing: the busy service's queue is untouched.
		expect(queue.snapshot().items.length).toBe(1)

		resolveActive()(terminalMeta('run-20260101-090000', 'first'))
		await submission.awaitActive()
	})

	test('a collision that survives the scheduler retries surfaces as 409 and removes the created head item', async () => {
		const { handler, queue } = createHandlerHarness({ runIdCollides: true })
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'a colliding task' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_id_collision' })
		// The just-created head item is removed so the caller's resubmit behaves exactly as it does today.
		expect(queue.snapshot().items).toEqual([])
	})

	test('settling the active run maps its item and dispatches the next waiting one', async () => {
		const { handler, submission, queue, resolveActive } = createHandlerHarness({ initialQueueItems: [queueItem('seeded', 'the queued follow-up')] })
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'first task' })))
		expect(response.status).toBe(201)
		resolveActive()(terminalMeta('run-20260101-090000', 'first task'))
		await submission.awaitActive()
		// The settlement hook mapped the first item done and the tick dispatched the seeded item, whose run now holds the slot.
		const items = queue.snapshot().items
		expect(items[0]?.status).toBe('done')
		expect(items[0]?.runId).toBe('run-20260101-090000')
		expect(items[1]?.status).toBe('active')
		expect(items[1]?.runId).toBe('run-20260101-090001')
		expect(submission.activeRunId()).toBe('run-20260101-090001')

		resolveActive()(terminalMeta('run-20260101-090001', 'the queued follow-up'))
		await submission.awaitActive()
	})
})

describe('/api/queue', () => {
	test('GET returns the ordered item list with statuses, head first', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [
			queueItem('w1', 'first waiting'),
			queueItem('n1', 'needs answer', { status: 'needs_input', question: 'which database?', context: 'the schema in docs/schema.md', assistantFallback: 'I was checking the migration setup.', runId: 'run-20260101-000000', continuesFrom: 'run-20260101-000000' }),
			queueItem('w2', 'second waiting'),
		] })
		const response = await handler(get('/api/queue'))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual([
			{ id: 'w1', task: 'first waiting', status: 'waiting', queuedAt: '2026-01-01T00:00:00.000Z' },
			{ id: 'n1', task: 'needs answer', status: 'needs_input', queuedAt: '2026-01-01T00:00:00.000Z', question: 'which database?', context: 'the schema in docs/schema.md', assistantFallback: 'I was checking the migration setup.', runId: 'run-20260101-000000', continuesFrom: 'run-20260101-000000' },
			{ id: 'w2', task: 'second waiting', status: 'waiting', queuedAt: '2026-01-01T00:00:00.000Z' },
		])
	})

	test('GET projects an operator pause from the run meta onto a suspended item and leaves provider suspensions without one', async () => {
		const operatorRunId = 'run-20260101-000500'
		const providerRunId = 'run-20260101-000501'
		const pause = { message: 'The operator paused this run.', pausedAt: '2026-01-01T00:02:00.000Z' }
		const { handler } = createHandlerHarness({
			initialQueueItems: [
				queueItem('operator', 'paused task', { status: 'suspended', runId: operatorRunId, suspendedAt: pause.pausedAt }),
				queueItem('provider', 'suspended task', { status: 'suspended', runId: providerRunId, suspendedAt: '2026-01-01T00:03:00.000Z' }),
			],
			initialMetas: new Map([
				[operatorRunId, JSON.stringify({ runId: operatorRunId, task: 'paused task', status: 'suspended', startTime: '2026-01-01T00:00:00.000Z', pause })],
				[providerRunId, JSON.stringify({ runId: providerRunId, task: 'suspended task', status: 'suspended', startTime: '2026-01-01T00:00:00.000Z', suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up.', suspendedAt: '2026-01-01T00:03:00.000Z' } })],
			]),
		})

		const items: unknown = await (await handler(get('/api/queue'))).json()
		if (!Array.isArray(items)) throw new Error('expected a queue array')
		const operator = items.find((item) => isObject(item) && item['id'] === 'operator')
		const provider = items.find((item) => isObject(item) && item['id'] === 'provider')
		expect(isObject(operator) ? operator['pause'] : undefined).toEqual(pause)
		expect(isObject(provider) ? provider['pause'] : undefined).toBeUndefined()
	})

	test('POST enqueues at the tail with 201 and the created item, and the tick dispatches an idle system', async () => {
		const { handler, submission, queue, resolveActive } = createHandlerHarness({ initialQueueItems: [queueItem('ahead', 'already waiting')] })
		const response = await handler(post('/api/queue', JSON.stringify({ task: 'a queued task', effort: 'quick', involvement: 'autonomous' })))
		expect(response.status).toBe(201)
		const created = await response.json()
		expect(created.task).toBe('a queued task')
		expect(created.effort).toBe('quick')
		expect(created.involvement).toBe('autonomous')
		expect(created.status).toBe('waiting')
		// The new item is behind the already-waiting one (always tail), and the tick dispatched the head — never a 409.
		const items = queue.snapshot().items
		expect(items.map((item) => item.id)).toEqual(['ahead', created.id])
		expect(items[0]?.status).toBe('active')
		expect(items[0]?.runId).toBe('run-20260101-090000')
		expect(submission.activeRunId()).toBe('run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'already waiting'))
		await submission.awaitActive()
	})

	test('POST rejects malformed bodies with 400 invalid_body', async () => {
		const { handler, queue } = createHandlerHarness()
		for (const body of ['{ not json', '"a string"', '{}', { task: '' }, { task: 3 }, { task: 'x', effort: 'copious' }, { task: 'x', effort: 2 }, { task: 'x', involvement: 'copious' }, { task: 'x', involvement: 2 }]) {
			const raw = typeof body === 'string' ? body : JSON.stringify(body)
			const response = await handler(post('/api/queue', raw))
			expect(response.status).toBe(400)
			expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
		}
		expect(queue.snapshot().items).toEqual([])
	})

	test('PATCH edits the task, effort, and involvement of a waiting item', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [queueItem('w1', 'original text')] })
		const response = await handler(patch('/api/queue/w1', JSON.stringify({ task: 'edited text', effort: 'thorough', involvement: 'collaborative' })))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.task).toBe('edited text')
		expect(item.effort).toBe('thorough')
		expect(item.involvement).toBe('collaborative')
	})

	test('PATCH moves a waiting item to a clamped 0-based position in the waiting list', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [queueItem('w1'), queueItem('w2'), queueItem('w3'), queueItem('d1', 'done task', { status: 'done', settledAt: '2026-01-01T00:01:00.000Z' })], canDispatch: () => false })
		const toFront = await handler(patch('/api/queue/w3', JSON.stringify({ position: 0 })))
		expect(toFront.status).toBe(200)
		const moved = await handler(get('/api/queue'))
		expect((await moved.json()).map((item: { id: string }) => item.id)).toEqual(['w3', 'w1', 'w2', 'd1'])

		const outOfRange = await handler(patch('/api/queue/w3', JSON.stringify({ position: 99 })))
		expect(outOfRange.status).toBe(200)
		const clamped = await handler(get('/api/queue'))
		// Clamped into the waiting list's end; the non-waiting item keeps its file position.
		expect((await clamped.json()).map((item: { id: string }) => item.id)).toEqual(['w1', 'w2', 'w3', 'd1'])
	})

	test('PATCH applies an edit and a reorder as one queue-module write, and an empty patch writes nothing', async () => {
		const { handler, queue } = createHandlerHarness({ initialQueueItems: [queueItem('w1', 'original text'), queueItem('w2')], canDispatch: () => false })
		const edited = await handler(patch('/api/queue/w2', JSON.stringify({ task: 'edited text', position: 0 })))
		expect(edited.status).toBe(200)
		expect(queue.writes.length).toBe(1)
		expect(queue.snapshot().items.map((item) => `${item.id}:${item.task}`)).toEqual(['w2:edited text', 'w1:original text'])

		const empty = await handler(patch('/api/queue/w1', JSON.stringify({})))
		expect(empty.status).toBe(200)
		expect(queue.writes.length).toBe(1)
	})

	test('PATCH rejects a malformed body with 400, an unknown id with 404, and a non-waiting item with 409; an empty patch is a no-op on a waiting item', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [queueItem('w1'), queueItem('d1', 'done task', { status: 'done', settledAt: '2026-01-01T00:01:00.000Z' })] })
		const badPosition = await handler(patch('/api/queue/w1', JSON.stringify({ position: '1' })))
		expect(badPosition.status).toBe(400)
		const badTask = await handler(patch('/api/queue/w1', JSON.stringify({ task: '' })))
		expect(badTask.status).toBe(400)
		const unknown = await handler(patch('/api/queue/missing', JSON.stringify({ task: 'x' })))
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({ ok: false, error: 'not_found' })
		const settled = await handler(patch('/api/queue/d1', JSON.stringify({ task: 'x' })))
		expect(settled.status).toBe(409)
		expect(await settled.json()).toEqual({ ok: false, error: 'status_forbidden' })
		const empty = await handler(patch('/api/queue/w1', JSON.stringify({})))
		expect(empty.status).toBe(200)
		expect(await empty.json()).toEqual({ id: 'w1', task: 'fix the parser bug', status: 'waiting', queuedAt: '2026-01-01T00:00:00.000Z' })
		const emptyOnSettled = await handler(patch('/api/queue/d1', JSON.stringify({})))
		expect(emptyOnSettled.status).toBe(409)
	})

	test('DELETE cancels a waiting item; other statuses are 409 and unknown ids 404', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [queueItem('w1'), queueItem('d1', 'done task', { status: 'done', settledAt: '2026-01-01T00:01:00.000Z' })] })
		const response = await handler(del('/api/queue/w1'))
		expect(response.status).toBe(200)
		const cancelled = await response.json()
		expect(cancelled.id).toBe('w1')
		expect(cancelled.task).toBe('fix the parser bug')
		expect(cancelled.status).toBe('cancelled')
		expect(typeof cancelled.settledAt).toBe('string')

		const list = await handler(get('/api/queue'))
		// The cancelled item keeps its file position (marked, not dropped) so the UI can show the recent outcome.
		expect((await list.json()).map((item: { id: string; status: string }) => `${item.id}:${item.status}`)).toEqual(['w1:cancelled', 'd1:done'])

		const settled = await handler(del('/api/queue/d1'))
		expect(settled.status).toBe(409)
		const unknown = await handler(del('/api/queue/missing'))
		expect(unknown.status).toBe(404)
	})

	test('POST /:id/terminate cancels the parked item, interrupts its run, and removes the checkpoint', async () => {
		const runId = 'run-20260101-000500'
		const checkpoints = new Map([[runId, JSON.stringify(parkedCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'parked task',
			status: 'needs_clarification',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			result: { status: 'needs_clarification', summary: 'waiting for an answer to: which database?' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('n1', 'parked task', { status: 'needs_input', question: 'which database?', runId, continuesFrom: runId })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
		})

		const response = await harness.handler(post('/api/queue/n1/terminate'))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.id).toBe('n1')
		expect(item.status).toBe('cancelled')
		expect(item.question).toBe('which database?')
		expect(item.runId).toBeUndefined()
		expect(typeof item.settledAt).toBe('string')
		expect(harness.checkpoints.has(runId)).toBe(false)
		// Termination holds no active slot, so the item stays cancelled rather than being dispatched.
		expect(harness.queue.snapshot().items[0]?.status).toBe('cancelled')
		expect(harness.submission.activeRunId()).toBeUndefined()

		const metaText = harness.runMeta(runId)
		if (metaText === null) throw new Error('expected the terminated run meta')
		const terminatedMeta: unknown = JSON.parse(metaText)
		if (!isRunMeta(terminatedMeta)) throw new Error('expected a valid terminated run meta')
		expect(terminatedMeta.status).toBe('interrupted')
		expect(terminatedMeta.endTime).toBe('2026-01-01T00:01:00.000Z')
		expect(terminatedMeta.error).toEqual({ kind: 'interrupted', message: 'The operator terminated this run while it was waiting for an answer.' })
		const logs = harness.runLogs.get(runId) ?? []
		expect(logs.map((event) => event.type)).toEqual(['run_terminated'])
		expect(logs[0]?.timestamp).not.toBe(terminatedMeta.endTime)
		expect(logs[0]?.payload).toEqual({ reason: 'operator', message: 'Terminated by the operator while waiting for an answer.' })
	})

	test('POST /:id/terminate cancels a suspended item, interrupts its run, removes the checkpoint, and clears the priority slot', async () => {
		const runId = 'run-20260101-000500'
		const checkpoints = new Map([[runId, JSON.stringify(parkedCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'paused task',
			status: 'suspended',
			startTime: '2026-01-01T00:00:00.000Z',
			suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up and resume.', suspendedAt: '2026-01-01T00:02:00.000Z' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('s1', 'paused task', { status: 'suspended', runId, suspendedAt: '2026-01-01T00:02:00.000Z' })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
		})
		harness.submission.adoptSuspendedRun(runId)

		const response = await harness.handler(post('/api/queue/s1/terminate'))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.id).toBe('s1')
		expect(item.status).toBe('cancelled')
		expect(item.runId).toBeUndefined()
		expect(item.suspendedAt).toBeUndefined()
		expect(typeof item.settledAt).toBe('string')
		expect(harness.checkpoints.has(runId)).toBe(false)
		expect(harness.submission.pausedRunId()).toBeUndefined()

		const metaText = harness.runMeta(runId)
		if (metaText === null) throw new Error('expected the terminated run meta')
		const terminatedMeta: unknown = JSON.parse(metaText)
		if (!isRunMeta(terminatedMeta)) throw new Error('expected a valid terminated run meta')
		expect(terminatedMeta.status).toBe('interrupted')
		expect(terminatedMeta.suspension).toBeUndefined()
		expect(terminatedMeta.error).toEqual({ kind: 'interrupted', message: 'The operator terminated this suspended run.' })
	})

	test('POST /api/runs/:id/terminate terminates a suspended run even when no queue item exists', async () => {
		const runId = 'run-20260101-000500'
		const checkpoints = new Map([[runId, JSON.stringify(parkedCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'paused task',
			status: 'suspended',
			startTime: '2026-01-01T00:00:00.000Z',
			suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up and resume.', suspendedAt: '2026-01-01T00:02:00.000Z' },
		})]])
		const harness = createHandlerHarness({ initialCheckpoints: checkpoints, initialMetas: metas })
		harness.submission.adoptSuspendedRun(runId)

		const response = await harness.handler(post(`/api/runs/${runId}/terminate`))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ runId })
		expect(harness.checkpoints.has(runId)).toBe(false)
		expect(harness.submission.pausedRunId()).toBeUndefined()

		const metaText = harness.runMeta(runId)
		if (metaText === null) throw new Error('expected the terminated run meta')
		const terminatedMeta: unknown = JSON.parse(metaText)
		if (!isRunMeta(terminatedMeta)) throw new Error('expected a valid terminated run meta')
		expect(terminatedMeta.status).toBe('interrupted')
		expect(terminatedMeta.suspension).toBeUndefined()
		expect(terminatedMeta.error).toEqual({ kind: 'interrupted', message: 'The operator terminated this suspended run.' })
		const logs = harness.runLogs.get(runId) ?? []
		expect(logs.map((event) => event.type)).toEqual(['run_terminated'])
	})

	test('POST /api/runs/:id/terminate also cancels the suspended queue item when one exists', async () => {
		const runId = 'run-20260101-000500'
		const checkpoints = new Map([[runId, JSON.stringify(parkedCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'paused task',
			status: 'suspended',
			startTime: '2026-01-01T00:00:00.000Z',
			suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up and resume.', suspendedAt: '2026-01-01T00:02:00.000Z' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('s1', 'paused task', { status: 'suspended', runId, suspendedAt: '2026-01-01T00:02:00.000Z' })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
		})
		harness.submission.adoptSuspendedRun(runId)

		const response = await harness.handler(post(`/api/runs/${runId}/terminate`))
		expect(response.status).toBe(200)
		expect(harness.checkpoints.has(runId)).toBe(false)
		expect(harness.submission.pausedRunId()).toBeUndefined()
		const item = harness.queue.snapshot().items.find((entry) => entry.id === 's1')
		expect(item?.status).toBe('cancelled')
		expect(item?.runId).toBeUndefined()
		expect(item?.suspendedAt).toBeUndefined()
	})

	test('POST /api/runs/:id/terminate gates unknown, active, and non-suspended runs', async () => {
		const suspendedRunId = 'run-20260101-000500'
		const runningRunId = 'run-20260101-000501'
		const successRunId = 'run-20260101-000502'
		const parkedRunId = 'run-20260101-000503'
		const metaFor = (runId: string, status: 'suspended' | 'running' | 'success' | 'needs_clarification'): string => JSON.stringify(status === 'suspended'
			? { runId, task: 'paused task', status, startTime: '2026-01-01T00:00:00.000Z', suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up.', suspendedAt: '2026-01-01T00:02:00.000Z' } }
			: { runId, task: 'task', status, startTime: '2026-01-01T00:00:00.000Z' })
		const harness = createHandlerHarness({
			initialMetas: new Map([
				[suspendedRunId, metaFor(suspendedRunId, 'suspended')],
				[runningRunId, metaFor(runningRunId, 'running')],
				[successRunId, metaFor(successRunId, 'success')],
				[parkedRunId, metaFor(parkedRunId, 'needs_clarification')],
			]),
		})

		const unknown = await harness.handler(post('/api/runs/run-19990101-000000/terminate'))
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({ ok: false, error: 'not_found' })

		const running = await harness.handler(post(`/api/runs/${runningRunId}/terminate`))
		expect(running.status).toBe(409)
		expect(await running.json()).toEqual({ ok: false, error: 'run_in_progress' })

		for (const runId of [successRunId, parkedRunId]) {
			const notSuspended = await harness.handler(post(`/api/runs/${runId}/terminate`))
			expect(notSuspended.status).toBe(409)
			expect(await notSuspended.json()).toEqual({ ok: false, error: 'run_not_suspended' })
		}
	})

	test('POST /:id/terminate still cancels the item when the run meta is already interrupted (a retry after a crash)', async () => {
		const runId = 'run-20260101-000500'
		const checkpoints = new Map([[runId, JSON.stringify(parkedCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'parked task',
			status: 'interrupted',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			error: { kind: 'interrupted', message: 'The operator terminated this run while it was waiting for an answer.' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('n1', 'parked task', { status: 'needs_input', question: 'which database?', runId })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
		})

		const response = await harness.handler(post('/api/queue/n1/terminate'))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.status).toBe('cancelled')
		// The retry still finishes the interrupted run's idempotent checkpoint cleanup.
		expect(harness.checkpoints.has(runId)).toBe(false)
		expect(harness.queue.snapshot().items[0]?.status).toBe('cancelled')
	})

	test('POST /:id/terminate still cancels the item when the checkpoint is already missing', async () => {
		const runId = 'run-20260101-000500'
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'parked task',
			status: 'needs_clarification',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			result: { status: 'needs_clarification', summary: 'waiting for an answer to: which database?' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('n1', 'parked task', { status: 'needs_input', question: 'which database?', runId })],
			initialMetas: metas,
		})

		const response = await harness.handler(post('/api/queue/n1/terminate'))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.status).toBe('cancelled')
		const metaText = harness.runMeta(runId)
		if (metaText === null) throw new Error('expected the terminated run meta')
		const terminatedMeta: unknown = JSON.parse(metaText)
		if (!isRunMeta(terminatedMeta)) throw new Error('expected a valid terminated run meta')
		expect(terminatedMeta.status).toBe('interrupted')
	})

	test('POST /:id/terminate rejects an unknown id with 404 and a non-needs_input item with 409', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [queueItem('w1'), queueItem('n1', 'parked task', { status: 'needs_input', question: 'which?', runId: 'run-20260101-000999' }), queueItem('d1', 'done task', { status: 'done', settledAt: '2026-01-01T00:01:00.000Z' })] })
		const unknown = await handler(post('/api/queue/missing/terminate'))
		expect(unknown.status).toBe(404)
		expect(await unknown.json()).toEqual({ ok: false, error: 'not_found' })
		const waiting = await handler(post('/api/queue/w1/terminate'))
		expect(waiting.status).toBe(409)
		expect(await waiting.json()).toEqual({ ok: false, error: 'status_forbidden' })
		const done = await handler(post('/api/queue/d1/terminate'))
		expect(done.status).toBe(409)
	})

	test('POST /:id/answer on an item whose run is already interrupted returns the cancelled item, discards the answer, and does not dispatch', async () => {
		const runId = 'run-20260101-000500'
		const checkpoints = new Map([[runId, JSON.stringify(parkedCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'parked task',
			status: 'interrupted',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			error: { kind: 'interrupted', message: 'The operator terminated this run while it was waiting for an answer.' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('n1', 'parked task', { status: 'needs_input', question: 'which database?', runId, continuesFrom: runId })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
		})

		const response = await harness.handler(post('/api/queue/n1/answer', JSON.stringify({ answer: 'postgres' })))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.id).toBe('n1')
		expect(item.status).toBe('cancelled')
		expect(item.answer).toBeUndefined()
		expect(item.question).toBe('which database?')
		expect(item.runId).toBeUndefined()
		expect(harness.checkpoints.has(runId)).toBe(false)
		expect(harness.submission.activeRunId()).toBeUndefined()
		expect(harness.queue.snapshot().items[0]?.status).toBe('cancelled')
		expect(harness.queue.events).not.toContain('submitRun')
		const logs = harness.runLogs.get(runId) ?? []
		expect(logs.map((event) => event.type)).toEqual(['run_terminated'])
	})

	test('POST /:id/answer records the answer, fronts the item, and the tick dispatches it as a continuation of the parked run', async () => {
		const { handler, submission, lastContinuation, queue, resolveActive } = createHandlerHarness({
			initialQueueItems: [
				queueItem('w1', 'already waiting'),
				queueItem('n1', 'parked task', { status: 'needs_input', question: 'which database?', continuesFrom: 'run-20260101-000000', runId: 'run-20260101-000300' }),
			],
			// The parked run's meta is needs_clarification (a live park) while its checkpoint is missing, which exercises the missing-checkpoint continuation fallback rather than the terminated-run answer guard.
			initialMetas: new Map([['run-20260101-000300', JSON.stringify({ runId: 'run-20260101-000300', guildPath: 'guild', task: 'parked task', status: 'needs_clarification', startTime: '2026-01-01T00:00:00.000Z', endTime: '2026-01-01T00:01:00.000Z', result: { status: 'needs_clarification', summary: 'waiting for an answer to: which database?' } })]]),
		})
		const response = await handler(post('/api/queue/n1/answer', JSON.stringify({ answer: 'postgres' })))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.status).toBe('waiting')
		expect(item.answer).toBe('postgres')
		// The paused run's id is dropped from the waiting item; the missing-checkpoint fallback re-points the lineage at that run.
		expect(item.runId).toBeUndefined()
		// The answered item fronts the waiting list and the tick dispatched it (ahead of the earlier waiting item) as a continuation of the paused run.
		const items = queue.snapshot().items
		expect(items[0]?.id).toBe('n1')
		expect(items[0]?.status).toBe('active')
		expect(items[0]?.runId).toBe('run-20260101-090000')
		const continuation = lastContinuation()
		expect(continuation?.runId).toBe('run-20260101-000300')
		expect(continuation?.status).toBe('needs_clarification')
		expect(continuation?.result).toEqual({ status: 'needs_clarification', summary: 'waiting for an answer to: which database?' })
		expect(continuation?.error).toBeUndefined()
		expect(continuation?.briefing).toContain('Resuming from your question: which database?')
		expect(continuation?.briefing).toContain('The operator answered: postgres')
		expect(submission.activeRunId()).toBe('run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'parked task'))
		await submission.awaitActive()
	})

	test('POST /:id/answer resumes the same parked run when its frozen checkpoint names the question', async () => {
		const runId = 'run-20260101-000500'
		const checkpoints = new Map([[runId, JSON.stringify(parkedCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: 'parked task',
			status: 'needs_clarification',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:01:00.000Z',
			result: { status: 'needs_clarification', summary: 'waiting for an answer to: which database?' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('n1', 'parked task', { status: 'needs_input', question: 'which database?', runId, continuesFrom: runId })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
		})

		const response = await harness.handler(post('/api/queue/n1/answer', JSON.stringify({ answer: 'postgres' })))
		expect(response.status).toBe(200)
		const item: unknown = await response.json()
		if (typeof item !== 'object' || item === null) throw new Error('expected the answered item')
		expect(Reflect.has(item, 'resumeRunId')).toBe(false)
		expect(Reflect.has(item, 'resumeToolCallId')).toBe(false)

		expect(harness.submission.activeRunId()).toBe(runId)
		expect(harness.resumedCheckpoints().map((checkpoint) => checkpoint.runId)).toEqual([runId])
		expect(harness.queue.snapshot().items[0]?.status).toBe('active')
		expect(harness.queue.snapshot().items[0]?.runId).toBe(runId)

		const list = await harness.handler(get('/api/queue'))
		const body: unknown = await list.json()
		if (!Array.isArray(body)) throw new Error('expected a queue array')
		const listed = body[0]
		if (typeof listed !== 'object' || listed === null) throw new Error('expected the listed item')
		expect(Reflect.has(listed, 'resumeRunId')).toBe(false)

		harness.resolveResumed()(terminalMeta(runId, 'parked task'))
		await harness.submission.awaitActive()
	})

	test('POST /:id/answer rejects a malformed body with 400, an unknown id with 404, and a non-needs_input item with 409', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [queueItem('w1'), queueItem('d1', 'done task', { status: 'done', settledAt: '2026-01-01T00:01:00.000Z' })] })
		const malformed = await handler(post('/api/queue/w1/answer', JSON.stringify({ answer: 3 })))
		expect(malformed.status).toBe(400)
		const badJson = await handler(post('/api/queue/w1/answer', '{ not json'))
		expect(badJson.status).toBe(400)
		const unknown = await handler(post('/api/queue/missing/answer', JSON.stringify({ answer: 'x' })))
		expect(unknown.status).toBe(404)
		const waiting = await handler(post('/api/queue/w1/answer', JSON.stringify({ answer: 'x' })))
		expect(waiting.status).toBe(409)
		expect(await waiting.json()).toEqual({ ok: false, error: 'status_forbidden' })
		const done = await handler(post('/api/queue/d1/answer', JSON.stringify({ answer: 'x' })))
		expect(done.status).toBe(409)
	})

	test('POST /:id/requeue returns an error item to waiting at the tail with its lineage re-pointed, and the tick dispatches it', async () => {
		const { handler, submission, lastContinuation, queue, resolveActive } = createHandlerHarness({ initialQueueItems: [
			queueItem('e1', 'the failed task', { status: 'error', runId: 'run-20260101-000100', settledAt: '2026-01-01T00:01:00.000Z' }),
		] })
		const response = await handler(post('/api/queue/e1/requeue'))
		expect(response.status).toBe(200)
		const item = await response.json()
		expect(item.status).toBe('waiting')
		// The lineage re-points at the errored run, so the retry's continuation briefing carries the failure's outcome summary.
		expect(item.continuesFrom).toBe('run-20260101-000100')
		const items = queue.snapshot().items
		expect(items[0]?.id).toBe('e1')
		expect(items[0]?.status).toBe('active')
		const continuation = lastContinuation()
		expect(continuation?.runId).toBe('run-20260101-000100')
		expect(continuation?.task).toBe('task for run-20260101-000100')
		expect(continuation?.summary).toBe('LLM unavailable: connection refused')
		expect(continuation?.status).toBe('error')
		expect(continuation?.result).toEqual({ status: 'error', summary: 'LLM unavailable: connection refused' })
		expect(continuation?.error).toEqual({ kind: 'llm_unavailable', message: 'connection refused' })
		expect(submission.activeRunId()).toBe('run-20260101-090000')

		resolveActive()(terminalMeta('run-20260101-090000', 'the failed task'))
		await submission.awaitActive()
	})

	test('POST /:id/requeue rejects a non-error item with 409 and an unknown id with 404', async () => {
		const { handler } = createHandlerHarness({ initialQueueItems: [queueItem('w1'), queueItem('d1', 'done task', { status: 'done', settledAt: '2026-01-01T00:01:00.000Z' })] })
		const waiting = await handler(post('/api/queue/w1/requeue'))
		expect(waiting.status).toBe(409)
		expect(await waiting.json()).toEqual({ ok: false, error: 'status_forbidden' })
		const unknown = await handler(post('/api/queue/missing/requeue'))
		expect(unknown.status).toBe(404)
	})
})

describe('/api/questions and /api/answer', () => {
	test('GET /api/questions returns the pending list and POST /api/answer resolves the ask', async () => {
		const { handler, humanBackend } = createHandlerHarness()
		const askPromise = humanBackend.ask('Which framework?', { questionId: 'question-1', callId: 'tool:question-1', parentCallId: 'role:test-0-1' }, { context: 'src/index.ts' })

		const response = await handler(get('/api/questions'))
		expect(response.status).toBe(200)
		const questions = await response.json()
		expect(questions.length).toBe(1)
		expect(questions[0].question).toBe('Which framework?')
		expect(questions[0].context).toBe('src/index.ts')
		expect(typeof questions[0].id).toBe('string')

		const id = questions[0].id
		const answerResponse = await handler(post('/api/answer', JSON.stringify({ id, answer: 'react' })))
		expect(answerResponse.status).toBe(200)
		expect(await answerResponse.json()).toEqual({ ok: true })

		expect(await askPromise).toBe('react')

		const afterResponse = await handler(get('/api/questions'))
		const afterQuestions = await afterResponse.json()
		expect(afterQuestions).toEqual([])
	})

	test('GET /api/questions carries assistantFallback when present and omits it otherwise', async () => {
		const { handler, humanBackend } = createHandlerHarness()
		const fallbackAsk = humanBackend.ask('Which framework?', { questionId: 'question-fallback', callId: 'tool:question-fallback', parentCallId: 'role:test-0-1' }, { assistantFallback: 'I was comparing the two frameworks.' })
		const plainAsk = humanBackend.ask('Any preference?', { questionId: 'question-plain', callId: 'tool:question-plain', parentCallId: 'role:test-0-1' }, {})

		const response = await handler(get('/api/questions'))
		expect(response.status).toBe(200)
		const questions: unknown = await response.json()
		if (!Array.isArray(questions)) throw new Error('expected a questions array')
		const withFallback = questions.find((question) => question.id === 'question-fallback')
		const withoutFallback = questions.find((question) => question.id === 'question-plain')
		if (withFallback === undefined || withoutFallback === undefined) throw new Error('expected both pending questions')
		expect(withFallback.assistantFallback).toBe('I was comparing the two frameworks.')
		expect(withFallback).not.toHaveProperty('context')
		expect(withoutFallback).not.toHaveProperty('assistantFallback')

		await handler(post('/api/answer', JSON.stringify({ id: 'question-fallback', answer: 'react' })))
		await handler(post('/api/answer', JSON.stringify({ id: 'question-plain', answer: 'none' })))
		expect(await fallbackAsk).toBe('react')
		expect(await plainAsk).toBe('none')
	})

	test('POST /api/answer for an unknown id returns 404 not_found', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/answer', JSON.stringify({ id: 'does-not-exist', answer: 'whatever' })))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('POST /api/answer with malformed json returns 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/answer', '{ not json'))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})

	test('POST /api/answer with a missing id returns 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/answer', JSON.stringify({ answer: 'no id' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})
})

describe('startup resume', () => {
	test('a resumed run takes the active slot under its original run id and is served by the alias', async () => {
		const { handler, submission, resolveResumed, resumedCheckpoints } = createHandlerHarness()
		const checkpoint = resumeCheckpoint('run-restored')
		submission.resume(checkpoint)

		expect(submission.activeRunId()).toBe('run-restored')
		expect(resumedCheckpoints()).toEqual([checkpoint])
		const response = await handler(get('/api/run'))
		expect(response.status).toBe(200)
		const view = await response.json()
		expect(view.runId).toBe('run-restored')

		resolveResumed()(terminalMeta('run-restored', 'restored task'))
		await submission.awaitActive()
		expect(submission.activeRunId()).toBeUndefined()
	})
})

describe('POST /api/runs/:id/interrupt', () => {
	test('an inquiry for the active run is accepted with 202 and queued for the engine', async () => {
		const { handler, submission, interruptChannel } = createHandlerHarness()
		const queue = createInterruptQueue()
		interruptChannel.bindQueue(queue)
		const submitted = submission.submit('a task')
		if (!submitted.ok) throw new Error('submit failed')

		const response = await handler(post(`/api/runs/${submitted.runId}/interrupt`, JSON.stringify({ kind: 'inquiry', message: 'how is it going?' })))
		expect(response.status).toBe(202)
		expect(await response.json()).toEqual({ ok: true })
		expect(queue.drain()).toEqual({ kind: 'inquiry', message: 'how is it going?' })
	})

	test('an interrupt for a non-active or unknown run is rejected with 409', async () => {
		const { handler, submission, interruptChannel } = createHandlerHarness()
		interruptChannel.bindQueue(createInterruptQueue())
		const submitted = submission.submit('a task')
		if (!submitted.ok) throw new Error('submit failed')

		const stale = await handler(post('/api/runs/some-other-run/interrupt', JSON.stringify({ kind: 'inquiry', message: 'hello?' })))
		expect(stale.status).toBe(409)
		expect(await stale.json()).toEqual({ ok: false, error: 'run_not_active' })
	})

	test('an interrupt with no active run at all is rejected with 409', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs/anything/interrupt', JSON.stringify({ kind: 'plan_modification', message: 'change course' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_not_active' })
	})

	test('an interrupt with a bad kind or empty message is rejected with 400', async () => {
		const { handler, submission, interruptChannel } = createHandlerHarness()
		interruptChannel.bindQueue(createInterruptQueue())
		const submitted = submission.submit('a task')
		if (!submitted.ok) throw new Error('submit failed')

		const badKind = await handler(post(`/api/runs/${submitted.runId}/interrupt`, JSON.stringify({ kind: 'explode', message: 'boom' })))
		expect(badKind.status).toBe(400)
		const emptyMessage = await handler(post(`/api/runs/${submitted.runId}/interrupt`, JSON.stringify({ kind: 'inquiry', message: '' })))
		expect(emptyMessage.status).toBe(400)
	})

	test('GET /api/runs/:id exposes whether an interrupt is pending for the active run only', async () => {
		const { handler, submission, interruptChannel, resolveActive } = createHandlerHarness()
		interruptChannel.bindQueue(createInterruptQueue())
		const submitted = submission.submit('a task')
		if (!submitted.ok) throw new Error('submit failed')

		const before = await handler(get(`/api/runs/${submitted.runId}`))
		expect(before.status).toBe(200)
		expect((await before.json()).interruptPending).toBe(false)

		interruptChannel.submit({ kind: 'inquiry', message: 'ping' })
		const after = await handler(get(`/api/runs/${submitted.runId}`))
		expect(after.status).toBe(200)
		expect((await after.json()).interruptPending).toBe(true)

		// The pending interrupt belongs to the active run: a terminal run viewed while it is still queued must report false, not inherit the channel's state.
		const terminal = await handler(get('/api/runs/run-1'))
		expect(terminal.status).toBe(200)
		expect((await terminal.json()).interruptPending).toBe(false)

		resolveActive()(terminalMeta('run-20260101-090000', 'a task'))
		await submission.awaitActive()
	})

	test('a malformed percent-encoding in the path is a 404, not a crash', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post('/api/runs/%/interrupt', JSON.stringify({ kind: 'inquiry', message: 'hello?' })))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})
})

describe('POST /api/runs/:id/resume', () => {
	const RESUMABLE_RUN = 'run-20260101-000100'
	const NOTE = 'The operator resumed this run after a failure. Message from the operator: the endpoint is back; carry on'

	function resumeHarness(initialQueueItems: QueueItemView[] = []): ReturnType<typeof createHandlerHarness> {
		const checkpoints = new Map([[RESUMABLE_RUN, JSON.stringify(resumeCheckpoint(RESUMABLE_RUN))]])
		return createHandlerHarness({ initialQueueItems, initialCheckpoints: checkpoints })
	}

	test('a happy resume returns 201 with the same run id, occupies the slot, threads the framed note, and re-activates the settled item', async () => {
		const erroredItem = queueItem('item-resume', 'task for run-20260101-000100', { status: 'error', runId: RESUMABLE_RUN, settledAt: '2026-01-01T00:02:00.000Z', resultSummary: 'LLM unavailable: connection refused', error: 'connection refused' })
		const harness = resumeHarness([erroredItem])

		const response = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`, JSON.stringify({ note: 'the endpoint is back; carry on' })))

		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({ runId: RESUMABLE_RUN })
		expect(harness.submission.activeRunId()).toBe(RESUMABLE_RUN)
		expect(harness.resumedCheckpoints()[0]?.runId).toBe(RESUMABLE_RUN)
		expect(harness.resumedNotes()).toEqual([NOTE])
		const item = harness.queue.snapshot().items.find((entry) => entry.id === 'item-resume')
		expect(item?.status).toBe('active')
		expect(item?.runId).toBe(RESUMABLE_RUN)
		expect(item?.error).toBeUndefined()
		expect(item?.settledAt).toBeUndefined()

		harness.resolveResumed()(terminalMeta(RESUMABLE_RUN, `task for ${RESUMABLE_RUN}`))
		await harness.submission.awaitActive()
	})

	test('a suspended run resumes through the same endpoint, clearing the priority and re-activating its item', async () => {
		const checkpoints = new Map([[RESUMABLE_RUN, JSON.stringify(resumeCheckpoint(RESUMABLE_RUN))]])
		const metas = new Map([[RESUMABLE_RUN, JSON.stringify({
			runId: RESUMABLE_RUN,
			guildPath: 'guild',
			task: `task for ${RESUMABLE_RUN}`,
			status: 'suspended',
			startTime: '2026-01-01T00:00:00.000Z',
			suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up and resume.', suspendedAt: '2026-01-01T00:02:00.000Z' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('item-suspended', `task for ${RESUMABLE_RUN}`, { status: 'suspended', runId: RESUMABLE_RUN, suspendedAt: '2026-01-01T00:02:00.000Z' })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
		})
		harness.submission.adoptSuspendedRun(RESUMABLE_RUN)

		const response = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`, JSON.stringify({ note: 'credit is back' })))

		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({ runId: RESUMABLE_RUN })
		expect(harness.submission.activeRunId()).toBe(RESUMABLE_RUN)
		expect(harness.submission.pausedRunId()).toBeUndefined()
		expect(harness.resumedNotes()).toEqual(['The operator resumed this suspended run. Message from the operator: credit is back'])
		const item = harness.queue.snapshot().items.find((entry) => entry.id === 'item-suspended')
		expect(item?.status).toBe('active')
		expect(item?.runId).toBe(RESUMABLE_RUN)
		expect(item?.suspendedAt).toBeUndefined()

		harness.resolveResumed()(terminalMeta(RESUMABLE_RUN, `task for ${RESUMABLE_RUN}`))
		await harness.submission.awaitActive()
		expect(harness.queue.snapshot().items.find((entry) => entry.id === 'item-suspended')?.status).toBe('done')
	})

	test('an operator-pause resume whose marker cannot be cleared returns a safe 500 and does not start the run', async () => {
		const checkpoints = new Map([[RESUMABLE_RUN, JSON.stringify(resumeCheckpoint(RESUMABLE_RUN))]])
		const metas = new Map([[RESUMABLE_RUN, JSON.stringify({
			runId: RESUMABLE_RUN,
			guildPath: 'guild',
			task: `task for ${RESUMABLE_RUN}`,
			status: 'suspended',
			startTime: '2026-01-01T00:00:00.000Z',
			pause: { message: 'The operator paused this run.', pausedAt: '2026-01-01T00:02:00.000Z' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('item-paused', `task for ${RESUMABLE_RUN}`, { status: 'suspended', runId: RESUMABLE_RUN, suspendedAt: '2026-01-01T00:02:00.000Z' })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
			deletePauseRequest: () => false,
		})
		harness.submission.adoptOperatorPausedRun(RESUMABLE_RUN)

		const response = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`))
		const body: unknown = await response.json()

		expect(response.status).toBe(500)
		expect(body).toMatchObject({ ok: false, error: 'pause_intent_clear_failed' })
		expect(JSON.stringify(body)).not.toContain(RESUMABLE_RUN)
		expect(harness.submission.activeRunId()).toBeUndefined()
		expect(harness.submission.pausedRunId()).toBe(RESUMABLE_RUN)
		expect(harness.queue.snapshot().items.find((entry) => entry.id === 'item-paused')?.status).toBe('suspended')
	})

	test('an error resume whose marker cannot be cleared returns a safe 500 and does not start the run', async () => {
		const errorMeta: RunMeta = {
			runId: RESUMABLE_RUN,
			guildPath: 'guild',
			task: `task for ${RESUMABLE_RUN}`,
			status: 'error',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:02:00.000Z',
			result: { status: 'error', summary: 'failed' },
			error: { kind: 'llm_unavailable', message: 'failed' },
		}
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('item-error', `task for ${RESUMABLE_RUN}`, { status: 'error', runId: RESUMABLE_RUN, settledAt: '2026-01-01T00:02:00.000Z' })],
			initialCheckpoints: new Map([[RESUMABLE_RUN, JSON.stringify(resumeCheckpoint(RESUMABLE_RUN))]]),
			initialMetas: new Map([[RESUMABLE_RUN, JSON.stringify(errorMeta)]]),
			deletePauseRequest: () => false,
		})

		const response = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`))
		const body: unknown = await response.json()

		expect(response.status).toBe(500)
		expect(body).toMatchObject({ ok: false, error: 'pause_intent_clear_failed' })
		expect(JSON.stringify(body)).not.toContain(RESUMABLE_RUN)
		expect(harness.submission.activeRunId()).toBeUndefined()
		expect(harness.queue.snapshot().items.find((entry) => entry.id === 'item-error')?.status).toBe('error')
	})

	test('a suspended resume whose checkpoint is missing terminalizes the run, releases the pause, and cancels its item', async () => {
		const runId = RESUMABLE_RUN
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: `task for ${runId}`,
			status: 'suspended',
			startTime: '2026-01-01T00:00:00.000Z',
			suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up and resume.', suspendedAt: '2026-01-01T00:02:00.000Z' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('item-suspended', `task for ${runId}`, { status: 'suspended', runId, suspendedAt: '2026-01-01T00:02:00.000Z' })],
			initialMetas: metas,
		})
		harness.submission.adoptSuspendedRun(runId)

		const response = await harness.handler(post(`/api/runs/${runId}/resume`))
		expect(response.status).toBe(409)
		expect((await response.json()).error).toBe('checkpoint_missing')
		expect(harness.submission.pausedRunId()).toBeUndefined()
		expect(harness.queue.snapshot().items.find((entry) => entry.id === 'item-suspended')?.status).toBe('cancelled')
		const metaText = harness.runMeta(runId)
		if (metaText === null) throw new Error('expected the interrupted run meta')
		const parsedMeta: unknown = JSON.parse(metaText)
		if (!isRunMeta(parsedMeta)) throw new Error('expected a valid interrupted run meta')
		expect(parsedMeta.status).toBe('interrupted')
		expect(parsedMeta.error?.message).toContain('checkpoint is missing or corrupt')
	})

	test('a resume of an error run is a 409 run_suspended while another run holds the suspended gate', async () => {
		const erroredRunId = 'run-20260101-000200'
		const errorMeta: RunMeta = {
			runId: erroredRunId,
			guildPath: 'guild',
			task: 'error task',
			status: 'error',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:03:00.000Z',
			result: { status: 'error', summary: 'failed' },
			error: { kind: 'llm_unavailable', message: 'failed' },
		}
		const harness = createHandlerHarness({
			initialQueueItems: [
				queueItem('item-suspended', 'paused task', { status: 'suspended', runId: RESUMABLE_RUN, suspendedAt: '2026-01-01T00:02:00.000Z' }),
				queueItem('item-error', 'error task', { status: 'error', runId: erroredRunId, settledAt: '2026-01-01T00:03:00.000Z' }),
			],
			initialCheckpoints: new Map([
				[RESUMABLE_RUN, JSON.stringify(resumeCheckpoint(RESUMABLE_RUN))],
				[erroredRunId, JSON.stringify(resumeCheckpoint(erroredRunId))],
			]),
			initialMetas: new Map([
				[RESUMABLE_RUN, JSON.stringify({
					runId: RESUMABLE_RUN,
					guildPath: 'guild',
					task: 'paused task',
					status: 'suspended',
					startTime: '2026-01-01T00:00:00.000Z',
					suspension: { category: 'billing', resumePolicy: 'operator', message: 'Top up.', suspendedAt: '2026-01-01T00:02:00.000Z' },
				})],
				[erroredRunId, JSON.stringify(errorMeta)],
			]),
		})
		harness.submission.adoptSuspendedRun(RESUMABLE_RUN)

		const response = await harness.handler(post(`/api/runs/${erroredRunId}/resume`))

		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_suspended' })
		expect(harness.submission.activeRunId()).toBeUndefined()
		expect(harness.submission.pausedRunId()).toBe(RESUMABLE_RUN)
		expect(harness.queue.snapshot().items.find((entry) => entry.id === 'item-error')?.status).toBe('error')
	})

	test('the resumed run view flips to running and the pre-resume view advertises resumable', async () => {
		const harness = resumeHarness()

		const before = await harness.handler(get(`/api/runs/${RESUMABLE_RUN}`))
		expect(before.status).toBe(200)
		const beforeView = await before.json()
		expect(beforeView.status).toBe('error')
		expect(beforeView.resumable).toBe(true)

		await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`))
		const after = await harness.handler(get(`/api/runs/${RESUMABLE_RUN}`))
		expect(after.status).toBe(200)
		const afterView = await after.json()
		expect(afterView.status).toBe('running')
		expect(afterView.resumable).toBe(false)

		harness.resolveResumed()(terminalMeta(RESUMABLE_RUN, `task for ${RESUMABLE_RUN}`))
		await harness.submission.awaitActive()
	})

	test('an absent, null, or empty note resumes with no note injected', async () => {
		for (const body of [undefined, 'null', '{}', JSON.stringify({ note: null }), JSON.stringify({ note: '' })]) {
			const harness = resumeHarness()
			const response = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`, body))
			expect(response.status).toBe(201)
			expect(await response.json()).toEqual({ runId: RESUMABLE_RUN })
			expect(harness.resumedNotes()).toEqual([undefined])
			harness.resolveResumed()(terminalMeta(RESUMABLE_RUN, `task for ${RESUMABLE_RUN}`))
			await harness.submission.awaitActive()
		}
	})

	test('an unknown run id is a 404', async () => {
		const { handler } = resumeHarness()
		const response = await handler(post('/api/runs/run-19990101-000000/resume'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('a malformed run id is a 404 without reaching the readers', async () => {
		const { handler } = resumeHarness()
		const response = await handler(post('/api/runs/not-a-run-id/resume'))
		expect(response.status).toBe(404)
		expect(await response.json()).toEqual({ ok: false, error: 'not_found' })
	})

	test('a twice-errored run can be resumed again and again until it succeeds', async () => {
		const erroredItem = queueItem('item-resume', 'task for run-20260101-000100', { status: 'error', runId: RESUMABLE_RUN, settledAt: '2026-01-01T00:02:00.000Z', resultSummary: 'LLM unavailable: connection refused', error: 'connection refused' })
		const harness = resumeHarness([erroredItem])
		const errorMeta: RunMeta = {
			runId: RESUMABLE_RUN,
			guildPath: 'guild',
			task: `task for ${RESUMABLE_RUN}`,
			status: 'error',
			startTime: '2026-01-01T00:00:00.000Z',
			endTime: '2026-01-01T00:03:00.000Z',
			result: { status: 'error', summary: 'LLM unavailable: connection refused' },
			error: { kind: 'llm_unavailable', message: 'connection refused' },
		}

		// First resume: the run errors again — the item re-settles to error and the run stays resumable.
		const first = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`, JSON.stringify({ note: 'first try' })))
		expect(first.status).toBe(201)
		expect(await first.json()).toEqual({ runId: RESUMABLE_RUN })
		harness.resolveResumed()(errorMeta)
		await harness.submission.awaitActive()
		const itemAfterFirst = harness.queue.snapshot().items.find((entry) => entry.id === 'item-resume')
		expect(itemAfterFirst?.status).toBe('error')

		// Second resume: accepted against the re-written error meta, the item re-activates again, and the note is threaded again.
		const second = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`, JSON.stringify({ note: 'second try' })))
		expect(second.status).toBe(201)
		expect(await second.json()).toEqual({ runId: RESUMABLE_RUN })
		const itemAfterSecond = harness.queue.snapshot().items.find((entry) => entry.id === 'item-resume')
		expect(itemAfterSecond?.status).toBe('active')
		expect(harness.resumedCheckpoints().map((checkpoint) => checkpoint.runId)).toEqual([RESUMABLE_RUN, RESUMABLE_RUN])
		expect(harness.resumedNotes()).toEqual([
			'The operator resumed this run after a failure. Message from the operator: first try',
			'The operator resumed this run after a failure. Message from the operator: second try',
		])

		// The run finally succeeds and the item settles done.
		harness.resolveResumed()(terminalMeta(RESUMABLE_RUN, `task for ${RESUMABLE_RUN}`))
		await harness.submission.awaitActive()
		expect(harness.queue.snapshot().items.find((entry) => entry.id === 'item-resume')?.status).toBe('done')
		// The checkpoint record was never consumed by the resume path — retention is the executor's job and is pinned there.
		expect(harness.checkpoints.has(RESUMABLE_RUN)).toBe(true)
	})

	test('a meta that is neither error nor suspended is a 409 run_not_resumable', async () => {
		const { handler } = resumeHarness()
		for (const runId of ['run-20260101-000000', 'run-20260101-000300']) {
			const response = await handler(post(`/api/runs/${runId}/resume`))
			expect(response.status).toBe(409)
			expect(await response.json()).toEqual({ ok: false, error: 'run_not_resumable' })
		}
	})

	test('a missing checkpoint is a 409 pointing at the briefed-continuation alternative', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(post(`/api/runs/${RESUMABLE_RUN}/resume`))
		expect(response.status).toBe(409)
		const body = await response.json()
		expect(body.ok).toBe(false)
		expect(body.error).toBe('checkpoint_missing')
		expect(body.message).toContain('POST /api/runs')
		expect(body.message).toContain('continuesFrom')
	})

	test('a malformed note body is a 400', async () => {
		const harness = resumeHarness()
		for (const body of ['{not json', '[]', '"a string"', '5', JSON.stringify({ note: 5 })]) {
			const response = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`, body))
			expect(response.status).toBe(400)
			expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
		}
	})

	test('a resume while a run is active is a 409 run_in_progress with nothing touched', async () => {
		const erroredItem = queueItem('item-resume', 'task for run-20260101-000100', { status: 'error', runId: RESUMABLE_RUN, settledAt: '2026-01-01T00:02:00.000Z', error: 'connection refused' })
		const harness = resumeHarness([erroredItem])
		const submitted = harness.submission.submit('a fresh task')
		if (!submitted.ok) throw new Error('submit failed')

		const response = await harness.handler(post(`/api/runs/${RESUMABLE_RUN}/resume`, JSON.stringify({ note: 'too late' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'run_in_progress' })
		expect(harness.submission.activeRunId()).toBe(submitted.runId)
		// The rejection touches nothing: the item stays settled to error and no checkpoint was consumed.
		expect(harness.queue.snapshot().items.find((entry) => entry.id === 'item-resume')?.status).toBe('error')
		expect(harness.resumedCheckpoints()).toEqual([])

		harness.resolveActive()(terminalMeta(submitted.runId, 'a fresh task'))
		await harness.submission.awaitActive()
	})
})

describe('/api/settings', () => {
	test('GET /api/settings returns null defaults when nothing is set', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(get('/api/settings'))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ effort: null, involvement: null, logLevel: null })
	})

	test('GET /api/settings returns the stored defaults after a write', async () => {
		const { handler, settings } = createHandlerHarness()
		settings.write({ effort: 'thorough', involvement: 'collaborative', logLevel: 'standard' })
		const response = await handler(get('/api/settings'))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ effort: 'thorough', involvement: 'collaborative', logLevel: 'standard' })
	})

	test('PUT /api/settings persists the effort and echoes it back', async () => {
		const { handler, settings } = createHandlerHarness()
		const response = await handler(put('/api/settings', JSON.stringify({ effort: 'standard' })))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ effort: 'standard', involvement: null, logLevel: null })
		expect(settings.snapshot()).toEqual({ effort: 'standard' })

		const getResponse = await handler(get('/api/settings'))
		expect(await getResponse.json()).toEqual({ effort: 'standard', involvement: null, logLevel: null })
	})

	test('PUT /api/settings persists an optional involvement and echoes it back', async () => {
		const { handler, settings } = createHandlerHarness()
		const response = await handler(put('/api/settings', JSON.stringify({ effort: 'standard', involvement: 'autonomous' })))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ effort: 'standard', involvement: 'autonomous', logLevel: null })
		expect(settings.snapshot()).toEqual({ effort: 'standard', involvement: 'autonomous' })

		const getResponse = await handler(get('/api/settings'))
		expect(await getResponse.json()).toEqual({ effort: 'standard', involvement: 'autonomous', logLevel: null })
	})

	test('PUT /api/settings rejects an invalid involvement with 400 invalid_body', async () => {
		const { handler, settings } = createHandlerHarness()
		const response = await handler(put('/api/settings', JSON.stringify({ effort: 'standard', involvement: 'hands-off' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
		expect(settings.snapshot()).toEqual({})
	})

	test('PUT /api/settings persists an optional logLevel and echoes it back', async () => {
		const { handler, settings } = createHandlerHarness()
		const response = await handler(put('/api/settings', JSON.stringify({ effort: 'standard', logLevel: 'standard' })))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ effort: 'standard', involvement: null, logLevel: 'standard' })
		expect(settings.snapshot()).toEqual({ effort: 'standard', logLevel: 'standard' })

		const getResponse = await handler(get('/api/settings'))
		expect(await getResponse.json()).toEqual({ effort: 'standard', involvement: null, logLevel: 'standard' })
	})

	test('PUT /api/settings without logLevel clears a previously persisted one', async () => {
		const { handler, settings } = createHandlerHarness()
		settings.write({ effort: 'quick', logLevel: 'standard' })

		const response = await handler(put('/api/settings', JSON.stringify({ effort: 'quick' })))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ effort: 'quick', involvement: null, logLevel: null })
		expect(settings.snapshot()).toEqual({ effort: 'quick' })
	})

	test('PUT /api/settings without involvement clears a previously persisted one', async () => {
		const { handler, settings } = createHandlerHarness()
		settings.write({ effort: 'quick', involvement: 'collaborative' })

		const response = await handler(put('/api/settings', JSON.stringify({ effort: 'quick' })))
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ effort: 'quick', involvement: null, logLevel: null })
		expect(settings.snapshot()).toEqual({ effort: 'quick' })
	})

	test('PUT /api/settings rejects a missing effort with 400 invalid_body', async () => {
		const { handler, settings } = createHandlerHarness()
		const response = await handler(put('/api/settings', JSON.stringify({ notEffort: 1 })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
		expect(settings.snapshot()).toEqual({})
	})

	test('PUT /api/settings rejects a numeric effort with 400 invalid_body', async () => {
		const { handler, settings } = createHandlerHarness()
		const response = await handler(put('/api/settings', JSON.stringify({ effort: 3 })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
		expect(settings.snapshot()).toEqual({})
	})

	test('PUT /api/settings rejects an invalid logLevel with 400 invalid_body', async () => {
		const { handler, settings } = createHandlerHarness()
		const response = await handler(put('/api/settings', JSON.stringify({ effort: 'quick', logLevel: 'tiny' })))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
		expect(settings.snapshot()).toEqual({})
	})

	test('PUT /api/settings rejects malformed json with 400 invalid_body', async () => {
		const { handler } = createHandlerHarness()
		const response = await handler(put('/api/settings', '{ not json'))
		expect(response.status).toBe(400)
		expect(await response.json()).toEqual({ ok: false, error: 'invalid_body' })
	})
})

describe('GET /api/health', () => {
	const health: HealthView = {
		provider: {
			state: 'unavailable',
			category: 'billing',
			since: '2026-01-01T00:00:00.000Z',
			lastCheckedAt: '2026-01-01T00:01:00.000Z',
			lastSuccessAt: '2025-12-31T23:59:00.000Z',
			consecutiveFailures: 3,
			nextProbeAt: '2026-01-01T00:02:00.000Z',
		},
		suspendedRunId: 'run-20260101-000500',
		resumePolicy: 'operator',
		disposition: 'human',
		escalateAfter: null,
		escalated: false,
	}

	test('returns exactly the coarse health view', async () => {
		const { handler } = createHandlerHarness({ health })
		const response = await handler(get('/api/health'))
		expect(response.status).toBe(200)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(await response.json()).toEqual(health)
	})

	test('never exposes an endpoint, key, model, header, request, or provider body', async () => {
		const { handler } = createHandlerHarness({ health })
		const response = await handler(get('/api/health'))
		const serialized = JSON.stringify(await response.json())
		for (const secret of ['apiBase', 'apiKey', 'authorization', 'secret-key', 'llama-server', 'headers', 'requestBody', 'providerBody', 'model']) {
			expect(serialized).not.toContain(secret)
		}
	})

})

describe('provider-gated starts', () => {
	test('POST /api/runs returns provider_unavailable while the gate is unhealthy and nothing is suspended', async () => {
		const { handler, submission, queue } = createHandlerHarness({ canDispatch: () => false })
		const response = await handler(post('/api/runs', JSON.stringify({ task: 'blocked task' })))
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ ok: false, error: 'provider_unavailable' })
		expect(submission.activeRunId()).toBeUndefined()
		expect(queue.snapshot().items).toEqual([])
	})

	test('POST /api/queue still enqueues while the gate is unhealthy', async () => {
		const { handler, submission, queue } = createHandlerHarness({ canDispatch: () => false })
		const response = await handler(post('/api/queue', JSON.stringify({ task: 'queued task' })))
		expect(response.status).toBe(201)
		const items = queue.snapshot().items
		expect(items).toHaveLength(1)
		expect(items[0]?.status).toBe('waiting')
		expect(submission.activeRunId()).toBeUndefined()
	})

	test('a manual resume is allowed while the gate is unhealthy and clears the suspension binding', async () => {
		const runId = 'run-20260101-000700'
		const checkpoints = new Map([[runId, JSON.stringify(resumeCheckpoint(runId))]])
		const metas = new Map([[runId, JSON.stringify({
			runId,
			guildPath: 'guild',
			task: `task for ${runId}`,
			status: 'suspended',
			startTime: '2026-01-01T00:00:00.000Z',
			suspension: { category: 'auth', resumePolicy: 'operator', message: 'Fix the deployment and resume.', suspendedAt: '2026-01-01T00:02:00.000Z' },
		})]])
		const harness = createHandlerHarness({
			initialQueueItems: [queueItem('item-auth', `task for ${runId}`, { status: 'suspended', runId, suspendedAt: '2026-01-01T00:02:00.000Z' })],
			initialCheckpoints: checkpoints,
			initialMetas: metas,
			canDispatch: () => false,
			health: { provider: { state: 'unavailable', category: 'auth', since: '2026-01-01T00:00:00.000Z', lastCheckedAt: '2026-01-01T00:01:00.000Z', consecutiveFailures: 2 }, suspendedRunId: runId, resumePolicy: 'operator', disposition: 'human', escalateAfter: null, escalated: false },
		})
		harness.submission.adoptSuspendedRun(runId)
		const response = await harness.handler(post(`/api/runs/${runId}/resume`))
		expect(response.status).toBe(201)
		expect(await response.json()).toEqual({ runId })
		expect(harness.submission.activeRunId()).toBe(runId)
		expect(harness.submission.pausedRunId()).toBeUndefined()

		harness.resolveResumed()(terminalMeta(runId, `task for ${runId}`))
		await harness.submission.awaitActive()
	})
})

describe('provider health carried by the existing polls', () => {
	const health: HealthView = {
		provider: { state: 'degraded', category: 'transient', since: '2026-01-01T00:00:00.000Z', lastCheckedAt: '2026-01-01T00:01:00.000Z', consecutiveFailures: 1, nextProbeAt: '2026-01-01T00:02:00.000Z' },
		suspendedRunId: 'run-20260101-000500',
		resumePolicy: 'auto',
		disposition: 'recoverable',
		escalateAfter: null,
		escalated: false,
	}

	test('GET /api/runs carries the health singleton in the same entity-diff envelope', async () => {
		const { handler } = createHandlerHarness({ health })
		const envelope = await handler(get('/api/runs'))
		const result = applyRunListFrame(emptyRunListFeedState(), await envelope.json())
		expect(result.health).toEqual(health)
	})

	test('GET /api/runs/:id carries the same coarse health view without a second poll', async () => {
		const { handler } = createHandlerHarness({ health })
		const response = await handler(get('/api/runs/run-1'))
		const view = await response.json()
		expect(view.providerHealth).toEqual(health)
	})

	test('the carried health never exposes provider connection detail', async () => {
		const { handler } = createHandlerHarness({ health })
		const runList = await handler(get('/api/runs'))
		const runView = await handler(get('/api/runs/run-1'))
		const serialized = `${await runList.text()} ${await runView.text()}`
		for (const secret of ['apiBase', 'apiKey', 'authorization', 'llama-server', 'headers', 'requestBody', 'providerBody', 'model']) {
			expect(serialized).not.toContain(secret)
		}
	})
})

describe('GET /api/runs/:id/diagnostics', () => {
	const runId = 'run-20260101-000500'
	const diagnostics: RunDiagnostics = {
		runId,
		suspension: { category: 'transient', disposition: 'recoverable', resumePolicy: 'auto', escalated: false, suspendedAt: '2026-01-01T00:02:00.000Z', resumeAttempts: 2 },
		failure: { timestamp: '2026-01-01T00:02:00.000Z', role: 'coder', roleId: 'coder-1', category: 'transient', httpStatus: 503, attempts: 3, partialOutput: false, detail: 'provider body' },
		probeFailure: null,
	}

	test('returns the reader payload with no-store and never joins the polled payloads', async () => {
		const { handler } = createHandlerHarness({ readRunDiagnostics: () => diagnostics })
		const response = await handler(get(`/api/runs/${runId}/diagnostics`))
		expect(response.status).toBe(200)
		expect(response.headers.get('cache-control')).toBe('no-store')
		expect(await response.json()).toEqual(diagnostics)
		const runView = await handler(get('/api/runs/run-1'))
		expect(await runView.text()).not.toContain('diagnostics')
	})

	test('an unknown or traversal-shaped run id is a no-store 404', async () => {
		const { handler } = createHandlerHarness({ readRunDiagnostics: (requestedRunId) => requestedRunId === runId ? diagnostics : null })
		const unknown = await handler(get('/api/runs/run-20260101-999999/diagnostics'))
		expect(unknown.status).toBe(404)
		expect(unknown.headers.get('cache-control')).toBe('no-store')
		expect(await unknown.json()).toEqual({ ok: false, error: 'not_found' })
		const traversal = await handler(get('/api/runs/..%2Frun-20260101-000500/diagnostics'))
		expect(traversal.status).toBe(404)
		expect(await traversal.json()).toEqual({ ok: false, error: 'not_found' })
		const malformedPercent = await handler(get('/api/runs/%/diagnostics'))
		expect(malformedPercent.status).toBe(404)
		expect(malformedPercent.headers.get('cache-control')).toBe('no-store')
		expect(await malformedPercent.json()).toEqual({ ok: false, error: 'not_found' })
	})
})

describe('provider failure detail exposure', () => {
	test('the raw body appears in the raw log and diagnostics endpoint, but never in polled run view, flow, or task-thread payloads', async () => {
		const runId = 'run-20260101-000700'
		const raw = rawSnapshotById(runId)
		const journalStore = createThreadJournalStore({
			readThreadJournalText: () => null,
			writeThreadJournalText: () => {},
			appendThreadJournalCursor: () => {},
			readLogText: () => raw.logText,
			readLogStat: () => ({ size: Buffer.byteLength(raw.logText, 'utf8'), mtimeMs: 1 }),
			readRunMetaText: () => raw.metaText,
			materializeRunLogEvent: (_runId, event) => event,
		})
		const journalRead = journalStore.read(runId)
		const core = createTaskThreadCoreReader({
			readRunMetaTextById: (requestedRunId) => requestedRunId === runId ? raw.metaText : null,
			readThreadJournal: (requestedRunId) => requestedRunId === runId ? journalRead : null,
			readQueueItems: () => [],
		})
		const readTaskThread = createTaskThreadReader({
			readTaskThreadCore: core,
			peekSummary: () => ({ state: 'none', summary: null }),
		})
		const diagnostics: RunDiagnostics = {
			runId,
			suspension: { category: 'transient', disposition: 'recoverable', resumePolicy: 'auto', escalated: false, suspendedAt: '2026-01-01T00:02:00.000Z', resumeAttempts: 1 },
			failure: { timestamp: '2026-01-01T00:02:00.000Z', role: 'orchestrator', roleId: 'orchestrator-0-1', category: 'transient', httpStatus: 503, attempts: 3, partialOutput: false, detail: 'SECRET PROVIDER BODY' },
			probeFailure: null,
		}
		const { handler } = createHandlerHarness({ readTaskThread, readRunDiagnostics: () => diagnostics })
		const runView = await handler(get(`/api/runs/${runId}`))
		const flow = await handler(get(`/api/runs/${runId}/flow`))
		const thread = await handler(get(`/api/runs/${runId}/thread`))
		const polled = `${await runView.text()} ${await flow.text()} ${await thread.text()}`
		expect(polled).not.toContain('SECRET PROVIDER BODY')

		const diagnosticsResponse = await handler(get(`/api/runs/${runId}/diagnostics`))
		expect(await diagnosticsResponse.text()).toContain('SECRET PROVIDER BODY')
		const rawLog = await handler(get(`/api/runs/${runId}/log`))
		expect(await rawLog.text()).toContain('SECRET PROVIDER BODY')
	})
})

describe('queue yielded and write-state HTTP behavior', () => {
	const OPERATOR_PAUSE = { message: 'The operator paused this run.', pausedAt: '2026-01-01T00:02:00.000Z' }

	function operatorPausedMeta(runId: string): RunMeta {
		return { runId, guildPath: 'guild', task: 'paused task', status: 'suspended', startTime: '2026-01-01T00:00:00.000Z', pause: OPERATOR_PAUSE }
	}

	function checkpointFor(runId: string, writeCapableStarted?: true): RunCheckpoint {
		const checkpoint = resumeCheckpoint(runId)
		if (writeCapableStarted === true) checkpoint.writeCapableStarted = true
		return checkpoint
	}

	test('GET /api/queue projects yielded and the checkpoint write state for active and suspended items', async () => {
		const activeRun = 'run-20260101-000100'
		const suspendedRun = 'run-20260101-000101'
		const missingRun = 'run-20260101-000102'
		const { handler } = createHandlerHarness({
			initialQueueItems: [
				queueItem('a1', 'active task', { status: 'active', runId: activeRun }),
				queueItem('s1', 'paused task', { status: 'suspended', runId: suspendedRun, suspendedAt: OPERATOR_PAUSE.pausedAt, yielded: true }),
				queueItem('m1', 'unknown task', { status: 'suspended', runId: missingRun, suspendedAt: OPERATOR_PAUSE.pausedAt }),
			],
			initialCheckpoints: new Map([
				[activeRun, JSON.stringify(checkpointFor(activeRun, true))],
				[suspendedRun, JSON.stringify(checkpointFor(suspendedRun))],
			]),
			initialMetas: new Map([[suspendedRun, JSON.stringify(operatorPausedMeta(suspendedRun))]]),
		})

		const response = await handler(get('/api/queue'))
		const body = await response.json() as Array<Record<string, unknown>>

		expect(body[0]).toMatchObject({ id: 'a1', writeCapableStarted: true })
		expect(body[1]).toMatchObject({ id: 's1', yielded: true, writeCapableStarted: false, pause: OPERATOR_PAUSE })
		expect(body[2]).toMatchObject({ id: 'm1', writeCapableStarted: null })
	})

	test('GET /api/queue omits writeCapableStarted on waiting and done items', async () => {
		const doneRun = 'run-20260101-000103'
		const { handler } = createHandlerHarness({
			initialQueueItems: [
				queueItem('w1', 'waiting task'),
				queueItem('d1', 'done task', { status: 'done', runId: doneRun, settledAt: OPERATOR_PAUSE.pausedAt }),
			],
			initialCheckpoints: new Map([[doneRun, JSON.stringify(checkpointFor(doneRun, true))]]),
		})

		const response = await handler(get('/api/queue'))
		const body = await response.json() as Array<Record<string, unknown>>
		const [waiting, done] = body

		expect(waiting).toBeDefined()
		expect(done).toBeDefined()
		if (waiting === undefined || done === undefined) throw new Error('expected waiting and done queue items')
		expect('writeCapableStarted' in waiting).toBe(false)
		expect('writeCapableStarted' in done).toBe(false)
	})

	test('PATCH reorders an operator-paused pre-write suspended item among the waiting items', async () => {
		const runId = 'run-20260101-000110'
		const { handler } = createHandlerHarness({
			initialQueueItems: [
				queueItem('s1', 'paused task', { status: 'suspended', runId, suspendedAt: OPERATOR_PAUSE.pausedAt }),
				queueItem('w1', 'one'),
				queueItem('w2', 'two'),
			],
			initialCheckpoints: new Map([[runId, JSON.stringify(checkpointFor(runId))]]),
			initialMetas: new Map([[runId, JSON.stringify(operatorPausedMeta(runId))]]),
			canDispatch: () => false,
		})

		const response = await handler(patch('/api/queue/s1', JSON.stringify({ position: 1 })))
		expect(response.status).toBe(200)
		const queue = await handler(get('/api/queue'))
		expect((await queue.json() as Array<{ id: string }>).map((item) => item.id)).toEqual(['w1', 's1', 'w2'])
	})

	test('POST /api/queue/:id/defer moves a suspended pre-write item to the end of the run order', async () => {
		const runId = 'run-20260101-000111'
		const { handler } = createHandlerHarness({
			initialQueueItems: [
				queueItem('s1', 'paused task', { status: 'suspended', runId, suspendedAt: OPERATOR_PAUSE.pausedAt }),
				queueItem('w1', 'one'),
				queueItem('w2', 'two'),
			],
			initialCheckpoints: new Map([[runId, JSON.stringify(checkpointFor(runId))]]),
			initialMetas: new Map([[runId, JSON.stringify(operatorPausedMeta(runId))]]),
			canDispatch: () => false,
		})

		const response = await handler(post('/api/queue/s1/defer'))
		expect(response.status).toBe(200)
		expect(await response.json()).toMatchObject({ id: 's1' })
		const queue = await handler(get('/api/queue'))
		expect((await queue.json() as Array<{ id: string }>).map((item) => item.id)).toEqual(['w1', 'w2', 's1'])
	})

	test('reorder and defer refuse a post-write suspended item with 409', async () => {
		const runId = 'run-20260101-000112'
		const { handler } = createHandlerHarness({
			initialQueueItems: [
				queueItem('s1', 'paused task', { status: 'suspended', runId, suspendedAt: OPERATOR_PAUSE.pausedAt }),
				queueItem('w1', 'one'),
			],
			initialCheckpoints: new Map([[runId, JSON.stringify(checkpointFor(runId, true))]]),
			initialMetas: new Map([[runId, JSON.stringify(operatorPausedMeta(runId))]]),
			canDispatch: () => false,
		})

		const reorder = await handler(patch('/api/queue/s1', JSON.stringify({ position: 0 })))
		expect(reorder.status).toBe(409)
		expect(await reorder.json()).toEqual({ ok: false, error: 'status_forbidden' })
		const defer = await handler(post('/api/queue/s1/defer'))
		expect(defer.status).toBe(409)
		expect(await defer.json()).toEqual({ ok: false, error: 'status_forbidden' })
	})

	test('POST /api/runs/:id/resume yields a pre-write operator pause with work ahead and answers 202', async () => {
		const runId = 'run-20260101-000120'
		const { handler, submission, queue } = createHandlerHarness({
			initialQueueItems: [
				queueItem('w1', 'work ahead'),
				queueItem('s1', 'paused task', { status: 'suspended', runId, suspendedAt: OPERATOR_PAUSE.pausedAt }),
			],
			initialCheckpoints: new Map([[runId, JSON.stringify(checkpointFor(runId))]]),
			initialMetas: new Map([[runId, JSON.stringify(operatorPausedMeta(runId))]]),
			canDispatch: () => false,
		})
		submission.adoptOperatorPausedRun(runId)

		const response = await handler(post(`/api/runs/${runId}/resume`, JSON.stringify({ note: 'wait for the queue' })))

		expect(response.status).toBe(202)
		expect(await response.json()).toEqual({ ok: true, runId, queued: true })
		expect(submission.pausedRunId()).toBeUndefined()
		const item = queue.snapshot().items.find((entry) => entry.id === 's1')
		expect(item?.status).toBe('suspended')
		expect(item?.yielded).toBe(true)
		const stored = JSON.parse(queue.store.read() ?? '{}') as { items: Array<Record<string, unknown>> }
		expect(stored.items.find((entry) => entry.id === 's1')?.resumeNote).toBe('wait for the queue')
	})
})
