// Public surface of the executor runtime.
// External callers — the server entry point (`source/serve.ts`) and the offline Foundry — import from this module only.
// Internal helpers (the engine loop, context builder, budget checks, and the built-in tool handlers that are assembled mid-run with live role state) stay private to their own modules.
// See docs/reference.md "Executor runtime" and "Persistence".

export { runExecutor, resumeExecutor } from './executor.js'
export type { ExecutorDependencies, ResumeRunOptions } from './executor.js'

// llmUsagePayload is a public surface because the service's summarizer wiring (serve.ts) appends its summarizer_llm_call usage event through it, keeping the payload shape identical to the engine's usage events.
export { llmUsagePayload } from './engine.js'
export type { LlmUsagePayload, DiscardedRetrySpend } from './types.js'

export { ConfigurationError, ValidationError } from './errors.js'

export { createCheckpointRecorder, entryFrameLogLevel, isRunCheckpoint } from './checkpoint.js'
export type { CheckpointFrame, CheckpointRecorder, CheckpointRecorderDependencies, PendingInvocation, RunCheckpoint } from './checkpoint.js'

export { CHECKPOINT_FORMAT_VERSION, QUEUE_FORMAT_VERSION, ROLE_SNAPSHOT_FORMAT_VERSION, ROOT_SNAPSHOT_FORMAT_VERSION, RUN_MANIFEST_VERSION, SETTINGS_FORMAT_VERSION, classifyVersion } from './orchestration-version.js'
export type { VersionStatus } from './orchestration-version.js'

export type { RoleSnapshotStore } from './role-snapshot.js'

export { buildRootConversation, isRootSnapshot } from './root-snapshot.js'
export type { ReadPriorRootSnapshot, RootSnapshot, RootSnapshotInput, RootSnapshotStore } from './root-snapshot.js'

export { reconcileRunsOnStartup } from './startup-reconciliation.js'
export type { ReconciliationReport, StartupReconciliationDependencies } from './startup-reconciliation.js'

export { createLlmCaller, createLlmFetch, createSleep, createTimeoutScheduler } from './llm.js'
export type { LlmCaller, LlmCallResult, LlmCallerDependencies, LlmFetch, LlmRequest, LlmStreamDelta, ScheduleTimeout, Sleep } from './llm.js'

export { createGuildLoader } from './loader.js'
export type { LoadGuild, LoadedGuild, LoadedGuildFiles } from './loader.js'

export { createReadProjectDoc } from './project-docs.js'
export type { ReadProjectDoc, ReadProjectDocResult } from './project-docs.js'

export { createModelInfoProbe, MODEL_PROBE_TIMEOUT_MS } from './model-probe.js'

export { createCompletionHealthProbe, HEALTH_PROBE_TIMEOUT_MS } from './health-probe.js'

export type { HealthView, ProviderHealth, ProviderProbeResult } from './provider-health.js'

export { createObservedLlmCaller, createProviderAutoResumeCoordinator, createProviderRecovery } from './provider-recovery.js'
export type { ProviderAutoResumeCoordinator, ProviderAutoResumeDependencies, ProviderProbeFailure, ProviderRecovery, ProviderRecoveryDependencies } from './provider-recovery.js'

// resolveModelConfig is deliberately not re-exported here: its callers all go through resolveDeploymentConfig, and the model-level entry point is exercised directly against model-resolution.ts by its tests.
export { parseModelInfo, resolveDeploymentConfig } from './model-resolution.js'
export type { DeploymentResolution, ModelApiInfo, ModelApiProbe, ModelValueSource } from './model-resolution.js'

export { applyDeploymentOverride, resolveDeploymentOverride } from './deployment-env.js'
export type { ContextPolicyOverride, DeploymentOverride, ExecutorOverride, GenerationOverride, InterruptTriggersOverride, ModelOverride } from './deployment-env.js'

export { resolveSecret } from './secrets.js'
export type { SecretChannels } from './secrets.js'

export { createWebHumanBackend, selectHumanQuestionPresentation } from './human-backend.js'
export type { HumanBackend, HumanQuestionPresentation, PendingQuestion, WebHumanBackend, WebHumanBackendDependencies } from './human-backend.js'

export { createRunState } from './run-state.js'
export type { RunState } from './run-state.js'

