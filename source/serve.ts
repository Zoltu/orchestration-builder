
import * as path from 'node:path'

import { createWebServer } from './web/server.js'
import { createBootstrapFailureHandler } from './web/bootstrap-failure.js'
import { createBuildInfoReader } from './web/build-info.js'
import { createSnapshotCache } from './web/snapshot-cache.js'
import { createRunListCache } from './web/run-list-cache.js'
import { createRunDiagnostics, RUN_DIAGNOSTICS_LOG_TAIL_BYTES } from './web/run-diagnostics.js'
import { createFlowFeedResponder } from './web/static/ts/flow-feed/index.js'
import { createRunListFeedResponder } from './web/static/ts/run-list-feed/index.js'
import { createStreamHub } from './web/stream-hub.js'
import { createTaskSummarizer, shouldWriteCompletionSummary, type TaskSummarizer } from './summarize.js'
import { writeFileAtomically, applyDeploymentOverride, applyLogLevel, createAppendLog, createBunImageProcessor, createBunSubprocessRunner, createCompletionHealthProbe, createDeleteCheckpoint, createDeletePauseRequest, createDeltaChannel, createDockerSecretReader, createGuildLoader, createImageStore, imageStoreDirectoryForRunsBase, createInterruptChannel, createInterruptQueue, createLlmCaller, createLlmFetch, createListCurrentRunIds, createListRunIds, createModelInfoProbe, createObservedLlmCaller, createOperatorPauseChannel, createOperatorPauseQueue, createProviderAutoResumeCoordinator, createProviderRecovery, createReadPauseRequestById, createReadPauseStateById, createReadPriorRootSnapshot, createReadProjectDoc, createReadProjectSettings, createReadQueueText, createReadRunCheckpointById, createReadRunFormat, createReadRunLogTextFrom, createReadRunLogTail, createReadRunLogEvents, createReadRunLogAgentText, createMaterializeRunLogEvent, createMaterializeRunLogEventById, createReadRunMetaById, createReadRunMetaTextById, createReadRunPlanById, createReadRunSnapshotById, createReadRunSnapshotStats, createReadRunSummaryById, createReadTaskThreadSummaryTextById, createWriteTaskThreadSummaryTextById, createReadRunSummaryStats, createReadWorkspaceGitState, createResumeClarificationRun, createResumeErroredOrSuspendedRun, createResumeSuspendedRunAutomatically, createResumeParkedRun, createResumeYieldedRun, createReadWriteCapableStartedById, createRoleSnapshotStore, createRootSnapshotStore, createRunBaseTracker, createRunCheckpointExists, createRunDirectory, createRunDirectoryExists, createRunState, createRunSubmission, createSleep, createStateInvalidationChannel, createTaskQueue, createTerminatePausedRun, createTimeoutScheduler, createToolPlatform, createWebHumanBackend, createWriteCheckpoint, createWriteMeta, createWritePauseRequest, createWriteProjectSettings, createWriteQueueText, createWriteRunSummary, ensureOrchestrationGitExcluded, entryFrameLogLevel, generateRunId, HEALTH_PROBE_TIMEOUT_MS, llmUsagePayload, LOG_FILE_NAME, MODEL_PROBE_TIMEOUT_MS, nodeGitExcludeFilesystem, parseModelInfo, reconcileRunsOnStartup, isRunQueuedForResume, resolveDeploymentConfig, resolveDeploymentOverride, resolveKagiApiKey, resolveSecret, resumeExecutor, runExecutor, validateDeploymentFileConfig, validateDeploymentRoleReferences, validateHandlerRolesAreReadOnly, ConfigurationError, ValidationError, type AppendLog, type DeltaChannel, type ExecutorDependencies, type ImageProcessor, type ImageStore, type InterruptChannel, type InvolvementLevel, type LoadedGuild, type LlmCaller, type LogLevel, type ModelApiProbe, type OperatorPauseChannel, type ProviderHealth, type ResumeRun, type RunCheckpoint, type StartRun, type WebHumanBackend } from './executor/index.js'
import { createAppendThreadJournal, createAppendThreadJournalCursor, createReadRunLogStat, createReadThreadJournalText, createTaskThreadCoreReader, createTaskThreadReader, createTaskThreadSummarizer, createThreadJournalStore, createWriteThreadJournalText, type ThreadJournalStore } from './task-thread/index.js'
import { createRunLogDisplayMaterializer as createRunLogDisplayMaterializerForRun, readAgentIndexEvents as readAgentIndexEventsFromDisk } from './run-log/store/index.js'

const DEPLOYMENT_FILE_ENV_VAR = 'ORCHESTRATOR_DEPLOYMENT_FILE'
const PORT_ENV_VAR = 'PORT'
const WORKSPACE_ROOT_ENV_VAR = 'WORKSPACE_ROOT'
const PAGE_TITLE_ENV_VAR = 'ORCHESTRATOR_TITLE'
const DEFAULT_PAGE_TITLE = 'Adaptive Orchestrator'
// Docker secrets mount at /run/secrets; the orchestrator and tool keys can also arrive as plain environment variables (see resolveSecret).
const DOCKER_SECRETS_DIR = '/run/secrets'

