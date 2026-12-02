import { createCheckpointRecorder, isRunCheckpoint, type CheckpointRecorder, type RunCheckpoint } from './checkpoint.js'
import type { ContextPressureTracker } from './context/index.js'
import type { HumanBackend } from './human-backend.js'
import type { LoadedGuild } from './loader.js'
import { createRunBaseTracker, type RunBaseTracker } from './base-state.js'
import { createRunParkTracker, type RunParkTracker } from './park-state.js'
import { createRoleRegistry, type RoleRegistry } from './role-registry.js'
import type { RoleSnapshot, RoleSnapshotStore } from './role-snapshot.js'
import type { ReadPriorRootSnapshot, RootSnapshot, RootSnapshotStore } from './root-snapshot.js'
import type { SubprocessRunner } from './subprocess.js'
import type { GuildConfig, LlmCallResult, SuspensionCategory, ToolManifest, ToolResult } from './types.js'
import type { RoleState } from './state.js'
import type { ImageProcessor, ImageStore } from './images/index.js'
import type { ImageReference } from './types.js'
import { isImageReference } from './images/image-reference.js'
import { createToolPlatform, type RunToolScope, type ToolPlatform } from './tools/index.js'

export function defined<T>(value: T | undefined, label: string): T {
	if (value === undefined) throw new Error(`${label} is missing`)
	return value
}

// The scripted subprocess runner shared by the git and executor tests: it records every call and returns the outcome scripted for that call's position, defaulting to a clean exit 0 with empty streams once the script is exhausted.
export interface ScriptedSubprocessOutcome {
	exitCode?: number | null
	stdout?: string
	stderr?: string
	timedOut?: boolean
	throwMessage?: string
}

export interface RecordedRunnerCall {
	command: readonly string[]
	cwd: string
	timeoutMs: number
}

export function makeScriptedRunner(script: ScriptedSubprocessOutcome[]): SubprocessRunner & { calls: RecordedRunnerCall[] } {
	const calls: RecordedRunnerCall[] = []
	const runner: SubprocessRunner & { calls: RecordedRunnerCall[] } = async (options) => {
		calls.push(options)
		const scripted = script[calls.length - 1] ?? {}
		if (scripted.throwMessage !== undefined) throw new Error(scripted.throwMessage)
		return {
			exitCode: scripted.exitCode !== undefined ? scripted.exitCode : 0,
			stdout: scripted.stdout ?? '',
			stderr: scripted.stderr ?? '',
			timedOut: scripted.timedOut ?? false,
		}
	}
	runner.calls = calls
	return runner
}

// Yields to the event loop so a test can probe that a promise has not settled without sleeping on a real timer: each await drains the whole microtask queue (including microtasks queued while draining), so any settlement the code under test could have performed in the async flow has run by the time this returns. No macrotask ever runs — for code whose promises settle only through explicit calls and never timers, a real-timer grace wait adds latency without adding coverage.
export async function flushMicrotasks(): Promise<void> {
	for (let turn = 0; turn < 3; turn++) await Promise.resolve()
}

export function toolData<T>(result: ToolResult, guard: (value: unknown) => value is T): T {
	if (result.kind !== 'success') throw new Error(`expected a success tool result, got ${result.kind}`)
	if (!guard(result.data)) throw new Error('tool result data did not match the expected shape')
	return result.data
}

export const stubHumanBackend: HumanBackend = {
	ask: async () => 'use your best judgement',
}

export interface RecordingHumanBackend extends HumanBackend {
	questions: Array<{ question: string; context?: string; assistantFallback?: string }>
}

export function recordingHumanBackend(): RecordingHumanBackend {
	const questions: Array<{ question: string; context?: string; assistantFallback?: string }> = []
	return {
		questions,
		ask: async (question: string, _invocation, presentation): Promise<string> => {
			questions.push({
				question,
				context: presentation.context,
				...(presentation.assistantFallback !== undefined ? { assistantFallback: presentation.assistantFallback } : {}),
			})
			return 'use your best judgement'
		},
	}
}

export function withTool(guild: LoadedGuild, manifest: ToolManifest, manifestPath?: string): LoadedGuild {
	const tools = { ...guild.tools, [manifest.name]: manifest }
	const config: GuildConfig = {
		...guild.config,
		tools: manifestPath !== undefined ? [...guild.config.tools, manifestPath] : guild.config.tools,
	}
	return { config, deployment: guild.deployment, prompts: guild.prompts, tools }
}

export interface FakeCheckpointSink {
	recorder: CheckpointRecorder
	checkpoints: RunCheckpoint[]
}