export { createInterruptChannel, createInterruptQueue } from './interrupts.js'
export type { InterruptChannel, InterruptQueue, InterruptRequest, InterruptSubmitResult } from './interrupts.js'

export { createOperatorPauseChannel, createOperatorPauseQueue, OPERATOR_PAUSE_MESSAGE, operatorPauseFromIntent, operatorPauseFromRequestedAt, PAUSE_REQUEST_FILE_NAME, PAUSE_REQUEST_FORMAT_VERSION } from './operator-pause.js'
export type { OperatorPauseChannel, OperatorPauseQueue, PauseIntent, PauseSubmitResult } from './operator-pause.js'

export { createDeltaChannel } from './stream-channel.js'
export type { DeltaChannel, DeltaField, DeltaSubscriber, RoleDelta, RunDelta } from './stream-channel.js'

export { createStateInvalidationChannel } from './state-invalidation-channel.js'
export type { StateInvalidationChannel, StateInvalidationSubscriber } from './state-invalidation-channel.js'

export { createRunSubmission, createResumeErroredOrSuspendedRun, createResumeSuspendedRunAutomatically, createReadPauseStateById, createReadWriteCapableStartedById, createResumeParkedRun, createResumeClarificationRun, createResumeYieldedRun, createTerminatePausedRun } from './run-submission.js'
export type { ReadPauseStateById, ReadWriteCapableStartedById, ResumeClarificationRun, ResumeClarificationRunDependencies, ResumeClarificationRunRejection, ResumeClarificationRunResult, ResumeErroredOrSuspendedRun, ResumeErroredOrSuspendedRunDependencies, ResumeErroredOrSuspendedRunRejection, ResumeErroredOrSuspendedRunResult, ResumeParkedRun, ResumeParkedRunDependencies, ResumeParkedRunRejection, ResumeParkedRunResult, ResumeRun, ResumeRunInvocation, ResumeSuspendedRunAutomatically, ResumeYieldedRun, ResumeYieldedRunDependencies, RunSubmission, RunSubmissionDependencies, PausedRunKind, StartRun, SubmitResult, TerminatePausedRun, TerminatePausedRunDependencies, TerminatePausedRunRejection, TerminatePausedRunResult } from './run-submission.js'

export { createTaskQueue, isRunQueuedForResume } from './queue/index.js'
export type {
	QueueEnqueueOutcome,
	QueueHandles,
	QueueItemView,
	QueueMutationOutcome,
	QueuePatchInput,
	QueuePlacement,
	QueueSubmitOutcome,
	QueueStore,
	QueueView,
	QueuedRunSubmission,
	QueuedRunSubmitResult,
	RunListEntry,
	SubmitQueuedRun,
	TaskQueueDependencies,
	TaskQueueModule,
} from './queue/index.js'

export { clarificationAnswerNote, createRunParkTracker, isWriteCapableRole, parkCard, parkSummary, questionFromParkSummary, PARK_SUMMARY_PREFIX, WRITE_CAPABLE_TOOL_NAMES } from './park-state.js'
export type { ParkedAnswer, ParkedAsk, PauseState, RunParkTracker } from './park-state.js'

export { createRunBaseTracker } from './base-state.js'
export type { RunBaseTracker } from './base-state.js'

export { createReadWorkspaceGitState, formatWorkspaceGitNotice } from './git-state.js'
export type { ReadWorkspaceGitState, ReadWorkspaceGitStateConfig, WorkspaceGitState } from './git-state.js'

export { EMPTY_TREE_HASH } from './git-primitives.js'

export { createBunSubprocessRunner } from './bun-subprocess.js'
export type { SubprocessRunner } from './subprocess.js'

export { ensureOrchestrationGitExcluded, nodeGitExcludeFilesystem } from './git-exclude.js'
export type { GitExcludeFilesystem, GitExcludeResult } from './git-exclude.js'

export { DEFAULT_EFFORT, effortDirective } from './effort.js'

export { DEFAULT_INVOLVEMENT, involvementDirective } from './involvement.js'

export { DEFAULT_LOG_LEVEL, applyLogLevel, isLogLevel } from './log-level.js'
export type { LogLevel } from './log-level.js'

export { isEffortLevel, isInvolvementLevel, isProjectSettings, isTerminalRunStatus, validateDeploymentFileConfig, validateDeploymentRoleReferences, validateHandlerRolesAreReadOnly } from './validation.js'