// The guild directory and the deployment file are bundled into the image (and live at the repo root in development); resolved relative to this module so both are found regardless of the process working directory: in the image the app lives at /app/source with the guild at /app/guild and the deployment at /app/deployment, but the container's WORKDIR is /workspace.
// The guild's location is an implementation detail. The deployment file's path alone is a deployment variable: ORCHESTRATOR_DEPLOYMENT_FILE repoints it at a mounted file, docker config, or docker secret without rebuilding the image.
const GUILD_PATH = path.resolve(import.meta.dir, '..', 'guild')
const DEPLOYMENT_PATH = path.resolve(import.meta.dir, '..', 'deployment', 'deployment.json')
// The build identifier the Dockerfile bakes next to the app (in the image, /app/build-info.json); a development checkout has no baked file and the read tolerates that.
const BUILD_INFO_PATH = path.resolve(import.meta.dir, '..', 'build-info.json')
const DEFAULT_PORT = 80
const DEFAULT_WORKSPACE_ROOT = '/workspace'
const ORCHESTRATION_DIR = '.orchestration'
const MIN_PORT = 1
const MAX_PORT = 65535
const INTERRUPT_EXIT_CODE = 130
// The snapshot cache needs to hold only the run the operator is viewing (plus the one they may switch back to); the run list bypasses it entirely.
const SNAPSHOT_CACHE_MAX_ENTRIES = 4
// The run list is polled every second alongside the selected run's endpoints; 64 cached summaries covers every history a browser realistically browses while bounding memory on a long-lived service.
const RUN_LIST_CACHE_MAX_ENTRIES = 64
// The flow endpoint's entity-diff replicas: 64 retained revisions per run answer a client that fell behind a few polls with a delta, and 8 runs bound the retained replicas to the run the operator is viewing plus a few recently visited ones.
const FLOW_REPLICA_HISTORY_LIMIT = 64
const FLOW_REPLICA_MAX_RUNS = 8
// The run-list endpoint's single entity-diff replica: 64 retained revisions answer a client that fell behind a few polls with a delta rather than the whole list.
const RUN_LIST_REPLICA_HISTORY_LIMIT = 64

// Accepts only plain decimal digit strings so forms like `0x1a`, `1e3`, `8080.0`, or ` 8080 ` are rejected rather than silently coerced by Number().
function parsePort(value: string | undefined, fallback: number): number {
	if (value === undefined || value === '') return fallback
	if (!/^\d+$/.test(value)) {
		throw new Error(`${PORT_ENV_VAR} must be an integer port between ${MIN_PORT} and ${MAX_PORT} (got "${value}")`)
	}
	const port = Number(value)
	if (port < MIN_PORT || port > MAX_PORT) {
		throw new Error(`${PORT_ENV_VAR} must be an integer port between ${MIN_PORT} and ${MAX_PORT} (got "${value}")`)
	}
	return port
}

// Best-effort visibility hygiene: keep the run-bookkeeping directory out of the workspace's git status. A failure is logged and never blocks startup or a run.
function excludeOrchestrationFromGit(workspaceRootPath: string): void {
	const result = ensureOrchestrationGitExcluded(workspaceRootPath, nodeGitExcludeFilesystem)
	if (!result.ok) console.log(`Could not exclude .orchestration from the workspace's git repository: ${result.reason}`)
}

// Builds the per-run executor dependencies and binds the shared backends (human backend, interrupt channel) to the run's log and queue for the duration of `invoke`.
// The guild, model, and shared human backend are bound once at service startup; only the persistence leaves and tool handlers are re-derived per run id.
// Tools operate on the live workspace root in place — the executor modifies the mounted project directly, not a per-run copy.
async function withRunBindings<T>(config: {
	loadedGuild: LoadedGuild
	llmCaller: LlmCaller
	humanBackend: WebHumanBackend
	interruptChannel: InterruptChannel
	operatorPauseChannel: OperatorPauseChannel
	deltaChannel: DeltaChannel
	kagiApiKey: string | undefined
	guildPath: string
	workspaceRootPath: string
	runsBaseDir: string
	imageStore: ImageStore
	imageProcessor: ImageProcessor
	taskThreadJournal: ThreadJournalStore
}, runId: string, logLevel: LogLevel, invoke: (dependencies: ExecutorDependencies) => Promise<T>): Promise<T> {
	const baseTracker = createRunBaseTracker()
	const subprocessRunner = createBunSubprocessRunner()
	const readWorkspaceGitState = createReadWorkspaceGitState({ workspaceRoot: config.workspaceRootPath, runner: subprocessRunner })
	// The platform is constructed once per run with the run-bound artifact paths and the process's subprocess leaf; role definitions and per-invocation state, including the run's base tracker, arrive with each dispatch.
	const toolPlatform = createToolPlatform({
		workspaceRoot: config.workspaceRootPath,
		defaultToolTimeoutSeconds: config.loadedGuild.deployment.executor.defaultToolTimeoutSeconds,
		runsBaseDir: config.runsBaseDir,
		runId,
		logPath: path.join(config.runsBaseDir, runId, LOG_FILE_NAME),
		maxToolOutputChars: config.loadedGuild.deployment.contextPolicy.maxToolOutputChars,
		supportsImageInput: config.loadedGuild.deployment.model.supportsImageInput,
		kagiApiKey: config.kagiApiKey,
	}, { subprocessRunner, imageStore: config.imageStore, imageProcessor: config.imageProcessor })
	excludeOrchestrationFromGit(config.workspaceRootPath)
	const appendLog = createAppendLog(runId, config.runsBaseDir)
	// The run's logging level applies at the single write chokepoint: every event the executor and the human backend emit funnels through this wrapper, so the heavy bodies are dropped once here and no emitter needs to know the level (see docs/reference.md "Logging level").
	const filteredAppendLog: AppendLog = (event) => appendLog(applyLogLevel(event, logLevel))
	const materializeRunLogEvent = createMaterializeRunLogEvent(runId, config.runsBaseDir)
	const appendThreadJournal = createAppendThreadJournal(runId, config.runsBaseDir, writeFileAtomically, materializeRunLogEvent)
	// The journal mirrors the same chokepoint so ask_human, human_answer, and every executor event reach the human-facing read model; the authoritative log append happens first.
	const journaledAppendLog: AppendLog = (event) => {
		filteredAppendLog(event)
		appendThreadJournal(event)
	}
	// The human backend is shared with the web API; bind the active run's log so ask_human and human_answer events land in this run's log.jsonl for the question-history view.
	config.humanBackend.bindRunLog(journaledAppendLog)
	// The interrupt channel is likewise shared; bind the run's fresh queue so operator interrupts submitted mid-run reach the engine's drain.
	const interruptQueue = createInterruptQueue()
	config.interruptChannel.bindQueue(interruptQueue)
	// The operator-pause channel is bound to this run's fresh request queue, so the HTTP pause operation writes the durable marker and then signals the live engine.
	const operatorPauseQueue = createOperatorPauseQueue()
	config.operatorPauseChannel.bindQueue(operatorPauseQueue)
	// The delta channel is the third shared backend; bind the run id so the engine's stream deltas are stamped with it and fanned out to subscribed browsers by the stream hub.
	config.deltaChannel.bindRun(runId)
	const readRunLogEvents = createReadRunLogEvents(config.runsBaseDir)
	const deletePauseRequest = createDeletePauseRequest(config.runsBaseDir)
	const dependencies: ExecutorDependencies = {
		llmCaller: config.llmCaller,
		loadedGuild: config.loadedGuild,
		appendLog: journaledAppendLog,
		createRunDirectory: createRunDirectory(runId, config.runsBaseDir),
		writeMeta: createWriteMeta(runId, config.runsBaseDir),
		writeCheckpoint: createWriteCheckpoint(runId, config.runsBaseDir),
		deleteCheckpoint: createDeleteCheckpoint(runId, config.runsBaseDir),
		toolPlatform,
		humanBackend: config.humanBackend,
		imageStore: config.imageStore,
		interruptQueue,
		operatorPauseQueue,
		deletePauseRequest: () => deletePauseRequest(runId),
		publishDelta: (delta) => config.deltaChannel.publish(delta),
		roleSnapshots: createRoleSnapshotStore(runId, config.runsBaseDir),
		rootSnapshots: createRootSnapshotStore(runId, config.runsBaseDir),
		readProjectDoc: createReadProjectDoc(config.workspaceRootPath),
		readPriorRootSnapshot: createReadPriorRootSnapshot(config.runsBaseDir),
		readRunLogEvents,
		materializeRunLogEvent,
		baseTracker,
		readWorkspaceGitState,
	}
	try {
		// A fresh run has no log yet, so this is a no-op; an older active run gets its journal rebuilt before the live writer appends its first event.
		config.taskThreadJournal.ensure(runId)
		return await invoke(dependencies)
	} finally {
		config.deltaChannel.bindRun(null)
		config.humanBackend.bindRunLog(null)
		config.interruptChannel.bindQueue(null)
		config.operatorPauseChannel.bindQueue(null)
	}
}

