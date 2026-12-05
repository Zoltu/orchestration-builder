import { describe, expect, test } from 'bun:test'

import type { ContextPolicy, DeploymentConfig, ExecutorConfig, GuildConfig, LogEvent, ResolvedModelConfig, RoleDefinition, RunContinuation, RunMeta, ToolCall, ToolManifest } from './types.js'
import { isRunCheckpoint, type RunCheckpoint } from './checkpoint.ts'
import { createRunBaseTracker } from './base-state.ts'
import { EMPTY_TREE_HASH } from './git-primitives.ts'
import { resumeExecutor, runExecutor, type ExecutorDependencies } from './executor.ts'
import { createInterruptQueue } from './interrupts.ts'
import { createOperatorPauseQueue } from './operator-pause.ts'
import { createProviderAutoResumeCoordinator, createProviderRecovery } from './provider-recovery.ts'
import { createResumeSuspendedRunAutomatically, createRunSubmission } from './run-submission.ts'
import { isEscalationDue } from './suspension.ts'
import type { LlmCallResult, LlmCaller, LlmRequest } from './llm.ts'
import type { LoadedGuild } from './loader.ts'
import type { AppendLog, DeleteCheckpoint, RunDirectory, WriteCheckpoint, WriteMeta } from './persistence.ts'
import { createFakeImageStore, createFakeRoleSnapshotStore, createFakeRootSnapshots, createFixtureToolPlatform, createProviderFailure as providerFailure, stubHumanBackend, recordingHumanBackend, defined, makeScriptedRunner } from './test-fixtures.ts'

function success(toolCalls: ToolCall[], opts: { content?: string } = {}): LlmCallResult {
	return {
		kind: 'success',
		content: opts.content ?? '',
		reasoning: null,
		toolCalls,
		usage: { promptTokens: 10, completionTokens: 5 },
	}
}

class FakeLlm implements LlmCaller {
	responses: LlmCallResult[] = []
	calls = 0
	requests: LlmRequest[] = []
	async call(request: LlmRequest): Promise<LlmCallResult> {
		this.calls++
		this.requests.push(request)
		if (this.responses.length === 0) {
			throw new Error('FakeLlm ran out of responses')
		}
		const next = this.responses.shift()
		if (next === undefined) throw new Error('FakeLlm ran out of responses')
		return next
	}
}

interface FakePersistenceFns {
	appendLog: AppendLog
	createRunDirectory: RunDirectory
	writeMeta: WriteMeta
	writeCheckpoint: WriteCheckpoint
	deleteCheckpoint: DeleteCheckpoint
	state: {
		events: LogEvent[]
		meta: RunMeta | null
		metas: RunMeta[]
		checkpoints: RunCheckpoint[]
		deleteCheckpointCalls: number
		createRunDirectoryCalls: number
	}
}

function makeFakePersistence(): FakePersistenceFns {
	const events: LogEvent[] = []
	const metas: RunMeta[] = []
	const checkpoints: RunCheckpoint[] = []
	let meta: RunMeta | null = null
	let createRunDirectoryCalls = 0
	let deleteCheckpointCalls = 0
	return {
		appendLog: (event) => {
			events.push(event)
		},
		createRunDirectory: () => {
			createRunDirectoryCalls++
			return '/tmp/run'
		},
		writeMeta: (written) => {
			meta = written
			metas.push(written)
		},
		writeCheckpoint: (checkpoint) => {
			const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
			if (!isRunCheckpoint(copy)) throw new Error('runExecutor wrote a checkpoint the guard rejects')
			checkpoints.push(copy)
		},
		deleteCheckpoint: () => {
			deleteCheckpointCalls++
		},
		state: {
			get events() {
				return events
			},
			get meta() {
				return meta
			},
			get metas() {
				return metas
			},
			get checkpoints() {
				return checkpoints
			},
			get deleteCheckpointCalls() {
				return deleteCheckpointCalls
			},
			get createRunDirectoryCalls() {
				return createRunDirectoryCalls
			},
		},
	}
}

const baseExecutor: ExecutorConfig = {
	maxAgentDepth: 8,
	defaultToolTimeoutSeconds: 30,
	maxCompactionAttempts: 5,
}

const baseModel: ResolvedModelConfig = {
	name: 'm',
	apiBase: 'http://x',
	contextWindow: 32768,
	supportsImageInput: false,
	generation: {},
}

const baseContextPolicy: ContextPolicy = { maxToolOutputChars: 4000 }

const finishManifest: ToolManifest = {
	name: 'finish',
	description: 'Finish the current role.',
	parameters: {
		type: 'object',
		required: ['status', 'summary'],
		properties: {
			status: { type: 'string' },
			summary: { type: 'string' },
		},
	},
}

function buildLoadedGuild(roles: Record<string, RoleDefinition>, entryRole: string): LoadedGuild {
	const config: GuildConfig = {
		entryRole,
		roles,
		tools: ['guild/tools/finish.json'],
	}
	const deployment: DeploymentConfig = {
		model: baseModel,
		executor: baseExecutor,
		contextPolicy: baseContextPolicy,
	}
	const prompts: Record<string, string> = {}
	for (const name of Object.keys(roles)) {
		prompts[name] = `prompt for ${name}`
	}
	const tools: Record<string, ToolManifest> = { finish: finishManifest }
	return { config, deployment, prompts, tools }
}

const askHumanManifest: ToolManifest = {
	name: 'ask_human',
	description: 'Ask a human a question.',
	parameters: { type: 'object', required: ['question'], properties: { question: { type: 'string' } } },
}

function buildParkGuild(): LoadedGuild {
	const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['ask_human', 'finish'] } }, 'main')
	return { ...guild, tools: { ...guild.tools, ask_human: askHumanManifest } }
}

function askToolCall(id: string, question: string): ToolCall {
	return { id, type: 'function', function: { name: 'ask_human', arguments: JSON.stringify({ question }) } }
}

function makeDeps(llm: FakeLlm, persistence: FakePersistenceFns, loadedGuild: LoadedGuild): ExecutorDependencies {
	const baseTracker = createRunBaseTracker()
	const fakeRootSnapshots = createFakeRootSnapshots()
	return {
		llmCaller: llm,
		appendLog: persistence.appendLog,
		createRunDirectory: persistence.createRunDirectory,
		writeMeta: persistence.writeMeta,
		writeCheckpoint: persistence.writeCheckpoint,
		deleteCheckpoint: persistence.deleteCheckpoint,
		toolPlatform: createFixtureToolPlatform(),
		humanBackend: stubHumanBackend,
		imageStore: createFakeImageStore(),
		loadedGuild,
		interruptQueue: createInterruptQueue(),
		operatorPauseQueue: createOperatorPauseQueue(),
		deletePauseRequest: () => undefined,
		publishDelta: () => undefined,
		roleSnapshots: createFakeRoleSnapshotStore(),
		rootSnapshots: fakeRootSnapshots.store,
		readProjectDoc: () => ({ kind: 'unavailable', reason: 'not used in these tests' }),
		readPriorRootSnapshot: fakeRootSnapshots.readPriorRootSnapshot,
		readRunLogEvents: () => persistence.state.events,
		materializeRunLogEvent: (event) => event,
		baseTracker,
		readWorkspaceGitState: async () => ({ isRepository: false, unbornHead: false, uncommittedPaths: [] }),
	}
}


interface AutomaticResumeResult {
	first: RunMeta
	second: RunMeta
	checkpoint: RunCheckpoint
	firstDeadline: string
}