export { createToolPlatform } from './tools/index.js'
export type { RunToolScope, ToolPlatform, ToolPlatformConfig, ToolPlatformDependencies } from './tools/index.js'

export { generateRunId } from './run-id.js'

export { createDockerSecretReader, resolveKagiApiKey } from './secrets.js'

export {
	writeFileAtomically,
	createRunDirectory,
	createRunDirectoryExists,
	createAppendLog,
	createWriteMeta,
	createWriteCheckpoint,
	createDeleteCheckpoint,
	createDeletePauseRequest,
	createReadPauseRequestById,
	createWritePauseRequest,
	createRoleSnapshotStore,
	createRootSnapshotStore,
	createReadPriorRootSnapshot,
	createReadRunFormat,
	createReadRunCheckpointById,
	createRunCheckpointExists,
	createReadRunSnapshotById,
	createReadRunMetaById,
	createReadRunMetaTextById,
	createWriteRunSummary,
	createReadRunSummaryById,
	createReadTaskThreadSummaryTextById,
	createWriteTaskThreadSummaryTextById,
	createReadRunPlanById,
	createReadRunSnapshotStats,
	createReadRunLogTextFrom,
	createReadRunLogTail,
	createReadRunLogAgentText,
	createReadRunLogEvents,
	createMaterializeRunLogEvent,
	createMaterializeRunLogEventForDisplay,
	createMaterializeRunLogEventById,
	createMaterializeRunLogEventForDisplayById,
	createReadRunSummaryStats,
	createListCurrentRunIds,
	createListRunIds,
	createReadProjectSettings,
	createWriteProjectSettings,
	createReadQueueText,
	createWriteQueueText,
	LOG_FILE_NAME,
	ROOT_SNAPSHOT_FILE_NAME,
	TASK_THREAD_SUMMARY_FILE_NAME,
} from './persistence.js'
export type {
	RunDirectory,
	RunDirectoryExists,
	AppendLog,
	ReadRunLogEvents,
	MaterializeRunLogEvent,
	MaterializeRunLogEventById,
	WriteMeta,
	WriteCheckpoint,
	DeleteCheckpoint,
	ReadRunCheckpointById,
	ReadPauseRequestById,
	WritePauseRequest,
	DeletePauseRequest,
	ReadRunFormat,
	WriteFileAtomically,
	RunCheckpointExists,
	ReadRunSnapshotById,
	ReadRunMetaById,
	ReadRunMetaTextById,
	WriteRunSummary,
	ReadRunSummaryById,
	ReadTaskThreadSummaryTextById,
	WriteTaskThreadSummaryTextById,
	ReadRunPlanById,
	ReadRunSnapshotStats,
	ReadRunLogTextFrom,
	ReadRunLogTail,
	ReadRunLogAgentText,
	RunSummaryStats,
	ReadRunSummaryStats,
	RunSnapshotStats,
	RunSnapshotFileStat,
	ListRunIds,
	RunSnapshotRaw,
	ProjectSettings,
	ReadProjectSettings,
	WriteProjectSettings,
} from './persistence.js'

export type { DeploymentConfig, DeploymentFileConfig, LoggingConfig, ModelConfig, ResolvedModelConfig, RunContinuation, RunOptions, RunMeta, ResultCard, EffortLevel, InvolvementLevel, OperatorPauseRecord, SuspensionRecord } from './types.js'

// The workspace-global image store and its pure helpers. The store is shared across runs so continuation refs always resolve.
export {
	createImageStore,
	imageStoreDirectoryForRunsBase,
	createBunImageProcessor,
	estimateImageTokens,
	imageCharEquivalent,
	imageTokenBudget,
	maxEdgeForTokenBudget,
	uniqueImageReferences,
	isImageReference,
	MAX_IMAGES_PER_MESSAGE,
	MAX_IMAGES_PER_REQUEST,
	MAX_IMAGE_INPUT_BYTES,
	MAX_IMAGE_DECODE_PIXELS,
	MAX_IMAGE_EDGE,
	type ImageProcessor,
	type ImageProcessPolicy,
	type ProcessedImageResult,
	type ImageStore,
} from './images/index.js'
export type { CapturedImage, ImageAttachment, ImageDetail, ImageReference, LoggedImageReference } from './types.js'