// Summary generation is best-effort and always off the run's own path: a failure (the endpoint being briefly down, a disk error on the summary file) surfaces on the service log but never delays the submission response, alters the run, or crashes the service over a UI label.
function fireAndForgetSummary(promise: Promise<void>, runId: string): void {
	promise.catch((error: unknown) => {
		console.error(`Run summary generation failed for ${runId}: ${error instanceof Error ? error.message : String(error)}`)
	})
}

// The per-run leaf wrappers the submission calls for each task (a fresh run) and for startup reconciliation (a run resumed from its checkpoint under its original run id).
// Each also kicks the summary hooks: the task summary at start, and the richer completion summary (task + interrupts + result) when the run settles — the rejection branch is empty because the run promise's failure is owned by runSubmission's fatal-error path, not by the summary chain.
interface RunServiceConfig {
	loadedGuild: LoadedGuild
	llmCaller: LlmCaller
	humanBackend: WebHumanBackend
	interruptChannel: InterruptChannel
	operatorPauseChannel: OperatorPauseChannel
	deltaChannel: DeltaChannel
	summarizer: TaskSummarizer
	kagiApiKey: string | undefined
	guildPath: string
	workspaceRootPath: string
	runsBaseDir: string
	imageStore: ImageStore
	imageProcessor: ImageProcessor
	taskThreadJournal: ThreadJournalStore
}

function createStartRun(config: RunServiceConfig): StartRun {
	return (runId, task, effort, involvement, logLevel, continuation, queueTracked) => {
		const runPromise = withRunBindings(config, runId, logLevel, (dependencies) => runExecutor(dependencies, {
			runId,
			guildPath: config.guildPath,
			task,
			effort,
			involvement,
			logLevel,
			...(continuation !== undefined ? { continuation } : {}),
			// The submission layer marks every submission a queue dispatch (the queue is universal), so the run's park tracker is born queue-tracked (docs/queueing.md "Parking: the pre-write rule").
			...(queueTracked ? { queueTracked: true } : {}),
		}))
		fireAndForgetSummary(config.summarizer.summarizeTaskStart(runId, task), runId)
		runPromise.then(
			(meta) => {
				config.taskThreadJournal.finalize(runId)
				if (!shouldWriteCompletionSummary(meta.status)) return
				fireAndForgetSummary(config.summarizer.summarizeRunCompletion(meta), runId)
			},
			() => {},
		)
		return runPromise
	}
}

function createResumeRun(config: RunServiceConfig): ResumeRun {
	return (checkpoint, options) => {
		const logLevel = entryFrameLogLevel(checkpoint.frames[0])
		const runPromise = withRunBindings(config, checkpoint.runId, logLevel, (dependencies) => resumeExecutor(dependencies, checkpoint, {
			guildPath: config.guildPath,
			...(options?.resumeNote !== undefined ? { operatorNote: options.resumeNote } : {}),
			...(options?.parkedAnswer !== undefined ? { parkedAnswer: options.parkedAnswer } : {}),
			...(options?.clarificationAnswer !== undefined ? { clarificationAnswer: options.clarificationAnswer } : {}),
			...(options?.queueTracked === true ? { queueTracked: true } : {}),
			...(options?.explicitResume === true ? { explicitResume: true } : {}),
			...(options?.freshIncident === true ? { freshIncident: true } : {}),
			...(options?.priorSuspension !== undefined ? { priorSuspension: options.priorSuspension } : {}),
		}))
		runPromise.then(
			(meta) => {
				config.taskThreadJournal.finalize(checkpoint.runId)
				if (!shouldWriteCompletionSummary(meta.status)) return
				fireAndForgetSummary(config.summarizer.summarizeRunCompletion(meta), checkpoint.runId)
			},
			() => {},
		)
		return runPromise
	}
}