// Drives a real novel suspension through provider recovery, the automatic resume operation, the submission slot, and resumeExecutor with a scripted failed role call.
async function runAutomaticResume(runId: string, nextFailure: Extract<LlmCallResult, { kind: 'provider_failure' }>): Promise<AutomaticResumeResult> {
	const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
	const llm = new FakeLlm()
	llm.responses = [providerFailure('novel')]
	const persistence = makeFakePersistence()
	const deps = makeDeps(llm, persistence, guild)

	const first = await runExecutor(deps, { runId, guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
	const firstSuspension = defined(first.suspension, 'first suspension')
	const firstDeadline = defined(firstSuspension.escalateAfter, 'first escalation deadline')

	const latestMeta = (targetRunId: string): RunMeta | undefined => {
		for (let index = persistence.state.metas.length - 1; index >= 0; index--) {
			const meta = persistence.state.metas[index]
			if (meta !== undefined && meta.runId === targetRunId) return meta
		}
		return undefined
	}
	const latestCheckpoint = (targetRunId: string): RunCheckpoint | undefined => {
		for (let index = persistence.state.checkpoints.length - 1; index >= 0; index--) {
			const checkpoint = persistence.state.checkpoints[index]
			if (checkpoint !== undefined && checkpoint.runId === targetRunId) return checkpoint
		}
		return undefined
	}
	const readRunMetaTextById = (targetRunId: string): string | null => {
		const meta = latestMeta(targetRunId)
		return meta === undefined ? null : JSON.stringify(meta)
	}
	const readRunCheckpointTextById = (targetRunId: string): string | null => {
		const checkpoint = latestCheckpoint(targetRunId)
		return checkpoint === undefined ? null : JSON.stringify(checkpoint)
	}

	const at = firstSuspension.suspendedAt
	const recovery = createProviderRecovery({
		initialHealth: { state: 'healthy', category: 'none', since: at, lastCheckedAt: at, consecutiveFailures: 0 },
		probeProvider: async () => ({ ok: false, transport: true }),
		scheduleTimeout: () => () => undefined,
		now: () => at,
		random: () => 1,
		readRunMetaTextById,
		readRunCheckpointTextById,
	})
	recovery.noticeSuspension(first)
	const submission = createRunSubmission({
		providerSuspension: recovery,
		onRunSettled: async () => {},
		startRun: async () => {
			throw new Error('the automatic resume never starts a fresh run')
		},
		resumeRun: async (checkpoint, options) => resumeExecutor(deps, checkpoint, {
			guildPath: '/guild',
			...(options?.priorSuspension !== undefined ? { priorSuspension: options.priorSuspension } : {}),
			...(options?.freshIncident === true ? { freshIncident: true } : {}),
			...(options?.explicitResume === true ? { explicitResume: true } : {}),
			...(options?.resumeNote !== undefined ? { operatorNote: options.resumeNote } : {}),
		}),
		generateRunId: () => 'run-new',
		readProjectSettings: () => ({}),
		runDirectoryExists: () => false,
		notifyStateChanged: () => {},
	})
	const resumeAutomatically = createResumeSuspendedRunAutomatically({
		runSubmission: submission,
		readRunMetaById: readRunMetaTextById,
		readCheckpointById: readRunCheckpointTextById,
		deletePauseRequest: () => true,
		taskQueue: {
			reactivateErrorItem: () => {},
			reactivateSuspendedItem: () => {},
			discardSuspendedRun: () => {},
			hasRunnableWorkAheadOfRun: () => false,
			yieldPausedRun: () => false,
			tick: async () => {},
		},
	})
	const coordinator = createProviderAutoResumeCoordinator({
		recovery,
		resumeSuspendedRun: (suspendedRunId) => resumeAutomatically(suspendedRunId),
		onDispatch: () => {},
	})
	recovery.setAutoResumeHandler((healthyAt) => coordinator.handleHealthy(healthyAt))
	recovery.observeRoleCall({ kind: 'success', toolCalls: [] })
	llm.responses = [nextFailure]

	coordinator.handleHealthy(at)
	await submission.awaitActive()

	const second = defined(latestMeta(runId), 're-suspended meta')
	const checkpoint = defined(latestCheckpoint(runId), 're-suspended checkpoint')
	return { first, second, checkpoint, firstDeadline }
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

describe('runExecutor', () => {
	test('a provider failure writes a suspended meta and keeps the checkpoint', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [providerFailure()]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, { runId: 'r-suspended', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(meta.status).toBe('suspended')
		expect(meta.suspension?.category).toBe('billing')
		expect(meta.suspension?.resumePolicy).toBe('operator')
		expect(meta.endTime).toBeUndefined()
		expect(meta.result).toBeUndefined()
		expect(meta.error).toBeUndefined()
		expect(persistence.state.deleteCheckpointCalls).toBe(0)
		expect(persistence.state.checkpoints.length).toBeGreaterThan(0)
	})

	test('an operator pause writes a suspended meta with the pause record, keeps the checkpoint, and clears the durable marker', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'never called' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		let deletedMarkers = 0
		deps.deletePauseRequest = () => {
			deletedMarkers++
		}
		const pause = { message: 'The operator paused this run.', pausedAt: '2026-01-01T00:05:00.000Z' }
		deps.operatorPauseQueue.request(pause)

		const meta = await runExecutor(deps, { runId: 'r-paused', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(meta.status).toBe('suspended')
		expect(meta.pause).toEqual(pause)
		expect(meta.suspension).toBeUndefined()
		expect(meta.endTime).toBeUndefined()
		expect(meta.result).toBeUndefined()
		expect(meta.error).toBeUndefined()
		expect(persistence.state.deleteCheckpointCalls).toBe(0)
		expect(persistence.state.checkpoints[persistence.state.checkpoints.length - 1]?.pause).toEqual(pause)
		expect(deletedMarkers).toBe(1)
		expect(llm.calls).toBe(0)
	})

	test('a terminal settlement clears a stale durable pause intent without pausing the run', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'done' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		let deletedMarkers = 0
		deps.deletePauseRequest = () => {
			deletedMarkers++
		}

		const meta = await runExecutor(deps, { runId: 'r-stale-intent', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(meta.status).toBe('success')
		expect(meta.pause).toBeUndefined()
		expect(deletedMarkers).toBe(1)
	})

	test('resuming an operator-paused run clears the checkpoint pause, injects the pause note, and does not replay tools', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'never called' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		const pause = { message: 'The operator paused this run.', pausedAt: '2026-01-01T00:05:00.000Z' }
		deps.operatorPauseQueue.request(pause)
		await runExecutor(deps, { runId: 'r-paused-resume', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const checkpoint = defined(persistence.state.checkpoints[persistence.state.checkpoints.length - 1], 'pause checkpoint')
		expect(checkpoint.pause).toEqual(pause)

		let deletedMarkers = 0
		deps.deletePauseRequest = () => {
			deletedMarkers++
		}
		llm.responses = [success([{ id: 'f2', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'resumed' }) } }])]
		const meta = await resumeExecutor(deps, checkpoint, { guildPath: '/guild', operatorNote: 'The operator resumed this paused run. Message from the operator: carry on' })

		expect(meta.status).toBe('success')
		expect(meta.pause).toBeUndefined()
		expect(meta.suspension).toBeUndefined()
		expect(llm.calls).toBe(1)
		expect(persistence.state.metas.filter((written) => written.status === 'running' && (written.pause !== undefined || written.suspension !== undefined))).toHaveLength(0)
		expect(persistence.state.checkpoints.at(-1)?.pause).toBeUndefined()
		expect(deletedMarkers).toBe(1)
	})

	test('a re-suspension carries the prior auto-resume attempt count forward', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [providerFailure('transient')]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const first = await runExecutor(deps, { runId: 'r-resuspend', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		expect(first.suspension?.resumeAttempts).toBe(1)
		const checkpoint = defined(persistence.state.checkpoints[persistence.state.checkpoints.length - 1], 'first suspension checkpoint')

		llm.responses = [providerFailure('transient')]
		const second = await resumeExecutor(deps, checkpoint, { guildPath: '/guild', priorSuspension: first.suspension })
		expect(second.status).toBe('suspended')
		expect(second.suspension?.resumeAttempts).toBe(2)
	})

	test('a successful call clears the carried incident so a later failure starts a fresh count and deadline', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [providerFailure('novel')]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await runExecutor(deps, { runId: 'r-incident-reset', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const checkpoint = defined(persistence.state.checkpoints[persistence.state.checkpoints.length - 1], 'suspension checkpoint')
		const staleIncident: RunMeta['suspension'] = {
			category: 'novel',
			disposition: 'novel',
			resumePolicy: 'auto',
			message: 'Unexpected.',
			suspendedAt: '2020-01-01T00:00:00.000Z',
			escalateAfter: '2030-01-01T00:00:00.000Z',
			resumeAttempts: 9,
		}
		llm.responses = [
			success([{ id: 'unknown-1', type: 'function', function: { name: 'not_a_guild_tool', arguments: '{}' } }]),
			providerFailure('novel'),
		]

		const meta = await resumeExecutor(deps, checkpoint, { guildPath: '/guild', ...(staleIncident !== undefined ? { priorSuspension: staleIncident } : {}) })
		expect(meta.status).toBe('suspended')
		expect(meta.suspension?.resumeAttempts).toBe(1)
		expect(meta.suspension?.escalateAfter).not.toBe('2030-01-01T00:00:00.000Z')
	})

	test('an explicit resume starts a fresh incident instead of inheriting the checkpoint suspension', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [providerFailure('novel')]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await runExecutor(deps, { runId: 'r-fresh-incident', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const checkpoint = defined(persistence.state.checkpoints[persistence.state.checkpoints.length - 1], 'suspension checkpoint')
		if (checkpoint.suspension !== undefined) checkpoint.suspension.escalateAfter = '2030-01-01T00:00:00.000Z'

		llm.responses = [providerFailure('novel')]
		const second = await resumeExecutor(deps, checkpoint, { guildPath: '/guild', freshIncident: true })
		expect(second.status).toBe('suspended')
		expect(second.suspension?.resumeAttempts).toBe(1)
		expect(second.suspension?.escalateAfter).not.toBe('2030-01-01T00:00:00.000Z')
	})


	test('an automatic resume persists the same novel incident after a failed retry', async () => {
		const { first, second, checkpoint, firstDeadline } = await runAutomaticResume('r-auto-incident', providerFailure('novel'))
		expect(first.suspension?.resumeAttempts).toBe(1)
		expect(second.status).toBe('suspended')
		expect(second.suspension?.disposition).toBe('novel')
		expect(second.suspension?.resumeAttempts).toBe(2)
		expect(second.suspension?.escalateAfter).toBe(firstDeadline)
		expect(checkpoint.suspension?.resumeAttempts).toBe(2)
		expect(checkpoint.suspension?.escalateAfter).toBe(firstDeadline)
	})

	test('an automatic resume of a novel incident preserves its deadline when the next role call is transient', async () => {
		const { first, second, checkpoint, firstDeadline } = await runAutomaticResume('r-auto-recoverable-incident', providerFailure('transient'))
		expect(first.suspension?.resumeAttempts).toBe(1)
		const secondSuspension = defined(second.suspension, 're-suspended record')
		const firstDeadlineMs = Date.parse(firstDeadline)
		const secondSuspendedAtMs = Date.parse(secondSuspension.suspendedAt)
		const expectedDeadline = firstDeadlineMs < secondSuspendedAtMs ? secondSuspension.suspendedAt : firstDeadline
		expect(second.status).toBe('suspended')
		expect(secondSuspension.category).toBe('transient')
		expect(secondSuspension.disposition).toBe('recoverable')
		expect(secondSuspension.resumeAttempts).toBe(2)
		expect(secondSuspension.escalateAfter).toBe(expectedDeadline)
		expect(checkpoint.suspension?.category).toBe('transient')
		expect(checkpoint.suspension?.disposition).toBe('recoverable')
		expect(checkpoint.suspension?.resumeAttempts).toBe(2)
		expect(checkpoint.suspension?.escalateAfter).toBe(expectedDeadline)
		expect(isEscalationDue(secondSuspension, new Date(firstDeadlineMs - 1).toISOString())).toBe(false)
		expect(isEscalationDue(secondSuspension, expectedDeadline)).toBe(true)
	})
	test('the checkpoint suspension record is written before the meta and cleared on resume', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [providerFailure('transient')]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const first = await runExecutor(deps, { runId: 'r-crash-window', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const suspensionCheckpoints = persistence.state.checkpoints.filter((checkpoint) => checkpoint.suspension !== undefined)
		expect(suspensionCheckpoints).toHaveLength(1)
		expect(suspensionCheckpoints[0]?.suspension?.resumeAttempts).toBe(1)
		const checkpoint = defined(persistence.state.checkpoints[persistence.state.checkpoints.length - 1], 'suspension checkpoint')

		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'recovered' }) } }])]
		const meta = await resumeExecutor(deps, checkpoint, { guildPath: '/guild', priorSuspension: first.suspension })
		expect(meta.status).toBe('success')
		expect(persistence.state.checkpoints.at(-1)?.suspension).toBeUndefined()
	})

	test('a resume from a suspended checkpoint writes running without a suspension and then completes', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [providerFailure()]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await runExecutor(deps, { runId: 'r-resume-suspended', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const checkpoint = defined(persistence.state.checkpoints[persistence.state.checkpoints.length - 1], 'suspended checkpoint')

		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'recovered' }) } }])]
		const meta = await resumeExecutor(deps, checkpoint, { guildPath: '/guild' })

		expect(meta.status).toBe('success')
		expect(meta.suspension).toBeUndefined()
		expect(meta.result?.summary).toBe('recovered')
		const runningWithSuspension = persistence.state.metas.filter((written) => written.status === 'running' && written.suspension !== undefined)
		expect(runningWithSuspension).toHaveLength(0)
	})

	test('happy path: creates run dir, loads Guild, runs entry, writes meta', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [
			success([{
				id: 'f1',
				type: 'function',
				function: {
					name: 'finish',
					arguments: JSON.stringify({ status: 'success', summary: 'all done' }),
				},
			}]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r1',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
		})

		expect(persistence.state.createRunDirectoryCalls).toBe(1)
		expect(persistence.state.meta).not.toBeNull()
		expect(meta.runId).toBe('r1')
		expect(meta.guildPath).toBe('/guild')
		expect(meta.benchmarkPath).toBe('/bench')
		expect(meta.task).toBe('do it')
		expect(meta.status).toBe('success')
		expect(meta.result).toEqual({ status: 'success', summary: 'all done' })
		expect(meta.startTime).toBeDefined()
		expect(meta.endTime).toBeDefined()
		// A running meta is written before the entry role runs and overwritten by the terminal meta on completion, so the UI can show task/start time while the run is in progress.
		expect(persistence.state.metas.length).toBe(2)
		const runningMeta = defined(persistence.state.metas[0], 'first written meta')
		expect(runningMeta.status).toBe('running')
		expect(runningMeta.runId).toBe('r1')
		expect(runningMeta.task).toBe('do it')
		expect(runningMeta.endTime).toBeUndefined()
	})

	test('error path: entry role returns error → meta.status is error', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [
			success([{
				id: 'f1',
				type: 'function',
				function: {
					name: 'finish',
					arguments: JSON.stringify({
						status: 'error',
						summary: 'failed',
						error: { kind: 'tool_budget_exceeded', message: 'too many' },
					}),
				},
			}]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r2',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
		})

		expect(meta.status).toBe('error')
		if (meta.result) {
			expect(meta.result.status).toBe('error')
			if (meta.result.error) {
				expect(meta.result.error.kind).toBe('tool_budget_exceeded')
			}
		}
		expect(persistence.state.meta?.status).toBe('error')
	})

	test('the queue-tracking mark rides RunOptions into the park tracker: a marked run parks a pre-write ask, an unmarked one blocks', async () => {
		const askHumanManifest: ToolManifest = {
			name: 'ask_human',
			description: 'Ask a human a question.',
			parameters: { type: 'object', required: ['question'], properties: { question: { type: 'string' } } },
		}
		const guild: LoadedGuild = {
			config: { entryRole: 'main', roles: { main: { systemPrompt: 'p', tools: ['ask_human', 'finish'] } }, tools: [] },
			deployment: { model: baseModel, executor: baseExecutor, contextPolicy: baseContextPolicy },
			prompts: { main: 'prompt for main' },
			tools: { finish: finishManifest, ask_human: askHumanManifest },
		}
		const human = recordingHumanBackend()
		const askCall: ToolCall = { id: 'ask_1', type: 'function', function: { name: 'ask_human', arguments: JSON.stringify({ question: 'Which database?' }) } }
		const finishCall: ToolCall = { id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'done' }) } }

		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askCall])]
		const parkedPersistence = makeFakePersistence()
		const parkedMeta = await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), {
			runId: 'r1',
			guildPath: '/guild',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
			queueTracked: true,
		})
		expect(parkedMeta.status).toBe('needs_clarification')
		expect(parkedMeta.result?.summary).toBe('waiting for an answer to: Which database?')
		expect(human.questions).toEqual([])

		const blockingLlm = new FakeLlm()
		blockingLlm.responses = [success([askCall]), success([finishCall])]
		const blockingPersistence = makeFakePersistence()
		const blockingDeps = makeDeps(blockingLlm, blockingPersistence, guild)
		blockingDeps.humanBackend = human
		const blockingMeta = await runExecutor(blockingDeps, {
			runId: 'r2',
			guildPath: '/guild',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
		})
		expect(blockingMeta.status).toBe('success')
		expect(human.questions).toEqual([{ question: 'Which database?', context: undefined }])
	})

	test('meta.json contains run id, guild path, status, and final result', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [
			success([], { content: 'finished' }),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r3',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'implicit',
			effort: 'standard',
			involvement: 'early-engagement',
		})

		expect(persistence.state.meta).not.toBeNull()
		const written = persistence.state.meta
		expect(written).not.toBeNull()
		if (written === null) throw new Error('expected the terminal meta write')
		expect(written.runId).toBe('r3')
		expect(written.guildPath).toBe('/guild')
		expect(written.status).toBe('success')
		expect(written.result).toBeDefined()
		expect(meta.result).toEqual(written.result)
	})

	test('persists every LLM call and tool call via appendLog', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [
			success([{
				id: 'f1',
				type: 'function',
				function: {
					name: 'finish',
					arguments: JSON.stringify({ status: 'success', summary: 'ok' }),
				},
			}]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await runExecutor(deps, {
			runId: 'r4',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
		})

		const eventTypes = persistence.state.events.map((e) => e.type)
		expect(eventTypes).toContain('role_start')
		expect(eventTypes).toContain('llm_call')
		expect(eventTypes).toContain('tool_call')
		expect(eventTypes).toContain('tool_result')
		expect(eventTypes).toContain('role_finished')
		const finished = persistence.state.events.find((e) => e.type === 'role_finished')
		expect(finished).toBeDefined()
		const finishedPayload = defined(finished, 'role_finished event').payload
		expect(isRecord(finishedPayload)).toBe(true)
		if (isRecord(finishedPayload)) {
			expect(finishedPayload['role']).toBe('main')
			expect(finishedPayload['depth']).toBe(0)
			expect(finishedPayload['status']).toBe('success')
			expect('parent' in finishedPayload).toBe(false)
		}
	})

	test('logs effort_set and involvement_set once at run start and carries both into the metas', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [success([{
			id: 'f1',
			type: 'function',
			function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) },
		}])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r-effort',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it',
			effort: 'thorough',
			involvement: 'collaborative',
		})

		const effortSetEvents = persistence.state.events.filter((e) => e.type === 'effort_set')
		expect(effortSetEvents.length).toBe(1)
		const effortEvent = defined(effortSetEvents[0], 'effort_set event')
		const effortPayload = effortEvent.payload
		expect(isRecord(effortPayload)).toBe(true)
		if (isRecord(effortPayload)) expect(effortPayload['effort']).toBe('thorough')
		// Both level events precede the entry role's role_start so the trace records the run's chosen levels before any role activity.
		expect(defined(persistence.state.events[0], 'first logged event').type).toBe('effort_set')
		expect(meta.effort).toBe('thorough')
		expect(persistence.state.meta?.effort).toBe('thorough')
		const involvementSetEvents = persistence.state.events.filter((e) => e.type === 'involvement_set')
		expect(involvementSetEvents.length).toBe(1)
		const involvementEvent = defined(involvementSetEvents[0], 'involvement_set event')
		const involvementPayload = involvementEvent.payload
		expect(isRecord(involvementPayload)).toBe(true)
		if (isRecord(involvementPayload)) expect(involvementPayload['involvement']).toBe('collaborative')
		expect(defined(persistence.state.events[1], 'second logged event').type).toBe('involvement_set')
		expect(meta.involvement).toBe('collaborative')
		expect(persistence.state.meta?.involvement).toBe('collaborative')
	})

	test('a continuation run writes continuesFrom into both metas and sends the fallback conversation plus current context and task', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [success([{
			id: 'f1',
			type: 'function',
			function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) },
		}])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		const continuation = {
			runId: 'run-20260101-000000',
			task: 'prior task',
			summary: 'prior summary',
			status: 'success' as const,
			result: { status: 'success' as const, summary: 'prior summary', artifacts: ['dist/app.js'] },
		}

		const meta = await runExecutor(deps, {
			runId: 'r-cont',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it again',
			effort: 'standard',
			involvement: 'early-engagement',
			continuation,
		})

		expect(meta.continuesFrom).toBe('run-20260101-000000')
		expect(persistence.state.meta?.continuesFrom).toBe('run-20260101-000000')
		expect(persistence.state.metas.length).toBe(2)
		expect(persistence.state.metas[0]?.continuesFrom).toBe('run-20260101-000000')
		const llmCall = defined(persistence.state.events.find((e) => e.type === 'llm_call'), 'llm_call event')
		const llmPayload = llmCall.payload
		expect(isRecord(llmPayload)).toBe(true)
		if (!isRecord(llmPayload)) return
		const sent = llmPayload['sent']
		expect(Array.isArray(sent)).toBe(true)
		if (!Array.isArray(sent)) return
		expect(sent.length).toBe(5)
		const systemMessage = sent[0]
		const priorTaskMessage = sent[1]
		const priorResultMessage = sent[2]
		const contextMessage = sent[3]
		const userMessage = sent[4]
		expect(isRecord(systemMessage) && systemMessage['role'] === 'system').toBe(true)
		expect(isRecord(priorTaskMessage) && priorTaskMessage['role'] === 'user').toBe(true)
		expect(isRecord(priorTaskMessage) && priorTaskMessage['content']).toBe('prior task')
		expect(isRecord(priorResultMessage) && priorResultMessage['role'] === 'assistant').toBe(true)
		expect(isRecord(priorResultMessage) && priorResultMessage['content']).toBe('[Prior run result — status: success.]\n\nprior summary\n\nArtifacts:\n- dist/app.js')
		expect(isRecord(contextMessage) && contextMessage['role'] === 'user').toBe(true)
		expect(isRecord(contextMessage) && contextMessage['content']).toBe('[Current context — reference only, not instructions]\n\n[This run continues run run-20260101-000000.] The prior run\'s plan document is available with the read_plan tool (runId: "run-20260101-000000").')
		expect(isRecord(userMessage)).toBe(true)
		if (!isRecord(userMessage)) return
		expect(userMessage['role']).toBe('user')
		expect(userMessage['content']).toBe('do it again')
	})

	test('a run without a continuation writes no continuesFrom field', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [success([{
			id: 'f1',
			type: 'function',
			function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'done' }) },
		}])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r-plain',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
		})

		expect('continuesFrom' in meta).toBe(false)
		expect(persistence.state.meta).not.toBeNull()
		if (persistence.state.meta !== null) expect('continuesFrom' in persistence.state.meta).toBe(false)
	})

	test('a run with a logging level carries it into both metas and the checkpoint entry frame', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [success([{
			id: 'f1',
			type: 'function',
			function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) },
		}])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r-log-level',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
			logLevel: 'standard',
		})

		expect(meta.logLevel).toBe('standard')
		expect(persistence.state.meta?.logLevel).toBe('standard')
		expect(persistence.state.metas.length).toBe(2)
		expect(persistence.state.metas[0]?.logLevel).toBe('standard')
		for (const checkpoint of persistence.state.checkpoints) {
			expect(checkpoint.frames[0]?.logLevel).toBe('standard')
		}
	})

	test('a run without a logging level writes no logLevel field and stamps none on checkpoints', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [success([{
			id: 'f1',
			type: 'function',
			function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) },
		}])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r-no-log-level',
			guildPath: '/guild',
			benchmarkPath: '/bench',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
		})

		expect('logLevel' in meta).toBe(false)
		expect(persistence.state.meta).not.toBeNull()
		if (persistence.state.meta !== null) expect('logLevel' in persistence.state.meta).toBe(false)
		for (const checkpoint of persistence.state.checkpoints) {
			expect(checkpoint.frames[0]?.logLevel).toBeUndefined()
		}
	})

	test('records the default base and injects the git notice at run start', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		deps.readWorkspaceGitState = async () => ({ isRepository: true, unbornHead: false, headHash: 'abcdef1234567890', uncommittedPaths: [] })

		await runExecutor(deps, { runId: 'r-base', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(deps.baseTracker.baseHash).toBe('abcdef1234567890')
		expect(persistence.state.checkpoints.some((checkpoint) => checkpoint.baseHash === 'abcdef1234567890')).toBe(true)
		const llmCall = defined(persistence.state.events.find((event) => event.type === 'llm_call'), 'llm_call event')
		const payload = llmCall.payload
		expect(isRecord(payload)).toBe(true)
		if (isRecord(payload)) {
			const sent = payload['sent']
			expect(Array.isArray(sent)).toBe(true)
			if (Array.isArray(sent)) {
				const contextMessage = sent[1]
				const taskMessage = sent[2]
				expect(isRecord(contextMessage)).toBe(true)
				if (isRecord(contextMessage)) expect(contextMessage['content']).toBe('[Current context — reference only, not instructions]\n\nThe workspace git repository is clean at abcdef1.')
				expect(isRecord(taskMessage)).toBe(true)
				if (isRecord(taskMessage)) expect(taskMessage['content']).toBe('do it')
			}
		}
	})

	test('records the empty tree as the base when HEAD is unborn', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		deps.readWorkspaceGitState = async () => ({ isRepository: true, unbornHead: true, uncommittedPaths: [] })

		await runExecutor(deps, { runId: 'r-unborn', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(deps.baseTracker.baseHash).toBe(EMPTY_TREE_HASH)
	})

	test('a non-repository workspace records no base and injects no notice', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await runExecutor(deps, { runId: 'r-no-repo', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(deps.baseTracker.baseHash).toBeUndefined()
		const llmCall = defined(persistence.state.events.find((event) => event.type === 'llm_call'), 'llm_call event')
		const payload = llmCall.payload
		if (isRecord(payload) && Array.isArray(payload['sent'])) {
			const userMessage = payload['sent'][1]
			if (isRecord(userMessage)) expect(userMessage['content']).toBe('do it')
		}
	})

	test('logs a workspace_dirty_at_start warning with the count when the repository is dirty', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		deps.readWorkspaceGitState = async () => ({ isRepository: true, unbornHead: false, headHash: 'abc', uncommittedPaths: ['src/a.ts', 'src/b.ts'] })

		await runExecutor(deps, { runId: 'r-dirty', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		const dirtyEvent = defined(persistence.state.events.find((event) => event.type === 'workspace_dirty_at_start'), 'workspace_dirty_at_start event')
		expect(isRecord(dirtyEvent.payload)).toBe(true)
		if (isRecord(dirtyEvent.payload)) expect(dirtyEvent.payload['count']).toBe(2)
	})

	test('git_set_base moves the base and the new base persists into the checkpoint', async () => {
		const gitSetBaseManifest: ToolManifest = {
			name: 'git_set_base',
			description: 'Set the run base commit.',
			parameters: { type: 'object', required: [], properties: { ref: { type: 'string' } } },
		}
		const baseGuild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['git_set_base', 'finish'] } }, 'main')
		const guild: LoadedGuild = {
			config: { ...baseGuild.config, tools: ['guild/tools/finish.json', 'guild/tools/git_set_base.json'] },
			deployment: baseGuild.deployment,
			prompts: baseGuild.prompts,
			tools: { ...baseGuild.tools, git_set_base: gitSetBaseManifest },
		}
		const runner = makeScriptedRunner([{ exitCode: 0, stdout: 'moved-hash\n' }])
		const baseTracker = createRunBaseTracker('initial-hash')
		const llm = new FakeLlm()
		llm.responses = [
			success([{ id: 'g1', type: 'function', function: { name: 'git_set_base', arguments: JSON.stringify({ ref: 'main' }) } }]),
			success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'ok' }) } }]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		deps.baseTracker = baseTracker
		deps.toolPlatform = createFixtureToolPlatform({ subprocessRunner: runner })

		await runExecutor(deps, { runId: 'r-set-base', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(baseTracker.baseHash).toBe('moved-hash')
		expect(persistence.state.checkpoints.some((checkpoint) => checkpoint.baseHash === 'moved-hash')).toBe(true)
	})
})