// A real recorder over an in-memory sink. The recorder passes live references to writeCheckpoint, so the sink deep-copies through JSON to freeze each write as made — and re-validates the copy, so every test using this fixture also proves the recorder's output passes the resume-time guard. parkTracker may be passed when the test drives the engine's park path, so the recorder and the engine dependencies share the run-scoped state.
// An in-memory RoleSnapshotStore mirroring the on-disk leaf: writes and reads key on the role instance id, list projects the summaries. Tests that assert on continuation seeding read the snapshots directly.
export function createFakeRoleSnapshotStore(): RoleSnapshotStore {
	const snapshots = new Map<string, RoleSnapshot>()
	return {
		write(input) {
			snapshots.set(input.roleId, { version: 1, runId: 'test-run', ...input })
		},
		read(roleId) {
			return snapshots.get(roleId) ?? null
		},
		list() {
			return [...snapshots.values()].map((snapshot) => ({
				roleId: snapshot.roleId,
				roleName: snapshot.roleName,
				depth: snapshot.depth,
				parentRoleId: snapshot.parentRoleId,
				finishedAt: snapshot.finishedAt,
			}))
		},
	}
}

export interface FakeRootSnapshots {
	store: RootSnapshotStore
	readPriorRootSnapshot: ReadPriorRootSnapshot
	snapshots: Map<string, RootSnapshot>
}

// An in-memory root-snapshot store bound to one writing run plus the cross-run reader a continuation uses. Tests read `snapshots` directly to assert what the entry role wrote or to seed a prior run.
export function createFakeRootSnapshots(runId: string = 'test-run'): FakeRootSnapshots {
	const snapshots = new Map<string, RootSnapshot>()
	const store: RootSnapshotStore = {
		write(input) {
			snapshots.set(runId, { ...input, version: 1, runId })
		},
		read() {
			return snapshots.get(runId) ?? null
		},
	}
	return {
		store,
		readPriorRootSnapshot: (targetRunId) => snapshots.get(targetRunId) ?? null,
		snapshots,
	}
}

export function createFakeCheckpointRecorder(roleRegistry: RoleRegistry, contextPressureTracker: ContextPressureTracker, parkTracker?: RunParkTracker, baseTracker?: RunBaseTracker, runId: string = 'test-run'): FakeCheckpointSink {
	const checkpoints: RunCheckpoint[] = []
	const recorder = createCheckpointRecorder({
		writeCheckpoint: (checkpoint) => {
			const copy: unknown = JSON.parse(JSON.stringify(checkpoint))
			if (!isRunCheckpoint(copy)) throw new Error('checkpoint recorder produced a checkpoint its own guard rejects')
			checkpoints.push(copy)
		},
		runId,
		startTime: '2026-01-01T00:00:00.000Z',
		roleRegistry,
		contextPressureTracker,
		parkTracker: parkTracker ?? createRunParkTracker(),
		baseTracker: baseTracker ?? createRunBaseTracker(),
	})
	return { recorder, checkpoints }
}

export interface FixtureToolPlatformInput {
	workspaceRoot?: string
	subprocessRunner?: SubprocessRunner
	maxToolOutputChars?: number
	supportsImageInput?: boolean
	imageStore?: ImageStore
	imageProcessor?: ImageProcessor
}

const FIXTURE_MAX_TOOL_OUTPUT_CHARS = 50_000

// A fixture must never reach a real subprocess: constructing the platform is safe, but dispatching run_shell, test, or typecheck reaches this runner and fails loudly instead of spawning.
function createUnconfiguredSubprocessRunner(): SubprocessRunner {
	return async () => {
		throw new Error('subprocess not configured for this fixture tool platform; inject a scripted runner')
	}
}

function createFixtureImageStore(): ImageStore {
	const reference: ImageReference = { sha256: '0'.repeat(64), mimeType: 'image/png', width: 1, height: 1 }
	return {
		put: () => reference,
		read: () => 'data:image/png;base64,AAAA',
		has: () => true,
		verify: () => undefined,
		validate: () => undefined,
	}
}

function createFixtureImageProcessor(): ImageProcessor {
	return {
		runtimeAvailable: () => true,
		processImage: async (_bytes, policy) => ({
			kind: 'success',
			dataUrl: 'data:image/png;base64,AAAA',
			mimeType: 'image/png',
			width: 1,
			height: 1,
			originalWidth: 1,
			originalHeight: 1,
			originalFormat: 'png',
			resized: false,
			detail: policy.detail,
		}),
	}
}