function waitForShutdownSignal(): Promise<void> {
	return new Promise((resolve) => {
		const handler = () => resolve()
		process.on('SIGINT', handler)
		process.on('SIGTERM', handler)
	})
}

// Degraded startup for invalid configuration: the port binds anyway so the operator's browser shows what to fix, while the error still reaches stderr for docker logs.
// The service cannot accept runs in this state, so it exits non-zero once stopped; a failed bind here has nothing to fall back to and propagates to serve's catch.
async function serveBootstrapFailure(config: { port: number, error: ConfigurationError }): Promise<never> {
	console.error(config.error.message)
	const handleRequest = createBootstrapFailureHandler(config.error)
	const server = Bun.serve({ port: config.port, fetch: (request) => handleRequest(request) })
	const port = server.port
	if (port === undefined) {
		server.stop()
		throw new Error(`Failed to bind web server on port ${config.port}`)
	}
	console.log(`The service is misconfigured; open http://localhost:${port} to see what to fix`)
	await waitForShutdownSignal()
	server.stop()
	process.exit(1)
}

// Long-running service: the server outlives every run, one task at a time, submitted via the JSON API.
// SIGINT and SIGTERM both trigger shutdown: with an active run, the service submits a wind-down notice through the interrupt channel and waits for the run under a bounded drain timeout — the run can finish gracefully at a safe point.
// A run still active when the timeout elapses is NOT abandoned: the engine checkpoints the role stack at every safe point, so the next startup resumes the run from its last checkpoint (see docs/reference.md "Run persistence and resumption").
// Then stop accepting new requests, stop the server, and exit (130 if a run was still active, 0 if idle).
// A fatal run error tears down the service and exits non-zero.

const SHUTDOWN_DRAIN_MS = 30_000
const SHUTDOWN_NOTICE_MESSAGE = 'The service is shutting down. Please wind down: finish your current step, then call finish with whatever state you have.'