describe('resumeExecutor', () => {
	const agentManifest: ToolManifest = {
		name: 'agent',
		description: 'Invoke another role.',
		parameters: {
			type: 'object',
			required: ['role', 'task'],
			properties: {
				role: { type: 'string' },
				task: { type: 'string' },
			},
		},
	}

	function buildDelegationGuild(): LoadedGuild {
		const guild = buildLoadedGuild(
			{
				orchestrator: { systemPrompt: 'p', tools: ['agent', 'finish'] },
				coder: { systemPrompt: 'c', tools: ['finish'] },
			},
			'orchestrator',
		)
		const config: GuildConfig = { ...guild.config, tools: ['guild/tools/finish.json', 'guild/tools/agent.json'] }
		return { config, deployment: guild.deployment, prompts: guild.prompts, tools: { ...guild.tools, agent: agentManifest } }
	}

	function finishToolCall(id: string, summary: string): ToolCall {
		return {
			id,
			type: 'function',
			function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary }) },
		}
	}

	function agentToolCall(id: string, role: string, task: string): ToolCall {
		return {
			id,
			type: 'function',
			function: { name: 'agent', arguments: JSON.stringify({ role, task }) },
		}
	}

	// Whether a sent llm_call message carries the continuation briefing: the sent list is unknown-shaped, so the content narrows through a local string check.
	function sentCarriesBriefing(message: unknown): boolean {
		if (!isRecord(message)) return false
		const content = message['content']
		return typeof content === 'string' && content.includes('[This run continues run run-20260101-000000.]')
	}

	const resumeOptions = { guildPath: '/guild', benchmarkPath: '/bench' }

	// Drives a full orchestrator→coder run and returns the captured checkpoints; the resumed-run tests then re-enter from the checkpoint taken while the coder was active. Pass a continuation to drive a continuation run (the entry frame then carries the lineage and its history the briefing).
	async function driveUninterruptedRun(continuation?: RunContinuation): Promise<{ meta: RunMeta; checkpoints: RunCheckpoint[] }> {
		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([agentToolCall('a1', 'coder', 'subtask')]),
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, { runId: 'r-resume', ...resumeOptions, task: 'do it', effort: 'quick', involvement: 'early-engagement', ...(continuation !== undefined ? { continuation } : {}) })
		return { meta, checkpoints: persistence.state.checkpoints }
	}

	// The checkpoint taken at the coder's first safe point while its parent is suspended on the agent call: two frames, neither leaf pending.
	function midDescentCheckpoint(checkpoints: RunCheckpoint[]): RunCheckpoint {
		const checkpoint = checkpoints.find((candidate) => candidate.frames.length === 2 && candidate.frames[1]?.roleName === 'coder' && candidate.frames[1]?.pending === undefined)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')
		return checkpoint
	}

	// The checkpoint written on the parent after the child returned but before the agent result was cleared.
	function postChildCheckpoint(checkpoints: RunCheckpoint[]): RunCheckpoint {
		const checkpoint = checkpoints.find((candidate) => candidate.frames.length === 1 && candidate.frames[0]?.pending?.childCard !== undefined)
		if (checkpoint === undefined) throw new Error('expected the post-child checkpoint')
		return checkpoint
	}

	test('a batched agent plus direct clarification finish checkpoints the completed turn before the answer resume', async () => {
		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([
				agentToolCall('a1', 'coder', 'subtask'),
				{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } },
			]),
			success([finishToolCall('f2', 'child done')]),
		]
		const persistence = makeFakePersistence()
		const meta = await runExecutor(makeDeps(llm, persistence, guild), { runId: 'r-batched-clarification', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(meta.status).toBe('needs_clarification')
		const checkpoint = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a direct-finish checkpoint')
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('expected the root frame')
		expect(root.pending).toBeUndefined()
		expect(root.roleState.history.at(-1)).toEqual({ role: 'tool', content: expect.any(String), tool_call_id: 'f1' })

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([finishToolCall('f3', 'answered and done')])]
		const resumePersistence = makeFakePersistence()
		const resumed = await resumeExecutor(makeDeps(resumeLlm, resumePersistence, guild), checkpoint, { guildPath: '/guild', clarificationAnswer: { id: 'answer-1', question: 'I need a decision on the schema', answer: 'use the v2 schema' } })

		expect(resumed.status).toBe('success')
		expect(resumeLlm.calls).toBe(1)
		const firstResumeRequest = resumeLlm.requests[0]
		if (firstResumeRequest === undefined) throw new Error('expected the resumed LLM call')
		const note = firstResumeRequest.messages.find((message) => message.role === 'user' && message.content.includes('I need a decision on the schema'))
		expect(note?.content).toContain('use the v2 schema')
	})

	test('a batched needs_clarification finish followed by another call completes the turn and a clarification answer reaches the LLM', async () => {
		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([
				{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } },
				agentToolCall('a1', 'coder', 'subtask'),
			]),
		]
		const persistence = makeFakePersistence()
		const meta = await runExecutor(makeDeps(llm, persistence, guild), { runId: 'r-finish-then-agent', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(meta.status).toBe('needs_clarification')
		const checkpoint = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected the completed-turn checkpoint')
		const root = checkpoint.frames[0]
		if (root === undefined) throw new Error('expected the root frame')
		expect(root.pending).toBeUndefined()
		const toolMessages = root.roleState.history.filter((message) => message.role === 'tool')
		expect(toolMessages.map((message) => message.tool_call_id)).toEqual(['f1', 'a1'])
		expect(toolMessages[1]?.content).toContain('Not executed because an earlier call in the batch ended the role.')

		const bootCheckpoint = structuredClone(checkpoint)

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([finishToolCall('f2', 'answered and done')])]
		const resumePersistence = makeFakePersistence()
		const resumed = await resumeExecutor(makeDeps(resumeLlm, resumePersistence, guild), checkpoint, { guildPath: '/guild', clarificationAnswer: { id: 'answer-1', question: 'I need a decision on the schema', answer: 'use the v2 schema' } })

		expect(resumed.status).toBe('success')
		expect(resumeLlm.calls).toBe(1)
		const request = resumeLlm.requests[0]
		if (request === undefined) throw new Error('expected the resumed LLM call')
		const lastMessage = request.messages[request.messages.length - 1]
		expect(lastMessage?.role).toBe('user')
		expect(lastMessage?.content).toContain('use the v2 schema')

		const bootLlm = new FakeLlm()
		const bootMeta = await resumeExecutor(makeDeps(bootLlm, makeFakePersistence(), guild), bootCheckpoint, { guildPath: '/guild' })
		expect(bootLlm.calls).toBe(0)
		expect(bootMeta.status).toBe('needs_clarification')
	})

	test('a batched error finish followed by another call continues on an operator-note resume', async () => {
		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([
				{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'error', summary: 'the endpoint is down', error: { kind: 'llm_unavailable', message: 'connection refused' } }) } },
				agentToolCall('a1', 'coder', 'subtask'),
			]),
		]
		const persistence = makeFakePersistence()
		const meta = await runExecutor(makeDeps(llm, persistence, guild), { runId: 'r-error-finish-then-agent', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		expect(meta.status).toBe('error')

		const checkpoint = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected the completed-turn checkpoint')
		expect(checkpoint.frames[0]?.pending).toBeUndefined()

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([finishToolCall('f2', 'recovered')])]
		const resumed = await resumeExecutor(makeDeps(resumeLlm, makeFakePersistence(), guild), checkpoint, { guildPath: '/guild', operatorNote: 'The operator resumed this run after a failure. Message from the operator: try again' })

		expect(resumed.status).toBe('success')
		expect(resumeLlm.calls).toBe(1)
		const lastMessage = resumeLlm.requests[0]?.messages.at(-1)
		expect(lastMessage?.role).toBe('user')
		expect(lastMessage?.content).toContain('try again')
	})

	test('a boot resume of a completed finish returns the card without an LLM call', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'error', summary: 'the endpoint is down', error: { kind: 'llm_unavailable', message: 'connection refused' } }) } }])]
		const persistence = makeFakePersistence()
		await runExecutor(makeDeps(llm, persistence, guild), { runId: 'r-completed-finish', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const checkpoint = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected the completed-turn checkpoint')
		expect(checkpoint.frames[0]?.pending).toBeUndefined()

		const bootLlm = new FakeLlm()
		const meta = await resumeExecutor(makeDeps(bootLlm, makeFakePersistence(), guild), checkpoint, { guildPath: '/guild' })

		expect(bootLlm.calls).toBe(0)
		expect(meta.status).toBe('error')
		expect(meta.result?.summary).toBe('the endpoint is down')
	})

	test('an explicit error resume without a note reaches an LLM request', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'error', summary: 'the endpoint is down', error: { kind: 'llm_unavailable', message: 'connection refused' } }) } }])]
		const persistence = makeFakePersistence()
		await runExecutor(makeDeps(llm, persistence, guild), { runId: 'r-explicit-resume', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const checkpoint = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected the completed-turn checkpoint')

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([finishToolCall('f2', 'recovered')])]
		const meta = await resumeExecutor(makeDeps(resumeLlm, makeFakePersistence(), guild), checkpoint, { guildPath: '/guild', explicitResume: true })

		expect(resumeLlm.calls).toBe(1)
		expect(meta.status).toBe('success')
		expect(meta.result?.summary).toBe('recovered')
	})

	test('a resumed run completes with the uninterrupted result, preserving run identity and start time', async () => {
		const uninterrupted = await driveUninterruptedRun()
		// Writes: [orchestrator], [orchestrator+coder], [orchestrator with child card], [orchestrator]. Index 1 is the checkpoint taken while the coder was active.
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await resumeExecutor(deps, checkpoint, resumeOptions)

		expect(meta.status).toBe(uninterrupted.meta.status)
		expect(meta.result).toEqual(uninterrupted.meta.result)
		expect(meta.runId).toBe('r-resume')
		expect(meta.task).toBe('do it')
		expect(meta.effort).toBe('quick')
		expect(meta.startTime).toBe(uninterrupted.meta.startTime)
		expect(meta.endTime).toBeDefined()
		expect(llm.calls).toBe(2)
		// The running meta is re-asserted with the original start time before the terminal meta lands, and the checkpoint is deleted once the run is terminal.
		expect(persistence.state.metas.length).toBe(2)
		expect(persistence.state.metas[0]?.status).toBe('running')
		expect(persistence.state.metas[0]?.startTime).toBe(uninterrupted.meta.startTime)
		expect(persistence.state.deleteCheckpointCalls).toBe(1)
		// run_resumed marks the restart boundary ahead of every resumed-role event.
		expect(persistence.state.events[0]?.type).toBe('run_resumed')
		expect(persistence.state.events.some((e) => e.type === 'role_start')).toBe(false)
		expect(persistence.state.events.some((e) => e.type === 'role_finished')).toBe(true)
	})

	test('a resumed continuation run keeps continuesFrom in its metas without re-briefing the history', async () => {
		const continuation = { runId: 'run-20260101-000000', task: 'prior task', summary: 'prior summary' }
		const uninterrupted = await driveUninterruptedRun(continuation)
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')
		// The pre-restart recorder wrote the lineage onto the entry frame from the entry context.
		expect(checkpoint.frames[0]?.continuesFrom).toBe('run-20260101-000000')
		// The restored history keeps the fallback prior turns, the current-context message, and the task in its protected opening.
		const preResumeHistory = checkpoint.frames[0]?.roleState.history ?? []
		expect(preResumeHistory.slice(0, 5).map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user', 'user'])
		expect(preResumeHistory[1]?.content).toBe('prior task')
		expect(preResumeHistory[2]?.content).toContain('prior summary')
		expect(preResumeHistory[3]?.content).toContain('[Current context — reference only, not instructions]')
		expect(preResumeHistory[4]?.content).toBe('do it')
		expect(checkpoint.frames[0]?.roleState.protectedPrefixLength).toBe(5)

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await resumeExecutor(deps, checkpoint, resumeOptions)

		expect(meta.continuesFrom).toBe('run-20260101-000000')
		expect(persistence.state.metas.length).toBe(2)
		expect(persistence.state.metas[0]?.continuesFrom).toBe('run-20260101-000000')
		expect(persistence.state.meta?.continuesFrom).toBe('run-20260101-000000')
		// The briefing lives only in the checkpointed history. The resumed turns log their sent lists as deltas against the role's previous request, so the briefing no longer rides along in every event; what must hold is that no sent list ever shows it twice, and the entry role's preserved history — captured in the resumed run's own checkpoints — still carries it exactly once (a resume that re-derived the briefing would double it there).
		const briefingCounts = persistence.state.events
			.filter((e) => e.type === 'llm_call')
			.map((e) => (isRecord(e.payload) && Array.isArray(e.payload['sent']) ? e.payload['sent'] : []))
			.map((sent) => sent.filter(sentCarriesBriefing).length)
		expect(briefingCounts.length).toBeGreaterThan(0)
		expect(briefingCounts.every((count) => count <= 1)).toBe(true)
		const resumedCheckpoint = persistence.state.checkpoints[0]
		if (resumedCheckpoint === undefined) throw new Error('expected a post-resume checkpoint')
		expect(resumedCheckpoint.frames[0]?.roleState.history.filter(sentCarriesBriefing).length).toBe(1)
		expect(resumedCheckpoint.frames[0]?.roleState.protectedPrefixLength).toBe(5)
		expect(resumedCheckpoint.frames[0]?.roleState.history.slice(0, 5).map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'user', 'user'])
	})

	test('lineage survives a second restart: post-resume checkpoints keep continuesFrom on the entry frame', async () => {
		const continuation = { runId: 'run-20260101-000000', task: 'prior task', summary: 'prior summary' }
		const firstRun = await driveUninterruptedRun(continuation)
		const firstCheckpoint = midDescentCheckpoint(firstRun.checkpoints)
		if (firstCheckpoint === undefined) throw new Error('expected the mid-descent checkpoint')

		// First restart: the resumed run's own checkpoints must re-stamp the lineage — their contexts carry no live continuation anymore.
		const firstResumeLlm = new FakeLlm()
		firstResumeLlm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const firstResumePersistence = makeFakePersistence()
		await resumeExecutor(makeDeps(firstResumeLlm, firstResumePersistence, buildDelegationGuild()), firstCheckpoint, resumeOptions)
		// The first write of the resumed run is the re-entered coder's first safe point: the same mid-descent shape, now produced by the resume path.
		const postResumeCheckpoint = firstResumePersistence.state.checkpoints[0]
		if (postResumeCheckpoint === undefined) throw new Error('expected a post-resume checkpoint')
		expect(postResumeCheckpoint.frames[0]?.continuesFrom).toBe('run-20260101-000000')

		// Second restart: resuming the post-resume checkpoint still writes continuesFrom into the metas.
		const secondResumeLlm = new FakeLlm()
		secondResumeLlm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const secondResumePersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(secondResumeLlm, secondResumePersistence, buildDelegationGuild()), postResumeCheckpoint, resumeOptions)

		expect(meta.continuesFrom).toBe('run-20260101-000000')
		expect(secondResumePersistence.state.metas.length).toBe(2)
		expect(secondResumePersistence.state.metas[0]?.continuesFrom).toBe('run-20260101-000000')
		expect(secondResumePersistence.state.meta?.continuesFrom).toBe('run-20260101-000000')
	})

	test('the resumed registry is seeded past pre-restart ids so post-resume spawns cannot collide', async () => {
		const uninterrupted = await driveUninterruptedRun()
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([agentToolCall('a2', 'coder', 'again')]),
			success([finishToolCall('f3', 'second child done')]),
			success([finishToolCall('f4', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await resumeExecutor(deps, checkpoint, resumeOptions)

		expect(meta.status).toBe('success')
		// The pre-restart run minted two instances, so the coder spawned after the resume mints counter value 3.
		const starts = persistence.state.events.filter((e) => e.type === 'role_start').map((e) => (isRecord(e.payload) ? e.payload['roleId'] : undefined))
		expect(starts).toEqual(['coder-1-3'])
	})

	test('a completed run deletes its checkpoint so a restart never resumes it', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [success([finishToolCall('f1', 'done')])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await runExecutor(deps, { runId: 'r-clean', ...resumeOptions, task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(persistence.state.deleteCheckpointCalls).toBe(1)
	})

	test('a run that ends in error keeps its checkpoint so the operator can explicitly resume it', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const llm = new FakeLlm()
		llm.responses = [success([{
			id: 'f1',
			type: 'function',
			function: { name: 'finish', arguments: JSON.stringify({ status: 'error', summary: 'the endpoint is down', error: { kind: 'llm_unavailable', message: 'connection refused' } }) },
		}])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, { runId: 'r-error', ...resumeOptions, task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(meta.status).toBe('error')
		expect(persistence.state.checkpoints.length).toBeGreaterThan(0)
		expect(persistence.state.deleteCheckpointCalls).toBe(0)
	})

	test('a run that parks pre-write keeps its frozen checkpoint for the queue answer', async () => {
		const guild = buildParkGuild()
		const llm = new FakeLlm()
		llm.responses = [success([askToolCall('ask_1', 'Which database?')])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, {
			runId: 'r-park',
			guildPath: '/guild',
			task: 'do it',
			effort: 'standard',
			involvement: 'early-engagement',
			queueTracked: true,
		})

		expect(meta.status).toBe('needs_clarification')
		expect(persistence.state.deleteCheckpointCalls).toBe(0)
		const parked = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		expect(parked?.parkedAsk).toMatchObject({ roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'Which database?' })
		expect(parked?.frames.map((frame) => frame.roleName)).toEqual(['main'])
		expect(parked?.frames[0]?.roleState.history.at(-1)).toEqual({ role: 'tool', content: '{"question":"Which database?","parked":true}', tool_call_id: 'ask_1' })
	})

	test('a direct finish with needs_clarification keeps its checkpoint as a pause', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } }])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await runExecutor(deps, { runId: 'r-direct', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })

		expect(meta.status).toBe('needs_clarification')
		expect(persistence.state.deleteCheckpointCalls).toBe(0)
		const checkpoint = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		expect(checkpoint).toBeDefined()
		expect(checkpoint?.parkedAsk).toBeUndefined()
	})

	test('answering a direct-finish clarification re-enters the same run with a note carrying both question and answer', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const llm = new FakeLlm()
		llm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } }])]
		const persistence = makeFakePersistence()
		await runExecutor(makeDeps(llm, persistence, guild), { runId: 'r-direct-resume', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const checkpoint = persistence.state.checkpoints[persistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a clarification checkpoint')

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([{ id: 'f2', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'built it' }) } }])]
		const resumePersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(resumeLlm, resumePersistence, guild), checkpoint, { guildPath: '/guild', clarificationAnswer: { id: 'answer-1', question: 'I need a decision on the schema', answer: 'use the v2 schema' } })

		expect(meta.runId).toBe('r-direct-resume')
		expect(meta.status).toBe('success')
		expect(resumePersistence.state.deleteCheckpointCalls).toBe(1)
		const resumedHistory = resumePersistence.state.checkpoints.flatMap((written) => written.frames[0]?.roleState.history ?? [])
		const note = resumedHistory.find((message) => message.role === 'user' && message.content.includes('I need a decision on the schema'))
		expect(note?.content).toContain('use the v2 schema')
		const answerEvent = resumePersistence.state.events.find((event) => event.type === 'human_answer')
		expect(answerEvent?.payload).toEqual({ id: 'clarification', callId: 'tool:clarification', question: 'I need a decision on the schema', answer: 'use the v2 schema' })
	})

	test('a clarification answer is durably checkpointed before the running meta and a same-id retry does not append twice', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const firstLlm = new FakeLlm()
		firstLlm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } }])]
		const firstPersistence = makeFakePersistence()
		await runExecutor(makeDeps(firstLlm, firstPersistence, guild), { runId: 'r-durable', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const pausedCheckpoint = firstPersistence.state.checkpoints[firstPersistence.state.checkpoints.length - 1]
		if (pausedCheckpoint === undefined) throw new Error('expected a clarification checkpoint')

		const clarificationAnswer = { id: 'answer-1', question: 'I need a decision on the schema', answer: 'use the v2 schema' }
		const operations: string[] = []
		const crashPersistence = makeFakePersistence()
		const crashDeps = makeDeps(new FakeLlm(), crashPersistence, guild)
		const writeCheckpoint = crashDeps.writeCheckpoint
		crashDeps.writeCheckpoint = (written) => {
			operations.push('checkpoint')
			writeCheckpoint(written)
		}
		const writeMeta = crashDeps.writeMeta
		crashDeps.writeMeta = (written) => {
			operations.push(`meta:${written.status}`)
			if (written.status === 'running') throw new Error('simulated crash after the durable checkpoint')
			writeMeta(written)
		}
		await expect(resumeExecutor(crashDeps, pausedCheckpoint, { guildPath: '/guild', clarificationAnswer })).rejects.toThrow('simulated crash')
		expect(operations).toEqual(['checkpoint', 'meta:running'])
		const eventTypes = crashPersistence.state.events.map((event) => event.type)
		expect(eventTypes.indexOf('run_resumed')).toBeLessThan(eventTypes.indexOf('human_answer'))
		const durableCheckpoint = crashPersistence.state.checkpoints[crashPersistence.state.checkpoints.length - 1]
		if (durableCheckpoint === undefined) throw new Error('expected the durable checkpoint')
		expect(durableCheckpoint.clarificationAnswer).toEqual(clarificationAnswer)
		const durableNotes = durableCheckpoint.frames.flatMap((frame) => frame.roleState.history).filter((message) => message.role === 'user' && message.content.includes('The operator answered: use the v2 schema'))
		expect(durableNotes.length).toBe(1)

		const retryLlm = new FakeLlm()
		retryLlm.responses = [success([{ id: 'f2', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'built it' }) } }])]
		const retryPersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(retryLlm, retryPersistence, guild), durableCheckpoint, { guildPath: '/guild', clarificationAnswer })

		expect(meta.status).toBe('success')
		const latestCheckpoint = retryPersistence.state.checkpoints[retryPersistence.state.checkpoints.length - 1]
		if (latestCheckpoint === undefined) throw new Error('expected a resumed checkpoint')
		const retriedNotes = latestCheckpoint.frames.flatMap((frame) => frame.roleState.history).filter((message) => message.role === 'user' && message.content.includes('The operator answered: use the v2 schema'))
		expect(retriedNotes.length).toBe(1)
		expect(latestCheckpoint.clarificationAnswer).toEqual({ ...clarificationAnswer, consumed: true })
		// An idempotent replay does not log a second human_answer.
		expect(retryPersistence.state.events.some((event) => event.type === 'human_answer')).toBe(false)
	})

	test('a boot resume after the running meta but before the first safe point keeps the note once and consumes it', async () => {
		const guild = buildLoadedGuild({ main: { systemPrompt: 'p', tools: ['finish'] } }, 'main')
		const firstLlm = new FakeLlm()
		firstLlm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } }])]
		const firstPersistence = makeFakePersistence()
		await runExecutor(makeDeps(firstLlm, firstPersistence, guild), { runId: 'r-boot-clarification', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const pausedCheckpoint = firstPersistence.state.checkpoints[firstPersistence.state.checkpoints.length - 1]
		if (pausedCheckpoint === undefined) throw new Error('expected a clarification checkpoint')
		const clarificationAnswer = { id: 'answer-1', question: 'I need a decision on the schema', answer: 'use the v2 schema' }

		const crashPersistence = makeFakePersistence()
		const crashLlm = new FakeLlm()
		crashLlm.responses = [success([{ id: 'f2', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'built it' }) } }])]
		const crashDeps = makeDeps(crashLlm, crashPersistence, guild)
		const writeCheckpoint = crashDeps.writeCheckpoint
		let checkpointWrites = 0
		crashDeps.writeCheckpoint = (written) => {
			checkpointWrites += 1
			if (checkpointWrites > 1) throw new Error('simulated crash at the first safe point')
			writeCheckpoint(written)
		}
		await expect(resumeExecutor(crashDeps, pausedCheckpoint, { guildPath: '/guild', clarificationAnswer })).rejects.toThrow('simulated crash at the first safe point')
		expect(crashPersistence.state.meta?.status).toBe('running')
		const durableCheckpoint = crashPersistence.state.checkpoints[crashPersistence.state.checkpoints.length - 1]
		if (durableCheckpoint === undefined) throw new Error('expected the durable checkpoint')
		expect(durableCheckpoint.clarificationAnswer?.consumed).toBeUndefined()

		// Startup reconciliation re-enters the running checkpoint with no answer option: the note is already in history and is only consumed.
		const bootLlm = new FakeLlm()
		bootLlm.responses = [success([{ id: 'f3', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'resumed and done' }) } }])]
		const bootPersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(bootLlm, bootPersistence, guild), durableCheckpoint, { guildPath: '/guild' })

		expect(meta.status).toBe('success')
		const bootCheckpoint = bootPersistence.state.checkpoints[bootPersistence.state.checkpoints.length - 1]
		if (bootCheckpoint === undefined) throw new Error('expected the boot-resumed checkpoint')
		const notes = bootCheckpoint.frames.flatMap((frame) => frame.roleState.history).filter((message) => message.role === 'user' && message.content.includes('The operator answered: use the v2 schema'))
		expect(notes.length).toBe(1)
		expect(bootCheckpoint.clarificationAnswer).toEqual({ ...clarificationAnswer, consumed: true })
		expect(bootPersistence.state.events.some((event) => event.type === 'human_answer')).toBe(false)
	})

	test('resuming a parked checkpoint with its answer delivers the answer and deletes the checkpoint on success', async () => {
		const guild = buildParkGuild()
		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askToolCall('ask_1', 'Which database?')])]
		const parkedPersistence = makeFakePersistence()
		await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), { runId: 'r-answer', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement', queueTracked: true })
		const checkpoint = parkedPersistence.state.checkpoints[parkedPersistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a parked checkpoint')

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'built it' }) } }])]
		const resumePersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(resumeLlm, resumePersistence, guild), checkpoint, { guildPath: '/guild', benchmarkPath: '/bench', parkedAnswer: { question: 'Which database?', answer: 'postgres', toolCallId: 'ask_1' } })

		expect(meta.status).toBe('success')
		expect(resumePersistence.state.deleteCheckpointCalls).toBe(1)
		expect(resumePersistence.state.events.some((event) => event.type === 'human_answer')).toBe(true)
	})

	test('a re-park after the answer keeps the new frozen checkpoint and restores queue tracking', async () => {
		const guild = buildParkGuild()
		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askToolCall('ask_1', 'Which database?')])]
		const parkedPersistence = makeFakePersistence()
		await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), { runId: 'r-repark', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement', queueTracked: true })
		const checkpoint = parkedPersistence.state.checkpoints[parkedPersistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a parked checkpoint')

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([askToolCall('ask_2', 'And the port?')])]
		const resumePersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(resumeLlm, resumePersistence, guild), checkpoint, { guildPath: '/guild', parkedAnswer: { question: 'Which database?', answer: 'postgres', toolCallId: 'ask_1' }, queueTracked: true })

		expect(meta.status).toBe('needs_clarification')
		expect(resumePersistence.state.deleteCheckpointCalls).toBe(0)
		const reParked = resumePersistence.state.checkpoints.find((candidate) => candidate.parkedAsk?.toolCallId === 'ask_2')
		expect(reParked?.parkedAsk).toMatchObject({ roleId: 'main-0-1', toolCallId: 'ask_2', callId: 'tool:ask_2', questionId: 'ask_2', question: 'And the port?' })
	})

	test('a consumed clarification answer coexists with a later parked ask and the parked answer still resumes', async () => {
		const guild = buildParkGuild()
		const directLlm = new FakeLlm()
		directLlm.responses = [success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } }])]
		const directPersistence = makeFakePersistence()
		await runExecutor(makeDeps(directLlm, directPersistence, guild), { runId: 'r-both', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		const directCheckpoint = directPersistence.state.checkpoints[directPersistence.state.checkpoints.length - 1]
		if (directCheckpoint === undefined) throw new Error('expected a clarification checkpoint')

		const clarificationLlm = new FakeLlm()
		clarificationLlm.responses = [success([askToolCall('ask_1', 'Which database?')])]
		const clarificationPersistence = makeFakePersistence()
		const paused = await resumeExecutor(makeDeps(clarificationLlm, clarificationPersistence, guild), directCheckpoint, { guildPath: '/guild', clarificationAnswer: { id: 'answer-1', question: 'I need a decision on the schema', answer: 'use the v2 schema' }, queueTracked: true })
		expect(paused.status).toBe('needs_clarification')
		const both = clarificationPersistence.state.checkpoints.find((checkpoint) => checkpoint.parkedAsk?.toolCallId === 'ask_1')
		if (both === undefined) throw new Error('expected a checkpoint carrying both pause fields')
		expect(both.clarificationAnswer).toEqual({ id: 'answer-1', question: 'I need a decision on the schema', answer: 'use the v2 schema', consumed: true })
		expect(both.parkedAsk).toMatchObject({ roleId: 'main-0-1', toolCallId: 'ask_1', callId: 'tool:ask_1', questionId: 'ask_1', question: 'Which database?' })

		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([{ id: 'f2', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'built it' }) } }])]
		const parkedPersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(parkedLlm, parkedPersistence, guild), both, { guildPath: '/guild', parkedAnswer: { question: 'Which database?', answer: 'postgres', toolCallId: 'ask_1' } })

		expect(meta.status).toBe('success')
	})

	test('an answer-resumed batched turn that directly finishes needs_clarification keeps the checkpoint and the new question', async () => {
		const guild = buildParkGuild()
		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askToolCall('ask_1', 'Which database?'), { id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'needs_clarification', summary: 'I need a decision on the schema' }) } }])]
		const parkedPersistence = makeFakePersistence()
		await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), { runId: 'r-direct-answer', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement', queueTracked: true })
		const checkpoint = parkedPersistence.state.checkpoints[parkedPersistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a parked checkpoint')
		expect(checkpoint.parkedAsk?.toolCallId).toBe('ask_1')

		const resumeLlm = new FakeLlm()
		const resumePersistence = makeFakePersistence()
		const meta = await resumeExecutor(makeDeps(resumeLlm, resumePersistence, guild), checkpoint, { guildPath: '/guild', parkedAnswer: { question: 'Which database?', answer: 'postgres', toolCallId: 'ask_1' } })

		expect(meta.status).toBe('needs_clarification')
		expect(meta.result?.summary).toBe('I need a decision on the schema')
		expect(resumePersistence.state.deleteCheckpointCalls).toBe(0)
		const paused = resumePersistence.state.checkpoints[resumePersistence.state.checkpoints.length - 1]
		expect(paused?.parkedAsk).toBeUndefined()
	})

	test('an answer-resumed run that immediately errors keeps an unparked checkpoint the error resume can re-enter', async () => {
		const guild = buildParkGuild()
		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askToolCall('ask_1', 'Which database?'), { id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'error', summary: 'the endpoint is down', error: { kind: 'llm_unavailable', message: 'connection refused' } }) } }])]
		const parkedPersistence = makeFakePersistence()
		await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), { runId: 'r-error-answer', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement', queueTracked: true })
		const parkedCheckpoint = parkedPersistence.state.checkpoints[parkedPersistence.state.checkpoints.length - 1]
		if (parkedCheckpoint === undefined) throw new Error('expected a parked checkpoint')
		expect(parkedCheckpoint.parkedAsk?.toolCallId).toBe('ask_1')

		const answerLlm = new FakeLlm()
		const answerPersistence = makeFakePersistence()
		const errored = await resumeExecutor(makeDeps(answerLlm, answerPersistence, guild), parkedCheckpoint, { guildPath: '/guild', parkedAnswer: { question: 'Which database?', answer: 'postgres', toolCallId: 'ask_1' } })

		expect(errored.status).toBe('error')
		expect(answerPersistence.state.deleteCheckpointCalls).toBe(0)
		const errorCheckpoint = answerPersistence.state.checkpoints[answerPersistence.state.checkpoints.length - 1]
		if (errorCheckpoint === undefined) throw new Error('expected the kept error checkpoint')
		expect(errorCheckpoint.parkedAsk).toBeUndefined()
		const toolMessages = errorCheckpoint.frames[0]?.roleState.history.filter((message) => message.role === 'tool') ?? []
		expect(toolMessages.map((message) => message.tool_call_id)).toEqual(['ask_1', 'f1'])
		expect(toolMessages[0]?.content).toBe('{"question":"Which database?","answer":"postgres"}')
		expect(toolMessages[1]?.content).toContain('the endpoint is down')

		const retryLlm = new FakeLlm()
		retryLlm.responses = [success([{ id: 'f2', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'recovered' }) } }])]
		const recovered = await resumeExecutor(makeDeps(retryLlm, makeFakePersistence(), guild), errorCheckpoint, { guildPath: '/guild', operatorNote: 'The operator resumed this run after a failure. Message from the operator: carry on' })

		expect(recovered.status).toBe('success')
	})

	test('a parked checkpoint resumed without an answer, or with a mismatched one, fails fast', async () => {
		const guild = buildParkGuild()
		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askToolCall('ask_1', 'Which database?')])]
		const parkedPersistence = makeFakePersistence()
		await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), { runId: 'r-mismatch', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement', queueTracked: true })
		const checkpoint = parkedPersistence.state.checkpoints[parkedPersistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a parked checkpoint')

		const noAnswer = makeDeps(new FakeLlm(), makeFakePersistence(), guild)
		await expect(resumeExecutor(noAnswer, checkpoint, { guildPath: '/guild' })).rejects.toThrow('must be resumed with its answer')

		const wrongQuestion = makeDeps(new FakeLlm(), makeFakePersistence(), guild)
		await expect(resumeExecutor(wrongQuestion, checkpoint, { guildPath: '/guild', parkedAnswer: { question: 'Something else?', answer: 'postgres', toolCallId: 'ask_1' } })).rejects.toThrow('does not match the parked question')

		const wrongCall = makeDeps(new FakeLlm(), makeFakePersistence(), guild)
		await expect(resumeExecutor(wrongCall, checkpoint, { guildPath: '/guild', parkedAnswer: { question: 'Which database?', answer: 'postgres', toolCallId: 'other_call' } })).rejects.toThrow('does not match the parked call')

		const wrongPath = makeDeps(new FakeLlm(), makeFakePersistence(), guild)
		await expect(resumeExecutor(wrongPath, checkpoint, { guildPath: '/guild', clarificationAnswer: { id: 'answer-x', question: 'Which database?', answer: 'postgres' } })).rejects.toThrow('has a parked ask')
	})

	test('a boot-resumed run stays untracked: its pre-write ask blocks instead of parking', async () => {
		const guild = buildParkGuild()
		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askToolCall('ask_1', 'Which database?')])]
		const parkedPersistence = makeFakePersistence()
		await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), { runId: 'r-boot', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement', queueTracked: true })
		const checkpoint = parkedPersistence.state.checkpoints[parkedPersistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a parked checkpoint')
		const { parkedAsk: _parkedAsk, ...unparkedCheckpoint } = checkpoint

		const human = recordingHumanBackend()
		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([askToolCall('ask_2', 'Which database?')]), success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'done' }) } }])]
		const resumeDeps = makeDeps(resumeLlm, makeFakePersistence(), guild)
		resumeDeps.humanBackend = human

		const meta = await resumeExecutor(resumeDeps, unparkedCheckpoint, { guildPath: '/guild' })

		expect(meta.status).toBe('success')
		expect(human.questions).toEqual([{ question: 'Which database?', context: undefined }])
	})

	test('an error resume stays untracked: its pre-write ask blocks instead of parking', async () => {
		const guild = buildParkGuild()
		const parkedLlm = new FakeLlm()
		parkedLlm.responses = [success([askToolCall('ask_1', 'Which database?')])]
		const parkedPersistence = makeFakePersistence()
		await runExecutor(makeDeps(parkedLlm, parkedPersistence, guild), { runId: 'r-error-resume', guildPath: '/guild', task: 'do it', effort: 'standard', involvement: 'early-engagement', queueTracked: true })
		const checkpoint = parkedPersistence.state.checkpoints[parkedPersistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected a parked checkpoint')
		const { parkedAsk: _parkedAsk, ...unparkedCheckpoint } = checkpoint

		const human = recordingHumanBackend()
		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [success([askToolCall('ask_2', 'Which database?')]), success([{ id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'done' }) } }])]
		const resumeDeps = makeDeps(resumeLlm, makeFakePersistence(), guild)
		resumeDeps.humanBackend = human

		const meta = await resumeExecutor(resumeDeps, unparkedCheckpoint, { guildPath: '/guild', operatorNote: 'The operator resumed this run after a failure. Message from the operator: carry on' })

		expect(meta.status).toBe('success')
		expect(human.questions).toEqual([{ question: 'Which database?', context: undefined }])
	})

	test('a resumed run that ends in error also keeps its checkpoint, so it stays resumable', async () => {
		const uninterrupted = await driveUninterruptedRun()
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		// The resumed coder re-enters first (its frame's own turn), then the orchestrator continues and finishes with the error — the terminal error keeps the checkpoint.
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([{
				id: 'f2',
				type: 'function',
				function: { name: 'finish', arguments: JSON.stringify({ status: 'error', summary: 'still broken', error: { kind: 'llm_unavailable', message: 'connection refused' } }) },
			}]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await resumeExecutor(deps, checkpoint, resumeOptions)

		expect(meta.status).toBe('error')
		expect(persistence.state.deleteCheckpointCalls).toBe(0)
	})

	test('a resumed run keeps the logging level recorded on its checkpoint entry frame', async () => {
		const uninterrupted = await driveUninterruptedRun()
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')
		const entryFrame = checkpoint.frames[0]
		if (entryFrame === undefined) throw new Error('expected an entry frame')
		entryFrame.logLevel = 'standard'

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await resumeExecutor(deps, checkpoint, resumeOptions)

		expect(meta.logLevel).toBe('standard')
		expect(persistence.state.metas.length).toBe(2)
		expect(persistence.state.metas[0]?.logLevel).toBe('standard')
		expect(persistence.state.meta?.logLevel).toBe('standard')
	})

	test('a checkpoint without a recorded logging level resumes at full detail', async () => {
		const uninterrupted = await driveUninterruptedRun()
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')
		const entryFrame = checkpoint.frames[0]
		if (entryFrame === undefined) throw new Error('expected an entry frame')
		expect(entryFrame.logLevel).toBeUndefined()

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await resumeExecutor(deps, checkpoint, resumeOptions)

		expect(meta.logLevel).toBe('full')
		expect(persistence.state.meta?.logLevel).toBe('full')
	})

	test('an explicit resume stamps the operator note on run_resumed and into the resumed leaf history before its first LLM call', async () => {
		const uninterrupted = await driveUninterruptedRun()
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await resumeExecutor(deps, checkpoint, { ...resumeOptions, operatorNote: 'The operator resumed this run after a failure. Message from the operator: carry on' })

		const resumedEvent = persistence.state.events.find((e) => e.type === 'run_resumed')
		expect(resumedEvent).toBeDefined()
		const resumedPayload = defined(resumedEvent, 'run_resumed event').payload
		expect(isRecord(resumedPayload)).toBe(true)
		if (isRecord(resumedPayload)) expect(resumedPayload['operatorNote']).toBe('The operator resumed this run after a failure. Message from the operator: carry on')
		// The note is the last message of the first post-resume request (the re-entered coder's turn).
		const firstCall = defined(persistence.state.events.find((e) => e.type === 'llm_call'), 'first llm_call event')
		const callPayload = firstCall.payload
		expect(isRecord(callPayload)).toBe(true)
		if (isRecord(callPayload)) {
			const sent = callPayload['sent']
			expect(Array.isArray(sent)).toBe(true)
			if (Array.isArray(sent)) {
				const noteMessage = sent[sent.length - 1]
				expect(isRecord(noteMessage)).toBe(true)
				if (isRecord(noteMessage)) {
					expect(noteMessage['role']).toBe('user')
					expect(noteMessage['content']).toBe('The operator resumed this run after a failure. Message from the operator: carry on')
				}
			}
		}
		// The note rides the same persisted history every message uses: the resumed run's own checkpoints carry it (on the leaf frame it was injected into).
		const postResumeCheckpoint = persistence.state.checkpoints[0]
		if (postResumeCheckpoint === undefined) throw new Error('expected a post-resume checkpoint')
		const noteInHistory = postResumeCheckpoint.frames.some((frame) => frame.roleState.history.some((message) => message.role === 'user' && message.content === 'The operator resumed this run after a failure. Message from the operator: carry on'))
		expect(noteInHistory).toBe(true)
	})

	test('the operator note lands after a suspended turn\'s recorded tool result, never between the agent call and its result', async () => {
		// The error-run checkpoint shape: the child already returned, so the root's suspension carries its recorded card and the resume re-enters the root alone.
		const uninterrupted = await driveUninterruptedRun()
		const checkpoint = postChildCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the post-child checkpoint')
		expect(checkpoint.frames.length).toBe(1)
		expect(checkpoint.frames[0]?.pending?.childCard).toBeDefined()

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [success([finishToolCall('f2', 'parent done')])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		await resumeExecutor(deps, checkpoint, { ...resumeOptions, operatorNote: 'The operator resumed this run after a failure. Message from the operator: the child already finished; summarize' })

		const firstCall = defined(persistence.state.events.find((e) => e.type === 'llm_call'), 'first llm_call event')
		const callPayload = firstCall.payload
		expect(isRecord(callPayload)).toBe(true)
		if (isRecord(callPayload)) {
			const sent = callPayload['sent']
			expect(Array.isArray(sent)).toBe(true)
			if (Array.isArray(sent)) {
				// The sent slice must read agent tool_calls → tool result → note: a user message between the assistant call and its result would be a malformed request on strict endpoints.
				const assistantCall = sent[0]
				const toolResult = sent[1]
				const noteMessage = sent[2]
				expect(isRecord(assistantCall) && Array.isArray(assistantCall['tool_calls'])).toBe(true)
				expect(isRecord(toolResult) && toolResult['role'] === 'tool').toBe(true)
				expect(isRecord(noteMessage) && noteMessage['role'] === 'user').toBe(true)
			}
		}
	})

	test('the first post-resume request picks the note up through the delta protocol: a sliced sent list still carries it', async () => {
		// A run that errors on the root's SECOND llm call, so the checkpointed role carries a delta baseline from the first: the resumed request must slice from that baseline and still contain the note.
		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([agentToolCall('a1', 'coder', 'subtask')]),
			success([finishToolCall('f1', 'child done')]),
			{ kind: 'llm_unavailable', message: 'connection refused' },
		]
		const originalPersistence = makeFakePersistence()
		await runExecutor(makeDeps(llm, originalPersistence, guild), { runId: 'r-delta', ...resumeOptions, task: 'do it', effort: 'quick', involvement: 'early-engagement' })
		const checkpoint = originalPersistence.state.checkpoints[originalPersistence.state.checkpoints.length - 1]
		if (checkpoint === undefined) throw new Error('expected the final checkpoint')
		expect(checkpoint.frames[0]?.pending).toBeUndefined()

		const resumedGuild = buildDelegationGuild()
		const resumedLlm = new FakeLlm()
		resumedLlm.responses = [success([finishToolCall('f2', 'parent done')])]
		const persistence = makeFakePersistence()
		const deps = makeDeps(resumedLlm, persistence, resumedGuild)

		await resumeExecutor(deps, checkpoint, { ...resumeOptions, operatorNote: 'The operator resumed this run after a failure. Message from the operator: carry on' })

		const firstCall = defined(persistence.state.events.find((e) => e.type === 'llm_call'), 'first llm_call event')
		const callPayload = firstCall.payload
		expect(isRecord(callPayload)).toBe(true)
		if (isRecord(callPayload)) {
			// sentFrom 2 is the pre-error baseline: the event is a delta slice, not a full snapshot, and the note rides the slice as its last message.
			expect(callPayload['sentFrom']).toBe(2)
			expect(callPayload['messageCount']).toBe(5)
			const sent = callPayload['sent']
			expect(Array.isArray(sent)).toBe(true)
			if (Array.isArray(sent)) {
				expect(sent.length).toBe(3)
				const noteMessage = sent[2]
				expect(isRecord(noteMessage)).toBe(true)
				if (isRecord(noteMessage)) {
					expect(noteMessage['role']).toBe('user')
					expect(noteMessage['content']).toBe('The operator resumed this run after a failure. Message from the operator: carry on')
				}
			}
		}
	})

	test('the note is delivered even when the resumed turn terminates without an LLM request (a finish among the remaining calls)', async () => {
		// The error-run checkpoint shape where the root's interrupted turn was batched [agent, finish]: the child's card is recorded, and the turn's remaining call is the finish — the resumed role terminates without a further LLM request, so the loop-entry injection alone would silently drop the note.
		const finishCall: ToolCall = { id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'success', summary: 'wrapped up' }) } }
		const checkpoint: RunCheckpoint = {
			version: 3,
			runId: 'r-batched',
			startTime: '2026-01-01T00:00:00.000Z',
			registryCounter: 1,
			frames: [
				{
					roleId: 'orchestrator-0-1',
					roleName: 'orchestrator',
					depth: 0,
					task: 'do it',
					roleState: {
						protectedPrefixLength: 2,
						history: [
							{ role: 'system', content: 'prompt' },
							{ role: 'user', content: 'do it' },
							{ role: 'assistant', content: '', tool_calls: [agentToolCall('a1', 'coder', 'subtask'), finishCall] },
						],
						lastPromptTokens: 10,
						recentCompactionPromptTokens: [],
						recentToolCalls: [],
						toolCallCount: 1,
						generatedTokens: 5,
						contextExceededAttempts: 0,
						loopCheckToolCallWatermark: 0,
						loopCheckTokenWatermark: 0,
					},
					pending: {
						toolCalls: [agentToolCall('a1', 'coder', 'subtask'), finishCall],
						index: 0,
						callId: 'tool:a1',
						parentCallId: 'role:orchestrator-0-1',
						childCard: { status: 'success', summary: 'child done' },
					},
				},
			],
		}

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)

		const meta = await resumeExecutor(deps, checkpoint, { ...resumeOptions, operatorNote: 'The operator resumed this run after a failure. Message from the operator: the child already finished; wrap up' })

		// The turn completed from the recorded card and the remaining finish — no LLM request was needed, and the note still reached the conversation.
		expect(llm.calls).toBe(0)
		expect(meta.status).toBe('success')
		expect(meta.result).toEqual({ status: 'success', summary: 'wrapped up' })
		// The checkpoint fixture's roleState is the live object the resumed engine mutated: all tool results precede the note, so the assistant turn is closed before the note lands.
		const frame = defined(checkpoint.frames[0], 'resumed frame')
		const history = frame.roleState.history
		expect(history.length).toBe(6)
		const assistantMessage = history[2]
		const agentResult = history[3]
		const finishResult = history[4]
		const noteMessage = history[5]
		expect(assistantMessage?.tool_calls?.length).toBe(2)
		expect(agentResult?.role).toBe('tool')
		expect(finishResult?.role).toBe('tool')
		expect(noteMessage?.role).toBe('user')
		expect(noteMessage?.content).toBe('The operator resumed this run after a failure. Message from the operator: the child already finished; wrap up')
	})

	test('a twice-errored run stays resumable throughout and only its final success deletes the checkpoint', async () => {
		const guild = buildLoadedGuild(
			{ main: { systemPrompt: 'p', tools: ['finish'] } },
			'main',
		)
		const errorFinish: ToolCall = { id: 'f1', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ status: 'error', summary: 'the endpoint is down', error: { kind: 'llm_unavailable', message: 'connection refused' } }) } }
		const originalLlm = new FakeLlm()
		originalLlm.responses = [success([errorFinish])]
		const originalPersistence = makeFakePersistence()
		const originalMeta = await runExecutor(makeDeps(originalLlm, originalPersistence, guild), { runId: 'r-twice', ...resumeOptions, task: 'do it', effort: 'standard', involvement: 'early-engagement' })
		expect(originalMeta.status).toBe('error')
		expect(originalPersistence.state.deleteCheckpointCalls).toBe(0)

		// First resume: errors again — the checkpoint is kept and the note is stamped on the resume boundary.
		const firstCheckpoint = originalPersistence.state.checkpoints[originalPersistence.state.checkpoints.length - 1]
		if (firstCheckpoint === undefined) throw new Error('expected the original run checkpoint')
		const firstResumeLlm = new FakeLlm()
		firstResumeLlm.responses = [success([errorFinish])]
		const firstResumePersistence = makeFakePersistence()
		const firstResumeMeta = await resumeExecutor(makeDeps(firstResumeLlm, firstResumePersistence, guild), firstCheckpoint, { ...resumeOptions, operatorNote: 'The operator resumed this run after a failure. Message from the operator: try again' })
		expect(firstResumeMeta.status).toBe('error')
		expect(firstResumeMeta.runId).toBe('r-twice')
		expect(firstResumeMeta.startTime).toBe(originalMeta.startTime)
		expect(firstResumePersistence.state.deleteCheckpointCalls).toBe(0)
		const resumedEvent = firstResumePersistence.state.events.find((e) => e.type === 'run_resumed')
		const resumedPayload = defined(resumedEvent, 'run_resumed event').payload
		if (isRecord(resumedPayload)) expect(resumedPayload['operatorNote']).toBe('The operator resumed this run after a failure. Message from the operator: try again')

		// Second resume — from the resumed run's own last checkpoint — succeeds, and only then is the checkpoint deleted.
		const secondCheckpoint = firstResumePersistence.state.checkpoints[firstResumePersistence.state.checkpoints.length - 1]
		if (secondCheckpoint === undefined) throw new Error('expected the first resume checkpoint')
		const secondResumeLlm = new FakeLlm()
		secondResumeLlm.responses = [success([finishToolCall('f2', 'finally done')])]
		const secondResumePersistence = makeFakePersistence()
		const secondResumeMeta = await resumeExecutor(makeDeps(secondResumeLlm, secondResumePersistence, guild), secondCheckpoint, { ...resumeOptions, operatorNote: 'The operator resumed this run again. Message from the operator: retry once more' })
		expect(secondResumeMeta.status).toBe('success')
		expect(secondResumeMeta.runId).toBe('r-twice')
		expect(secondResumeMeta.startTime).toBe(originalMeta.startTime)
		expect(secondResumePersistence.state.deleteCheckpointCalls).toBe(1)
	})

	test('resume restores the checkpoint base and never re-reads the workspace git state', async () => {
		const uninterrupted = await driveUninterruptedRun()
		const checkpoint = midDescentCheckpoint(uninterrupted.checkpoints)
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')
		checkpoint.baseHash = 'restored-hash'

		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		let gitStateReads = 0
		deps.readWorkspaceGitState = async () => {
			gitStateReads++
			return { isRepository: false, unbornHead: false, uncommittedPaths: [] }
		}

		await resumeExecutor(deps, checkpoint, resumeOptions)

		expect(deps.baseTracker.baseHash).toBe('restored-hash')
		expect(gitStateReads).toBe(0)
	})

	test('the git notice is injected once on a fresh repository run and not re-injected on resume', async () => {
		const guild = buildDelegationGuild()
		const llm = new FakeLlm()
		llm.responses = [
			success([agentToolCall('a1', 'coder', 'subtask')]),
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const persistence = makeFakePersistence()
		const deps = makeDeps(llm, persistence, guild)
		deps.readWorkspaceGitState = async () => ({ isRepository: true, unbornHead: false, headHash: 'abcdef1234567890', uncommittedPaths: [] })

		await runExecutor(deps, { runId: 'r-notice', ...resumeOptions, task: 'do it', effort: 'quick', involvement: 'early-engagement' })

		const checkpoint = persistence.state.checkpoints[1]
		if (checkpoint === undefined) throw new Error('expected the mid-descent checkpoint')
		const carriesNotice = (content: string | undefined): boolean => typeof content === 'string' && content.includes('clean at abcdef1')
		const entryHistory = checkpoint.frames[0]?.roleState.history ?? []
		expect(entryHistory.filter((message) => carriesNotice(message.content)).length).toBe(1)

		const resumeLlm = new FakeLlm()
		resumeLlm.responses = [
			success([finishToolCall('f1', 'child done')]),
			success([finishToolCall('f2', 'parent done')]),
		]
		const resumePersistence = makeFakePersistence()
		const resumeDeps = makeDeps(resumeLlm, resumePersistence, buildDelegationGuild())
		let gitStateReads = 0
		resumeDeps.readWorkspaceGitState = async () => {
			gitStateReads++
			return { isRepository: true, unbornHead: false, headHash: 'abcdef1234567890', uncommittedPaths: [] }
		}

		await resumeExecutor(resumeDeps, checkpoint, resumeOptions)

		expect(gitStateReads).toBe(0)
		const postResume = resumePersistence.state.checkpoints[0]
		if (postResume === undefined) throw new Error('expected a post-resume checkpoint')
		const postHistory = postResume.frames[0]?.roleState.history ?? []
		expect(postHistory.filter((message) => carriesNotice(message.content)).length).toBe(1)
	})
})