export function createFixtureToolPlatform(input: FixtureToolPlatformInput = {}): ToolPlatform {
	const runId = 'run-19700101-000000'
	const runsBaseDir = '/fixture/runs'
	return createToolPlatform({
		workspaceRoot: input.workspaceRoot ?? '/fixture/workspace',
		defaultToolTimeoutSeconds: 30,
		runsBaseDir,
		runId,
		logPath: `${runsBaseDir}/${runId}/log.jsonl`,
		maxToolOutputChars: input.maxToolOutputChars ?? FIXTURE_MAX_TOOL_OUTPUT_CHARS,
		supportsImageInput: input.supportsImageInput ?? false,
	}, {
		subprocessRunner: input.subprocessRunner ?? createUnconfiguredSubprocessRunner(),
		imageStore: input.imageStore ?? createFixtureImageStore(),
		imageProcessor: input.imageProcessor ?? createFixtureImageProcessor(),
	})
}

export function createEmptyRoleState(overrides: Partial<RoleState> = {}): RoleState {
	return {
		history: [],
		protectedPrefixLength: 2,
		lastPromptTokens: 0,
		recentCompactionPromptTokens: [],
		recentToolCalls: [],
		toolCallCount: 0,
		generatedTokens: 0,
		contextExceededAttempts: 0,
		loopCheckToolCallWatermark: 0,
		loopCheckTokenWatermark: 0,
		...overrides,
	}
}

export function createFixtureRunScope(overrides: Partial<RunToolScope> = {}): RunToolScope {
	return {
		spawnAgent: async () => ({ kind: 'card', card: { status: 'success', summary: '' } }),
		continueAgent: async () => ({ kind: 'card', card: { status: 'success', summary: '' } }),
		roleState: createEmptyRoleState(),
		humanBackend: stubHumanBackend,
		roleRegistry: createRoleRegistry(),
		ownRoleId: 'fixture-0-0',
		appendLog: () => undefined,
		parkTracker: createRunParkTracker(),
		baseTracker: createRunBaseTracker(),
		contextWindow: 1000,
		manifestNames: new Set(),
		...overrides,
	}
}

export function createNoopCheckpointRecorder(): CheckpointRecorder {
	return {
		registerFrame: () => undefined,
		unregisterFrame: () => undefined,
		setPending: () => undefined,
		setPendingChildCard: () => undefined,
		setPendingInterlude: () => undefined,
		setPendingOperatorRequests: () => undefined,
		setSuspension: () => undefined,
		setOperatorPause: () => undefined,
		hasActiveHandler: () => false,
		pendingInterludeTrigger: () => undefined,
		write: () => true,
		writeSuspension: () => true,
		writePause: () => true,
		freeze: () => undefined,
		unfreeze: () => undefined,
	}
}

export function createProviderFailure(category: SuspensionCategory = 'billing', overrides: Partial<Extract<LlmCallResult, { kind: 'provider_failure' }>> = {}): Extract<LlmCallResult, { kind: 'provider_failure' }> {
	return { kind: 'provider_failure', category, message: 'The model provider failed', attempts: 1, partialOutput: false, ...overrides }
}

export interface FakeImageStore extends ImageStore {
	seed(reference: ImageReference, dataUrl: string): void
}

export function createFakeImageStore(): FakeImageStore {
	const images = new Map<string, string>()
	const referencesByDataUrl = new Map<string, ImageReference>()
	return {
		put(dataUrl, mimeType) {
			const reference = referencesByDataUrl.get(dataUrl)
			if (reference === undefined) throw new Error('fake image store: no seeded image for this data URL')
			if (reference.mimeType !== mimeType) throw new Error('fake image store: mime type mismatch')
			images.set(reference.sha256, dataUrl)
			return { sha256: reference.sha256, mimeType: reference.mimeType, width: reference.width, height: reference.height }
		},
		read(reference) {
			const dataUrl = images.get(reference.sha256)
			if (dataUrl === undefined) throw new Error(`fake image store: image ${reference.sha256} is unavailable`)
			return dataUrl
		},
		has(reference) {
			return isImageReference(reference) && images.has(reference.sha256)
		},
		verify(reference) {
			if (!isImageReference(reference)) throw new Error('invalid image reference')
			if (!images.has(reference.sha256)) throw new Error(`fake image store: image ${reference.sha256} is unavailable`)
		},
		validate(reference) {
			if (!isImageReference(reference)) throw new Error('invalid image reference')
		},
		seed(reference, dataUrl) {
			if (!isImageReference(reference)) throw new Error('invalid image reference')
			images.set(reference.sha256, dataUrl)
			referencesByDataUrl.set(dataUrl, reference)
		},
	}
}