async function serve(): Promise<void> {
	const port = parsePort(Bun.env[PORT_ENV_VAR], DEFAULT_PORT)
	const workspaceRootPath = Bun.env[WORKSPACE_ROOT_ENV_VAR] || DEFAULT_WORKSPACE_ROOT
	// An empty variable means "not set", the same convention WORKSPACE_ROOT follows.
	const pageTitle = Bun.env[PAGE_TITLE_ENV_VAR] || DEFAULT_PAGE_TITLE
	const runsBaseDir = path.resolve(workspaceRootPath, ORCHESTRATION_DIR, 'runs')
	excludeOrchestrationFromGit(workspaceRootPath)

	// One tolerant startup read of the baked build identifier, for the startup log and GET /api/config.
	const buildInfo = createBuildInfoReader(BUILD_INFO_PATH)()
	if (buildInfo !== null) {
		console.log(`Build: ${buildInfo.sha === undefined ? 'sha unknown' : buildInfo.sha}, built at ${buildInfo.builtAt}`)
	}

	let guild: LoadedGuild
	let apiKey: string | undefined
	let kagiApiKey: string | undefined
	// The deployment file's involvement default (docs/reference.md "Involvement channel"), captured at startup and handed to the run submission as the chain's lowest-priority input.
	let deploymentInvolvement: InvolvementLevel | undefined
	// The deployment file's logging default (docs/reference.md "Logging level"), captured at startup and handed to the run submission as the chain's lowest-priority input.
	let deploymentLogLevel: LogLevel | undefined
	try {
		const deploymentFilePath = Bun.env[DEPLOYMENT_FILE_ENV_VAR] || DEPLOYMENT_PATH
		const loadGuild = createGuildLoader(deploymentFilePath)
		const loadedGuildFiles = loadGuild(GUILD_PATH)
		// Environment variables override individual fields on top of the deployment file (file first, environment second).
		// The merged result is re-validated here because an override can point a handler role at a name the guild does not declare, and the failure must surface at startup before any run accepts it — role names are configuration, not credentials, so echoing them in the error is safe. The merged value is still file-shaped (the model's optional fields may be absent), so the file validator applies; the model is then completed into the resolved shape the executor consumes.
		const roleNames = new Set(Object.keys(loadedGuildFiles.config.roles))
		const mergedDeployment = applyDeploymentOverride(loadedGuildFiles.deployment, resolveDeploymentOverride(Bun.env))
		validateDeploymentFileConfig(mergedDeployment)
		validateDeploymentRoleReferences(mergedDeployment, roleNames)
		validateHandlerRolesAreReadOnly(loadedGuildFiles.config.roles, mergedDeployment.executor)
		deploymentInvolvement = mergedDeployment.executor.defaultInvolvement
		deploymentLogLevel = mergedDeployment.logging?.level

		// The orchestrator credential comes from the shared secret channels: the ORCHESTRATOR_API_KEY environment variable first, then a docker secret mounted at /run/secrets/orchestrator_api_key (or ORCHESTRATOR_API_KEY).
		// resolveSecret trims and normalizes empty values to undefined so the caller omits the Authorization header entirely.
		// Resolved before the probe so the probe can authenticate against endpoints that require a key.
		apiKey = resolveSecret('orchestrator_api_key', { environment: Bun.env, readDockerSecret: createDockerSecretReader(DOCKER_SECRETS_DIR) })
		kagiApiKey = resolveKagiApiKey(Bun.env, createDockerSecretReader(DOCKER_SECRETS_DIR))
		if (kagiApiKey === undefined) {
			console.log('ORCHESTRATOR_KAGI_API_KEY not set: web_search and the kagi fetch backend will report themselves unavailable')
		}

		// One startup probe of the model API, before the resolved composition: the server's own values are ground truth, so an API-reported context window always replaces the configured one, and a missing name is discovered when the API serves exactly one model.
		// The probe reports failure as a value instead of throwing, and the resolver turns that into a fallback to configuration — a failed probe only fails startup when a needed field is then still missing, so a down endpoint never blocks boot with a complete configuration on file.
		const apiBase = mergedDeployment.model.apiBase
		const probeModelInfo = createModelInfoProbe(apiBase, apiKey, MODEL_PROBE_TIMEOUT_MS)
		const probe = await probeModelInfo()
		const models = probe.ok ? parseModelInfo(probe.body) : undefined
		const failureReason = probe.ok ? undefined : probe.reason
		if (!probe.ok) {
			console.log(`Model API probe failed (${probe.reason}); continuing with the configured model values`)
		}
		const apiProbe: ModelApiProbe = { apiBase, models, failureReason }
		const resolution = resolveDeploymentConfig(mergedDeployment, apiProbe)
		console.log(`Model name: ${resolution.deployment.model.name} (from ${resolution.nameSource})`)
		console.log(`Context window: ${resolution.deployment.model.contextWindow} (from ${resolution.contextWindowSource})`)
		console.log(`Image input: ${resolution.deployment.model.supportsImageInput ? 'supported' : 'unsupported'} (from ${resolution.imageInputSource})`)
		if (resolution.apiContextWindow !== undefined && mergedDeployment.model.contextWindow !== undefined && resolution.apiContextWindow !== mergedDeployment.model.contextWindow) {
			console.log(`Context window override: the model API reports ${resolution.apiContextWindow}, replacing the configured ${mergedDeployment.model.contextWindow}`)
		}
		guild = { ...loadedGuildFiles, deployment: resolution.deployment }
	} catch (error) {
		// A ValidationError raised in this block can only come from loading or re-validating the guild and deployment data, which is by definition a configuration failure, so both classes present through the failure page (normalized to ConfigurationError, whose message is fit to show the operator).
		// Anything else is unexpected and rethrows to the plain-exit catch.
		if (error instanceof ConfigurationError || error instanceof ValidationError) {
			await serveBootstrapFailure({ port, error: new ConfigurationError(error.message) })
		}
		throw error
	}

	const initialHealthAt = new Date().toISOString()
	const initialProviderHealth: ProviderHealth = { state: 'unknown', category: 'unknown', since: initialHealthAt, lastCheckedAt: initialHealthAt, consecutiveFailures: 0 }
	// The submission layer owns the general paused-run binding (a provider suspension or an operator pause); provider recovery owns only provider suspensions and health, so the queue and the run list read each owner rather than a shared copy.
	const readRunMetaTextById = createReadRunMetaTextById(runsBaseDir)
	const readRunCheckpointById = createReadRunCheckpointById(runsBaseDir)
	const probeProvider = createCompletionHealthProbe(guild.deployment.model.apiBase, guild.deployment.model.name, apiKey, HEALTH_PROBE_TIMEOUT_MS)
	const providerRecovery = createProviderRecovery({
		initialHealth: initialProviderHealth,
		probeProvider,
		scheduleTimeout: createTimeoutScheduler(),
		now: () => new Date().toISOString(),
		random: Math.random,
		readRunMetaTextById,
		readRunCheckpointTextById: readRunCheckpointById,
	})
	const readRunDiagnostics = createRunDiagnostics({
		readRunMetaText: readRunMetaTextById,
		readRunCheckpointText: readRunCheckpointById,
		readLogTail: createReadRunLogTail(runsBaseDir),
		logTailMaxBytes: RUN_DIAGNOSTICS_LOG_TAIL_BYTES,
		readSuspendedRunId: () => providerRecovery.suspendedRunId(),
		readLastProbeFailure: () => providerRecovery.readLastProbeFailure(),
		now: () => new Date().toISOString(),
	})
	const imageStore = createImageStore({ directory: imageStoreDirectoryForRunsBase(runsBaseDir) })
	const imageProcessor = createBunImageProcessor()
	const llmCaller = createLlmCaller(guild.deployment.model, apiKey, { llmFetch: createLlmFetch(), sleep: createSleep(), scheduleTimeout: createTimeoutScheduler(), random: Math.random, now: Date.now, imageStore })
	// Only role calls reach the gate: the summarizer keeps the raw caller so a failed label can never mark the provider unhealthy or suspend unrelated work (docs/reference.md "Provider health gate").
	const roleLlmCaller = createObservedLlmCaller(llmCaller, (result) => providerRecovery.observeRoleCall(result))

	// The state-invalidation channel is the one service-wide "refetch the favicon state" pulse: the state-owning factories announce successful mutations through it, and the stream hub sends a content-free message to every connected socket (see source/web/stream-hub.ts).
	const stateInvalidationChannel = createStateInvalidationChannel()
	const notifyStateChanged = () => {
		stateInvalidationChannel.publish()
	}
	const webHumanBackend = createWebHumanBackend({ notifyStateChanged })
	const interruptChannel = createInterruptChannel()
	// The operator-pause channel mirrors the interrupt channel: bound per run, it carries a pause request from the HTTP path to the engine's safe point.
	const operatorPauseChannel = createOperatorPauseChannel()
	// The delta channel and its browser-facing hub are the third shared-backend pair: the channel is bound per run in withRunBindings, and the hub fans each stamped delta out to the websocket sockets subscribed to that run (see source/web/stream-hub.ts).
	const deltaChannel = createDeltaChannel()
	const streamHub = createStreamHub(deltaChannel, stateInvalidationChannel)
	const runState = createRunState({ humanBackend: webHumanBackend, interruptChannel })
	const readRunSnapshotStats = createReadRunSnapshotStats(runsBaseDir)
	const readRunMetaById = createReadRunMetaById(runsBaseDir)
	const readRunLogTextFrom = createReadRunLogTextFrom(runsBaseDir)
	const readRunLogEvents = createReadRunLogEvents(runsBaseDir)
	const readRunLogAgentText = createReadRunLogAgentText(runsBaseDir)
	const readAgentIndexEvents = (runId: string) => readAgentIndexEventsFromDisk(runId, runsBaseDir)
	const materializeRunLogEventById = createMaterializeRunLogEventById(runsBaseDir)
	const readRunFormat = createReadRunFormat(runsBaseDir)
	const readRunSnapshot = createSnapshotCache({ readStats: readRunSnapshotStats, readMetaText: readRunMetaById, readLogTextFrom: readRunLogTextFrom }, SNAPSHOT_CACHE_MAX_ENTRIES)
	const readThreadJournalText = createReadThreadJournalText(runsBaseDir, readRunFormat)
	const writeThreadJournalText = createWriteThreadJournalText(runsBaseDir, writeFileAtomically)
	const appendThreadJournalCursor = createAppendThreadJournalCursor(runsBaseDir)
	const readRunLogStat = createReadRunLogStat(runsBaseDir, readRunFormat)
	const taskThreadJournal = createThreadJournalStore({
		readThreadJournalText,
		writeThreadJournalText,
		appendThreadJournalCursor,
		readLogText: (runId) => readRunLogTextFrom(runId, 0),
		readLogStat: readRunLogStat,
		readRunMetaText: readRunMetaById,
		materializeRunLogEvent: materializeRunLogEventById,
	})
	// Queue termination and other out-of-band log appends must journal too; ensure first so an old run's missing or stale journal is rebuilt before the termination cursor can mark it current.
	const appendLogFor = (runId: string): AppendLog => {
		taskThreadJournal.ensure(runId)
		const appendLog = createAppendLog(runId, runsBaseDir)
		const materializeRunLogEvent = createMaterializeRunLogEvent(runId, runsBaseDir)
		const appendThreadJournal = createAppendThreadJournal(runId, runsBaseDir, writeFileAtomically, materializeRunLogEvent)
		return (event) => {
			appendLog(event)
			appendThreadJournal(event)
		}
	}
	const readRunSummaryStats = createReadRunSummaryStats(runsBaseDir)
	const readRunSummaryById = createReadRunSummaryById(runsBaseDir)
	const readRunListSummary = createRunListCache({ readRunSummaryStats, readRunMetaById, readRunSummaryById }, RUN_LIST_CACHE_MAX_ENTRIES)
	const readRunPlanById = createReadRunPlanById(runsBaseDir)
	const listRunIds = createListRunIds(runsBaseDir)
	const readProjectSettings = createReadProjectSettings(workspaceRootPath)
	const writeProjectSettings = createWriteProjectSettings(workspaceRootPath)
	// The durable task queue's text-only store (docs/queueing.md "The queue: storage, item model, state machine"): the module owns the JSON shape and the write leaf replaces the file atomically, so every mutation survives restarts by construction.
	const queueStore = { read: createReadQueueText(workspaceRootPath), write: createWriteQueueText(workspaceRootPath) }
	// The raw whole-file reader stays outside the per-poll path: the summarizer reads a finished run's whole log once per completion, which the snapshot cache (shaped for per-second polling) does not serve.
	const readRawSnapshot = createReadRunSnapshotById(runsBaseDir)
	const summarizer = createTaskSummarizer({
		callLlm: (request) => llmCaller.call(request),
		readRunLogText: (runId) => readRawSnapshot(runId).logText,
		writeRunSummaryText: (runId, summary) => createWriteRunSummary(runId, runsBaseDir)(summary),
		materializeRunLogEvent: materializeRunLogEventById,
		// The summarizer's calls are not role turns, so this is the only trace of their spend in the run's log. The event carries the usage payload only (nothing the logging level would drop — see docs/reference.md "Logging level"), and the run's own appendLog chokepoint is not reused because the summarizer fires outside the run's bindings; a per-call createAppendLog matches the writeRunSummaryText pattern above.
		recordLlmUsage: (runId, usage) => createAppendLog(runId, runsBaseDir)({ timestamp: new Date().toISOString(), type: 'summarizer_llm_call', payload: { usage: llmUsagePayload(usage) } }),
	})

	const runConfig = {
		loadedGuild: guild,
		llmCaller: roleLlmCaller,
		humanBackend: webHumanBackend,
		interruptChannel,
		operatorPauseChannel,
		deltaChannel,
		summarizer,
		kagiApiKey,
		guildPath: GUILD_PATH,
		workspaceRootPath,
		runsBaseDir,
		imageStore,
		imageProcessor,
		taskThreadJournal,
	}
	const startRun = createStartRun(runConfig)
	const resumeRun = createResumeRun(runConfig)
	// The checkpoint reader serves startup reconciliation, the explicit error-or-suspended resume submission, and both queue answer resumes alike; the exists-check is the cheap stat-only variant the run view's resumable flag reads.
	const listCurrentRunIds = createListCurrentRunIds(listRunIds, readRunFormat)
	const readPauseStateById = createReadPauseStateById(readRunCheckpointById)
	const readWriteCapableStartedById = createReadWriteCapableStartedById(readRunCheckpointById)
	const readPauseRequestById = createReadPauseRequestById(runsBaseDir)
	const writePauseRequest = createWritePauseRequest(runsBaseDir)
	const runCheckpointExists = createRunCheckpointExists(runsBaseDir)
	const runSubmission = createRunSubmission({
		providerSuspension: providerRecovery,
		startRun,
		resumeRun,
		generateRunId: () => generateRunId(new Date()),
		runDirectoryExists: createRunDirectoryExists(runsBaseDir),
		readProjectSettings,
		deploymentInvolvement,
		deploymentLogLevel,
		onRunSettled: (meta) => taskQueue.onRunSettled(meta),
		notifyStateChanged,
	})
	// The queue's two same-run answer resumes compose the submission layer over the same meta/checkpoint readers the explicit error-or-suspended resume uses.
	const resumeParkedRun = createResumeParkedRun({ runSubmission, readRunMetaById, readCheckpointById: readRunCheckpointById, deletePauseRequest: createDeletePauseRequest(runsBaseDir) })
	const resumeClarificationRun = createResumeClarificationRun({ runSubmission, readRunMetaById, readCheckpointById: readRunCheckpointById, deletePauseRequest: createDeletePauseRequest(runsBaseDir) })
	// The yielded operator pause resumes under its own run id without re-activating its item, because the scheduler already wrote the yielded active marker.
	const resumeYieldedRun = createResumeYieldedRun({ runSubmission, readRunMetaById, readCheckpointById: readRunCheckpointById, deletePauseRequest: createDeletePauseRequest(runsBaseDir) })
	// The operator-termination path marks the parked or suspended run interrupted, logs the action, and removes the checkpoint so the run can never be answered or resumed.
	const terminatePausedRun = createTerminatePausedRun({
		readRunMetaById,
		readRunLogEvents,
		writeMetaFor: (runId) => createWriteMeta(runId, runsBaseDir),
		deleteCheckpointFor: (runId) => createDeleteCheckpoint(runId, runsBaseDir),
		appendLogFor,
		clearPausedRun: (runId) => runSubmission.clearPausedRun(runId),
		notifyStateChanged,
	})
	// The queue module owns the durable state machine, dispatch, settlement, and queue persistence; the composition root supplies only its configured leaves.
	const taskQueue = createTaskQueue({
		queueStore,
		notifyStateChanged,
		readRunMetaById,
		listRunIds,
		readRunListSummary,
		readPauseStateById,
		readWriteCapableStartedById,
		resumeParkedRun,
		resumeClarificationRun,
		resumeYieldedRun,
		terminatePausedRun,
		submitRun: (submission) => runSubmission.submit(submission.task, submission.effort, submission.involvement, submission.logLevel, submission.continuation),
		hasActiveRun: () => runSubmission.activeRunId() !== undefined,
		hasSuspendedRun: () => runSubmission.pausedRunId() !== undefined,
		pausedRunKind: () => runSubmission.pausedRunKind(),
		canDispatch: () => providerRecovery.canDispatch(),
		ensureProviderProbe: () => providerRecovery.ensureProbing(),
		sleep: createSleep(),
		now: () => new Date().toISOString(),
		generateAnswerId: () => crypto.randomUUID(),
	})
	const readTaskThreadCore = createTaskThreadCoreReader({
		readThreadJournal: (runId) => taskThreadJournal.read(runId),
		readRunMetaTextById: readRunMetaById,
		readQueueItems: () => taskQueue.read().items,
	})
	const taskThreadSummarizer = createTaskThreadSummarizer({
		readThread: (runId) => {
			const core = readTaskThreadCore(runId)
			return core === null ? null : { identity: core.identity, entries: core.entries }
		},
		readSummaryText: createReadTaskThreadSummaryTextById(runsBaseDir),
		writeSummaryText: createWriteTaskThreadSummaryTextById(runsBaseDir),
		callLlm: (request) => llmCaller.call(request),
		recordLlmUsage: (runId, usage) => createAppendLog(runId, runsBaseDir)({ timestamp: new Date().toISOString(), type: 'summarizer_llm_call', payload: { usage: llmUsagePayload(usage) } }),
		now: () => new Date().toISOString(),
	})
	const readTaskThread = createTaskThreadReader({
		readTaskThreadCore,
		peekSummary: (runId, identity, entries, fingerprint) => taskThreadSummarizer.peek(runId, identity, entries, fingerprint),
	})
	// The explicit resume of an error-ended or suspended run composes the same submission layer (and thereby the same run bindings, through resumeRun) with the run/checkpoint/queue operations it validates against.
	const resumeDependencies = {
		runSubmission,
		readRunMetaById,
		readCheckpointById: readRunCheckpointById,
		deletePauseRequest: createDeletePauseRequest(runsBaseDir),
		taskQueue,
	}
	const resumeErroredOrSuspendedRun = createResumeErroredOrSuspendedRun(resumeDependencies)
	const resumeSuspendedRunAutomatically = createResumeSuspendedRunAutomatically(resumeDependencies)
	// The coordinator owns the one automatic-resume decision: a successful probe asks it to re-enter a due auto suspension even when the queue has no item. The resume operation owns the cleanup of an unresumable pause, then the coordinator lets the scheduler dispatch again.
	const providerAutoResume = createProviderAutoResumeCoordinator({
		recovery: providerRecovery,
		resumeSuspendedRun: (runId) => resumeSuspendedRunAutomatically(runId),
		onDispatch: () => {
			void taskQueue.tick()
		},
	})
	providerRecovery.setAutoResumeHandler((at) => providerAutoResume.handleHealthy(at))

	// Startup reconciliation runs before the server accepts submissions: a run left mid-flight by the previous process resumes from its checkpoint (under its original run id, through the same single-active-run slot), and every run that cannot be resumed is marked interrupted so the UI shows it as terminal rather than perpetually "in progress".
	const reconciliation = reconcileRunsOnStartup({
		listRunIds,
		readRunMetaTextById,
		readCheckpointById: readRunCheckpointById,
		readRunFormat,
		readPauseRequestById,
		deletePauseRequest: createDeletePauseRequest(runsBaseDir),
		isRunQueuedForResume: (runId) => isRunQueuedForResume(taskQueue.read().items, runId),
		writeMetaFor: (runId) => createWriteMeta(runId, runsBaseDir),
		resume: (checkpoint: RunCheckpoint) => runSubmission.resume(checkpoint),
	})
	if (reconciliation.resumedRunId !== undefined) {
		console.log(`Resumed run ${reconciliation.resumedRunId} from its checkpoint`)
	}
	for (const runId of reconciliation.interruptedRunIds) {
		console.log(`Marked run ${runId} as interrupted (could not be resumed)`)
	}
	for (const runId of reconciliation.parkedRunIds) {
		console.log(`Left parked run ${runId} waiting for its queue answer`)
	}
	for (const runId of reconciliation.suspendedRunIds) {
		console.log(`Left suspended run ${runId} waiting to be resumed or terminated`)
	}
	for (const runId of reconciliation.operatorPausedRunIds) {
		console.log(`Left operator-paused run ${runId} waiting to be resumed or terminated`)
	}
	// The paused run has no live settlement to fill the submission layer's priority slot, so boot seeds it: every new task refusal and the boot tick then see the pause before any waiting item can start.
	const suspendedRunId = reconciliation.suspendedRunIds[0]
	if (suspendedRunId !== undefined) {
		runSubmission.adoptSuspendedRun(suspendedRunId)
		// Load the reported suspension into the gate and start probing; the monitor honors autoResumeAfter, so boot never re-issues the interrupted call before its backoff.
		providerRecovery.hydrateSuspension(suspendedRunId)
	}
	const operatorPausedRunId = reconciliation.operatorPausedRunIds[0]
	if (operatorPausedRunId !== undefined) {
		// An operator pause holds the slot but says nothing about provider health, so it is adopted only into the submission binding.
		runSubmission.adoptOperatorPausedRun(operatorPausedRunId)
	}

	// Boot order (docs/queueing.md "Dispatch and the scheduler"): reconciliation first, then exactly one scheduler tick. The tick repairs stale active and suspended items from their metas and dispatches the head waiting item — unless the resumed run holds the slot or a suspended run retains priority, in which case the dispatch restores the head and the run's own settlement ticks onward.
	await taskQueue.tick()

	// The flow feed responders are process-local: the random epoch makes every revision this process issues distinct from a previous process's, so a browser holding a pre-restart revision is forced to resync by snapshot rather than reading a stale `unchanged`.
	const flowFeedResponder = createFlowFeedResponder({ epoch: crypto.randomUUID(), historyLimit: FLOW_REPLICA_HISTORY_LIMIT, maxRuns: FLOW_REPLICA_MAX_RUNS })
	// The run list is a single global collection, so one process-local responder serves it; the random epoch forces a pre-restart `have` to resync by snapshot.
	const runListFeedResponder = createRunListFeedResponder({ epoch: crypto.randomUUID(), historyLimit: RUN_LIST_REPLICA_HISTORY_LIMIT })

	const webServer = createWebServer({
		port,
		pageTitle,
		streamHub,
		guildConfig: guild.config,
		deployment: guild.deployment,
		tools: guild.tools,
		runState,
		runSubmission,
		readRunSnapshot,
		readRunLogAgentText,
		readAgentIndexEvents,
		createRunLogDisplayMaterializer: (runId: string) => createRunLogDisplayMaterializerForRun(runId, runsBaseDir),
		readRunMetaById,
		readRunListSummary,
		readRunPlanById,
		readRunSnapshotStats,
		readTaskThread,
		requestTaskThreadSummary: (runId) => {
			const result = taskThreadSummarizer.request(runId)
			return { state: result.state, summary: result.summary }
		},
		listRunIds: listCurrentRunIds,
		readProjectSettings,
		writeProjectSettings,
		taskQueue,
		resumeErroredOrSuspendedRun,
		runCheckpointExists,
		writePauseRequest,
		deletePauseRequest: createDeletePauseRequest(runsBaseDir),
		operatorPauseChannel,
		readHealth: () => providerRecovery.readHealth(),
		build: buildInfo,
		flowFeedResponder,
		runListFeedResponder,
		readRunDiagnostics,
		readWriteCapableStartedById,
	})
	console.log(`Web UI ready: http://localhost:${webServer.port}`)

	const reason = await Promise.race([
		waitForShutdownSignal().then(() => ({ kind: 'signal' as const })),
		runSubmission.awaitFatalError().then((error) => ({ kind: 'fatal' as const, error })),
	])

	// Once shutdown begins, the scheduler's gate still maps settled items but starts no new run: a run finishing inside the drain would otherwise tick a fresh dispatch that the process then abandons at exit 130 — the durable head item simply dispatches on the next boot's tick (docs/queueing.md "Dispatch and the scheduler").
	taskQueue.observeShutdown()

	if (reason.kind === 'fatal') {
		await runSubmission.awaitActive()
		webServer.stop()
		console.error(`Fatal run error: ${reason.error.message}`)
		process.exit(1)
	}

	if (runSubmission.activeRunId() !== undefined) {
		runState.submitInterrupt({ kind: 'notice', message: SHUTDOWN_NOTICE_MESSAGE })
		const sleep = createSleep()
		await Promise.race([runSubmission.awaitActive(), sleep(SHUTDOWN_DRAIN_MS)])
	}

	const interrupted = runSubmission.activeRunId() !== undefined
	webServer.stop()
	process.exit(interrupted ? INTERRUPT_EXIT_CODE : 0)
}

serve().catch((error) => {
	console.error(error instanceof Error ? error.message : String(error))
	process.exit(1)
})
