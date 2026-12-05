import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RunCheckpoint } from './checkpoint.js'
import { classifyVersion, ROLE_SNAPSHOT_FORMAT_VERSION, ROOT_SNAPSHOT_FORMAT_VERSION, RUN_MANIFEST_VERSION, SETTINGS_FORMAT_VERSION, type VersionStatus } from './orchestration-version.js'
import { isRoleSnapshot, type RoleSnapshot, type RoleSnapshotInput, type RoleSnapshotStore, type RoleSnapshotSummary } from './role-snapshot.js'
import { isRootSnapshot, type ReadPriorRootSnapshot, type RootSnapshot, type RootSnapshotInput, type RootSnapshotStore } from './root-snapshot.js'
import { isProjectSettings, safeJsonParse } from './validation.js'
import { planTailRead, trimTailText } from '../run-log/tail.js'
import { createRunLogAppender, createRunLogStore, readRunLogAgentText, readRunLogEventsRaw } from '../run-log/store/index.js'
import { LOG_FORMAT_FILE_NAME, serializeRunLogFormat } from '../run-log/store/layout.js'
import { isPauseIntent, PAUSE_REQUEST_FILE_NAME, PAUSE_REQUEST_FORMAT_VERSION, type PauseIntent } from './operator-pause.js'
import type { EffortLevel, InvolvementLevel, LogLevel, LogEvent, RunMeta } from './types.js'

export type RunDirectory = () => string
export type AppendLog = (event: LogEvent) => void
export type ReadRunLogEvents = (runId: string) => LogEvent[]
export type MaterializeRunLogEvent = (event: LogEvent) => LogEvent
export type MaterializeRunLogEventById = (runId: string, event: LogEvent) => LogEvent
export type WriteMeta = (meta: RunMeta) => void

export const MANIFEST_FILE_NAME = 'manifest.json'

export type WriteFileAtomically = (targetPath: string, contents: string) => void

export function writeFileAtomically(targetPath: string, contents: string): void {
	const tempPath = `${targetPath}.${randomUUID()}.tmp`
	fs.writeFileSync(tempPath, contents, { flag: 'wx' })
	fs.renameSync(tempPath, targetPath)
}

export function serializeRunManifest(logFormat?: 2): string {
	return JSON.stringify({ version: RUN_MANIFEST_VERSION, ...(logFormat !== undefined ? { logFormat } : {}) }, null, 2)
}

// A fresh run must never share a directory with an existing one: run ids have one-second resolution, so two runs submitted within the same second (possible when the previous run failed instantly) generate the same id, and silently recursing into the existing directory would interleave their logs and metas. The submission layer refuses taken ids up front (source/executor/run-submission.ts "submit"); this check is the start-of-run backstop, so an existing directory fails the run loudly instead of being reused.
export function createRunDirectory(runId: string, baseDir: string): RunDirectory {
	const runDir = path.resolve(baseDir, runId)
	return () => {
		if (fs.existsSync(runDir)) throw new Error(`run directory already exists for run ${runId}: ${runDir}`)
		fs.mkdirSync(runDir, { recursive: true })
		writeFileAtomically(path.resolve(runDir, MANIFEST_FILE_NAME), serializeRunManifest(2))
		writeFileAtomically(path.resolve(runDir, LOG_FORMAT_FILE_NAME), serializeRunLogFormat())
		return runDir
	}
}

export type ReadRunFormat = (runId: string) => VersionStatus

export function classifyManifestText(text: string | null): VersionStatus {
	if (text === null) return 'missing'
	const parsed = safeJsonParse(text)
	if (!parsed.ok) return 'malformed'
	return classifyVersion(parsed.value, RUN_MANIFEST_VERSION)
}

// The run manifest is the format gate for every artifact in the directory. A missing or unsupported format makes the run unreadable to this build, while malformed text is distinguishable for reconciliation's report.
export function createReadRunFormat(baseDir: string): ReadRunFormat {
	return (runId: string) => {
		const manifestPath = path.resolve(baseDir, runId, MANIFEST_FILE_NAME)
		if (!fs.existsSync(manifestPath)) return 'missing'
		return classifyManifestText(fs.readFileSync(manifestPath, 'utf8'))
	}
}

function isCurrentRunFormat(baseDir: string, runId: string): boolean {
	const manifestPath = path.resolve(baseDir, runId, MANIFEST_FILE_NAME)
	if (!fs.existsSync(manifestPath)) return false
	return classifyManifestText(fs.readFileSync(manifestPath, 'utf8')) === 'current'
}

export type RunDirectoryExists = (runId: string) => boolean

// Whether a run directory already exists for the id: the submission layer consults it before accepting a fresh run, because a taken id means a previous run already owns that directory. Resume re-enters an existing directory by design and must not consult this.
export function createRunDirectoryExists(baseDir: string): RunDirectoryExists {
	return (runId) => fs.existsSync(path.resolve(baseDir, runId))
}

export const LOG_FILE_NAME = 'log.jsonl'
export const META_FILE_NAME = 'meta.json'

export type ReadRunLogAgentText = (runId: string, roleId: string) => string | null

// The appender resolves the layout per event because a fresh run's adapter is built before createRunDirectory writes the v2 marker.
export function createAppendLog(runId: string, baseDir: string): AppendLog {
	return createRunLogAppender(runId, baseDir)
}

export function createReadRunLogAgentText(baseDir: string): ReadRunLogAgentText {
	return (runId, roleId) => readRunLogAgentText(runId, roleId, baseDir)
}

export function createReadRunLogEvents(baseDir: string): ReadRunLogEvents {
	return (runId) => {
		if (!isCurrentRunFormat(baseDir, runId)) return []
		return readRunLogEventsRaw(runId, baseDir)
	}
}

export function createMaterializeRunLogEvent(runId: string, baseDir: string): MaterializeRunLogEvent {
	let materialize: MaterializeRunLogEvent | undefined
	return (event) => {
		materialize ??= createRunLogStore(runId, baseDir).materializeEvent
		return materialize(event)
	}
}

export function createMaterializeRunLogEventForDisplay(runId: string, baseDir: string): MaterializeRunLogEvent {
	let materialize: MaterializeRunLogEvent | undefined
	return (event) => {
		materialize ??= createRunLogStore(runId, baseDir).materializeEventForDisplay
		return materialize(event)
	}
}

const MATERIALIZER_CACHE_MAX_RUNS = 32

function createMaterializerById(createForRun: (runId: string) => MaterializeRunLogEvent): MaterializeRunLogEventById {
	const byRun = new Map<string, MaterializeRunLogEvent>()
	return (runId, event) => {
		let materialize = byRun.get(runId)
		if (materialize === undefined) {
			if (byRun.size >= MATERIALIZER_CACHE_MAX_RUNS) {
				const oldest = byRun.keys().next().value
				if (oldest !== undefined) byRun.delete(oldest)
			}
			materialize = createForRun(runId)
			byRun.set(runId, materialize)
		} else {
			byRun.delete(runId)
			byRun.set(runId, materialize)
		}
		return materialize(event)
	}
}

export function createMaterializeRunLogEventById(baseDir: string): MaterializeRunLogEventById {
	return createMaterializerById((runId) => createMaterializeRunLogEvent(runId, baseDir))
}

export function createMaterializeRunLogEventForDisplayById(baseDir: string): MaterializeRunLogEventById {
	return createMaterializerById((runId) => createMaterializeRunLogEventForDisplay(runId, baseDir))
}

// The terminal meta is what startup reconciliation reads to decide a run is finished, so it must never be torn: a meta half-written by a crash, with the checkpoint not yet deleted, would make reconciliation resume an already-finished run. write-temp + rename guarantees the on-disk file is always a complete document (the same pattern the checkpoint and settings writes use).
export function createWriteMeta(runId: string, baseDir: string): WriteMeta {
	const runDir = path.resolve(baseDir, runId)
	return (meta: RunMeta) => {
		const metaPath = path.resolve(runDir, META_FILE_NAME)
		const tempPath = `${metaPath}.${process.pid}.tmp`
		fs.writeFileSync(tempPath, JSON.stringify(meta, null, 2))
		fs.renameSync(tempPath, metaPath)
	}
}

export type WriteCheckpoint = (checkpoint: RunCheckpoint) => void
export type DeleteCheckpoint = () => void
export type ReadRunCheckpointById = (runId: string) => string | null

const CHECKPOINT_FILE_NAME = 'state.json'

// The checkpoint is rewritten on every safe point, so it must never be torn: write-temp + rename guarantees the on-disk file is always a complete JSON document (the same pattern settings.json uses). A crash mid-write leaves the previous checkpoint, never a half-written one.
export function createWriteCheckpoint(runId: string, baseDir: string): WriteCheckpoint {
	const runDir = path.resolve(baseDir, runId)
	return (checkpoint: RunCheckpoint) => {
		const checkpointPath = path.resolve(runDir, CHECKPOINT_FILE_NAME)
		const tempPath = `${checkpointPath}.${process.pid}.tmp`
		fs.writeFileSync(tempPath, JSON.stringify(checkpoint))
		fs.renameSync(tempPath, checkpointPath)
	}
}

export function createDeleteCheckpoint(runId: string, baseDir: string): DeleteCheckpoint {
	const runDir = path.resolve(baseDir, runId)
	return () => {
		const checkpointPath = path.resolve(runDir, CHECKPOINT_FILE_NAME)
		if (fs.existsSync(checkpointPath)) fs.unlinkSync(checkpointPath)
	}
}

const ROLES_DIR_NAME = 'roles'

// Role instance ids are minted from guild role names, which are arbitrary JSON keys; an id carrying a path separator or traversal segment must not be allowed to place a snapshot outside roles/. A safe id is non-empty, contains no separator, and equals its own file name.
function isSafeRoleSnapshotId(roleId: string): boolean {
	if (roleId.length === 0) return false
	if (roleId.includes('/') || roleId.includes('\\')) return false
	if (roleId === '.' || roleId === '..') return false
	return path.basename(roleId) === roleId
}

// The per-run store of finished child roles' conversations, keyed by instance id. A parent continues a finished child by reading its snapshot back, so the capability survives a service restart (the live registry does not). Writes are atomic (write-temp + rename) so a torn snapshot is never read; a malformed or unreadable file degrades to "absent" rather than throwing, mirroring the settings/queue readers, because a snapshot is only ever a convenience for a later continuation and must never fail a run.
export function createRoleSnapshotStore(runId: string, baseDir: string): RoleSnapshotStore {
	const rolesDir = path.resolve(baseDir, runId, ROLES_DIR_NAME)
	const snapshotPath = (roleId: string): string => {
		if (!isSafeRoleSnapshotId(roleId)) throw new Error(`role snapshot store: role id "${roleId}" is not a safe file name`)
		return path.join(rolesDir, `${roleId}.json`)
	}

	function read(roleId: string): RoleSnapshot | null {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		const targetPath = snapshotPath(roleId)
		if (!fs.existsSync(targetPath)) return null
		let text: string
		try {
			text = fs.readFileSync(targetPath, 'utf8')
		} catch {
			return null
		}
		let parsed: unknown
		try {
			parsed = JSON.parse(text)
		} catch {
			return null
		}
		return isRoleSnapshot(parsed) ? parsed : null
	}

	return {
		write(input: RoleSnapshotInput) {
			fs.mkdirSync(rolesDir, { recursive: true })
			const targetPath = snapshotPath(input.roleId)
			const snapshot: RoleSnapshot = { version: ROLE_SNAPSHOT_FORMAT_VERSION, runId, ...input }
			writeFileAtomically(targetPath, JSON.stringify(snapshot))
		},
		read,
		// Each snapshot file is parsed in full to project its summary: continuation is rare, so reading every body is acceptable, and a metadata index is the deferred optimization.
		list(): RoleSnapshotSummary[] {
			if (!isCurrentRunFormat(baseDir, runId)) return []
			if (!fs.existsSync(rolesDir)) return []
			const summaries: RoleSnapshotSummary[] = []
			for (const entry of fs.readdirSync(rolesDir)) {
				if (!entry.endsWith('.json')) continue
				const snapshot = read(entry.slice(0, -'.json'.length))
				if (snapshot === null) continue
				summaries.push({
					roleId: snapshot.roleId,
					roleName: snapshot.roleName,
					depth: snapshot.depth,
					parentRoleId: snapshot.parentRoleId,
					finishedAt: snapshot.finishedAt,
				})
			}
			return summaries
		},
	}
}

export const ROOT_SNAPSHOT_FILE_NAME = 'root.json'

// The single conversation a continuation replays, written by the entry role at a terminal. Missing, malformed, and unsupported files all read as absent because the snapshot is only an aid to the next continuation; the run itself must never fail over it.
export function createRootSnapshotStore(runId: string, baseDir: string): RootSnapshotStore {
	const runDir = path.resolve(baseDir, runId)
	const snapshotPath = path.resolve(runDir, ROOT_SNAPSHOT_FILE_NAME)

	function read(): RootSnapshot | null {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		if (!fs.existsSync(snapshotPath)) return null
		let text: string
		try {
			text = fs.readFileSync(snapshotPath, 'utf8')
		} catch {
			return null
		}
		const parsed = safeJsonParse(text)
		if (!parsed.ok) return null
		return isRootSnapshot(parsed.value) ? parsed.value : null
	}

	return {
		write(input: RootSnapshotInput) {
			fs.mkdirSync(runDir, { recursive: true })
			const snapshot: RootSnapshot = { ...input, version: ROOT_SNAPSHOT_FORMAT_VERSION, runId }
			writeFileAtomically(snapshotPath, JSON.stringify(snapshot))
		},
		read,
	}
}

export function createReadPriorRootSnapshot(baseDir: string): ReadPriorRootSnapshot {
	return (runId: string) => createRootSnapshotStore(runId, baseDir).read()
}

export function createReadRunCheckpointById(baseDir: string): ReadRunCheckpointById {
	return (runId: string) => {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		const checkpointPath = path.resolve(baseDir, runId, CHECKPOINT_FILE_NAME)
		return fs.existsSync(checkpointPath) ? fs.readFileSync(checkpointPath, 'utf8') : null
	}
}

export type RunCheckpointExists = (runId: string) => boolean

// Whether a run directory holds a checkpoint file, as a bare existence check: the run view's resumable flag consults it per poll, so it must not read (let alone parse) the checkpoint body the way createReadRunCheckpointById does.
export function createRunCheckpointExists(baseDir: string): RunCheckpointExists {
	return (runId) => isCurrentRunFormat(baseDir, runId) && fs.existsSync(path.resolve(baseDir, runId, CHECKPOINT_FILE_NAME))
}

export interface RunSnapshotRaw {
	metaText: string | null
	logText: string
}

export type ReadRunSnapshotById = (runId: string) => RunSnapshotRaw

// Reads any run's artifacts by id, so the server can serve the active run and any completed run without re-deriving closures per run.
// The single-active-run invariant is enforced at the submission layer, not here.
export function createReadRunSnapshotById(baseDir: string): ReadRunSnapshotById {
	return (runId: string) => {
		if (!isCurrentRunFormat(baseDir, runId)) return { metaText: null, logText: '' }
		const metaPath = path.resolve(baseDir, runId, META_FILE_NAME)
		const logPath = path.resolve(baseDir, runId, LOG_FILE_NAME)
		const metaText = fs.existsSync(metaPath) ? fs.readFileSync(metaPath, 'utf8') : null
		const logText = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : ''
		return { metaText, logText }
	}
}

export type ReadRunMetaById = (runId: string) => string | null
export type ReadRunMetaTextById = (runId: string) => string | null

// Reads a run's meta.json text without consulting the run manifest. Startup reconciliation needs the existing meta to preserve its fields when it terminalizes an unsupported run; every reader that interprets or renders run state must use the manifest-gated createReadRunMetaById instead.
export function createReadRunMetaTextById(baseDir: string): ReadRunMetaTextById {
	return (runId: string) => {
		const metaPath = path.resolve(baseDir, runId, META_FILE_NAME)
		return fs.existsSync(metaPath) ? fs.readFileSync(metaPath, 'utf8') : null
	}
}

// Reads only a current-format run's meta.json. The run list renders one summary per run and never touches log events, so it reads the small meta file rather than every run's full (and ever-growing) log on every poll.
export function createReadRunMetaById(baseDir: string): ReadRunMetaById {
	const readRunMetaTextById = createReadRunMetaTextById(baseDir)
	return (runId: string) => {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		return readRunMetaTextById(runId)
	}
}

export type WriteRunSummary = (summary: string) => void
export type ReadRunSummaryById = (runId: string) => string | null

const SUMMARY_FILE_NAME = 'summary.txt'

// The one-line run summary is plain text, not JSON: there is no schema to validate, and absence (or a whitespace-only file) simply means "no summary", so the UI falls back to the task text. The run directory is created if missing because a start-of-run summary write can land before the executor has created it.
export function createWriteRunSummary(runId: string, baseDir: string): WriteRunSummary {
	const runDir = path.resolve(baseDir, runId)
	return (summary: string) => {
		fs.mkdirSync(runDir, { recursive: true })
		fs.writeFileSync(path.resolve(runDir, SUMMARY_FILE_NAME), summary)
	}
}

export function createReadRunSummaryById(baseDir: string): ReadRunSummaryById {
	return (runId: string) => {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		const summaryPath = path.resolve(baseDir, runId, SUMMARY_FILE_NAME)
		if (!fs.existsSync(summaryPath)) return null
		const text = fs.readFileSync(summaryPath, 'utf8').trim()
		return text === '' ? null : text
	}
}

export type ReadTaskThreadSummaryTextById = (runId: string) => string | null
export type WriteTaskThreadSummaryTextById = (runId: string, text: string) => void

export const TASK_THREAD_SUMMARY_FILE_NAME = 'thread-summary.json'

// The task-thread summary artifact is a small versioned JSON document owned by the task-thread summary module; this leaf reads its raw text and writes it atomically, leaving parsing and validation to that module.
export function createReadTaskThreadSummaryTextById(baseDir: string): ReadTaskThreadSummaryTextById {
	return (runId) => {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		const summaryPath = path.resolve(baseDir, runId, TASK_THREAD_SUMMARY_FILE_NAME)
		if (!fs.existsSync(summaryPath)) return null
		return fs.readFileSync(summaryPath, 'utf8')
	}
}

export function createWriteTaskThreadSummaryTextById(baseDir: string): WriteTaskThreadSummaryTextById {
	return (runId, text) => {
		const runDir = path.resolve(baseDir, runId)
		fs.mkdirSync(runDir, { recursive: true })
		writeFileAtomically(path.resolve(runDir, TASK_THREAD_SUMMARY_FILE_NAME), text)
	}
}

export interface RunSummaryStats {
	meta: RunSnapshotFileStat | null
	summary: RunSnapshotFileStat | null
}

export type ReadRunSummaryStats = (runId: string) => RunSummaryStats

// Stats the two files a run-list summary is derived from without reading them, so the run-list cache revalidates each run per poll with two stat calls instead of two file reads plus a meta parse. summary.txt rides in the freshness key because the completion summary replaces the start one at a moment when meta.json does not change.
export function createReadRunSummaryStats(baseDir: string): ReadRunSummaryStats {
	return (runId: string) => {
		if (!isCurrentRunFormat(baseDir, runId)) return { meta: null, summary: null }
		const metaPath = path.resolve(baseDir, runId, META_FILE_NAME)
		const summaryPath = path.resolve(baseDir, runId, SUMMARY_FILE_NAME)
		return { meta: statOrNull(metaPath), summary: statOrNull(summaryPath) }
	}
}

export type ReadRunPlanById = (runId: string) => string | null

// Written only by the write_plan tool (source/executor/tools/plan.ts), which writes atomically (write-temp + rename), so a reader never sees a torn document.
export const PLAN_FILE_NAME = 'plan.md'

// Written only by the write_style_guide tool (source/executor/tools/style-guide.ts), which writes atomically (write-temp + rename), so a reader never sees a torn document.
export const STYLE_GUIDE_FILE_NAME = 'style-guide.md'

// Reads the run's plan document per request for the run view. Absence is normal (the planner may not have written one yet), and a read failure after the existence check (e.g. a permission or io error) degrades to "no plan" rather than failing the run view that serves it — a plan the UI cannot show must never 500 the view.
export function createReadRunPlanById(baseDir: string): ReadRunPlanById {
	return (runId: string) => {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		const planPath = path.resolve(baseDir, runId, PLAN_FILE_NAME)
		if (!fs.existsSync(planPath)) return null
		let text: string
		try {
			text = fs.readFileSync(planPath, 'utf8')
		} catch {
			return null
		}
		const trimmed = text.trim()
		return trimmed === '' ? null : trimmed
	}
}

export interface RunSnapshotFileStat {
	size: number
	mtimeMs: number
}

export interface RunSnapshotStats {
	meta: RunSnapshotFileStat | null
	log: RunSnapshotFileStat | null
}

export type ReadRunSnapshotStats = (runId: string) => RunSnapshotStats

// The freshness comparison the web caches run per request: same size and mtime means the file is unchanged, and null (the file is absent) only matches null.
export function isSameFileStat(a: RunSnapshotFileStat | null, b: RunSnapshotFileStat | null): boolean {
	if (a === null || b === null) return a === b
	return a.size === b.size && a.mtimeMs === b.mtimeMs
}

function statOrNull(filePath: string): RunSnapshotFileStat | null {
	if (!fs.existsSync(filePath)) return null
	const stat = fs.statSync(filePath)
	return { size: stat.size, mtimeMs: stat.mtimeMs }
}

// Stats a run's files without reading them. Size+mtime is the freshness key a snapshot cache validates against (the log is append-only, so every event changes its size), and a run with neither file is unknown — the cheap existence check the per-request handlers need before serving a snapshot.
export function createReadRunSnapshotStats(baseDir: string): ReadRunSnapshotStats {
	return (runId: string) => {
		if (!isCurrentRunFormat(baseDir, runId)) return { meta: null, log: null }
		const metaPath = path.resolve(baseDir, runId, META_FILE_NAME)
		const logPath = path.resolve(baseDir, runId, LOG_FILE_NAME)
		return { meta: statOrNull(metaPath), log: statOrNull(logPath) }
	}
}

export type ReadRunLogTextFrom = (runId: string, byteOffset: number) => string

// Reads a run's log.jsonl from a byte offset to the end of the file (offset 0 reads the whole log), so the snapshot cache re-reads only an active run's appended tail per poll instead of the whole ever-growing file. Stored offsets always fall just after a newline byte, which is never part of a multi-byte UTF-8 sequence, so reading from an offset cannot split a character.
export function createReadRunLogTextFrom(baseDir: string): ReadRunLogTextFrom {
	return (runId: string, byteOffset: number) => {
		if (!isCurrentRunFormat(baseDir, runId)) return ''
		const logPath = path.resolve(baseDir, runId, LOG_FILE_NAME)
		if (!fs.existsSync(logPath)) return ''
		const descriptor = fs.openSync(logPath, 'r')
		try {
			const size = fs.fstatSync(descriptor).size
			if (byteOffset >= size) return ''
			const buffer = Buffer.alloc(size - byteOffset)
			const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, byteOffset)
			return buffer.toString('utf8', 0, bytesRead)
		} finally {
			fs.closeSync(descriptor)
		}
	}
}

export type ReadRunLogTail = (runId: string, maxBytes: number) => string | null

// Reads at most maxBytes + 1 bytes from the end of a run's log, for on-demand diagnostics that must not allocate a whole ever-growing log. The plan reads one byte before the window so a line boundary is preserved, then trims only a genuinely partial leading line; an unknown run or absent log is null.
export function createReadRunLogTail(baseDir: string): ReadRunLogTail {
	return (runId, maxBytes) => {
		if (!isCurrentRunFormat(baseDir, runId)) return null
		const logPath = path.resolve(baseDir, runId, LOG_FILE_NAME)
		if (!fs.existsSync(logPath)) return null
		const descriptor = fs.openSync(logPath, 'r')
		try {
			const plan = planTailRead(fs.fstatSync(descriptor).size, maxBytes)
			if (plan.length === 0) return ''
			const buffer = Buffer.alloc(plan.length)
			const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, plan.start)
			const text = buffer.toString('utf8', 0, bytesRead)
			return trimTailText(text, plan.dropLeadingPartialLine)
		} finally {
			fs.closeSync(descriptor)
		}
	}
}

export type ListRunIds = () => string[]

export function createListRunIds(baseDir: string): ListRunIds {
	return () => {
		if (!fs.existsSync(baseDir)) return []
		return fs.readdirSync(baseDir).filter((entry) => fs.statSync(path.resolve(baseDir, entry)).isDirectory())
	}
}

// The run-list view hides directories this build cannot read: an unsupported or malformed manifest has no trustworthy meta or summary, and rendering it as an unknown in-progress run leaves the UI pulsing forever. Startup reconciliation and queue repair deliberately keep the raw listing.
export function createListCurrentRunIds(listRunIds: ListRunIds, readRunFormat: ReadRunFormat): ListRunIds {
	return () => listRunIds().filter((runId) => readRunFormat(runId) === 'current')
}

export interface ProjectSettings {
	effort?: EffortLevel
	// The project-wide default human-involvement level (docs/reference.md "Involvement channel"); absent means the deployment default applies.
	involvement?: InvolvementLevel
	// The project-wide default logging level (docs/reference.md "Logging level"); absent means the deployment default applies.
	logLevel?: LogLevel
}

export type ReadProjectSettings = () => ProjectSettings
export type WriteProjectSettings = (settings: ProjectSettings) => void

const SETTINGS_FILE_NAME = 'settings.json'

function settingsFilePath(workspaceRoot: string): string {
	return path.resolve(workspaceRoot, '.orchestration', SETTINGS_FILE_NAME)
}

function projectSettingsFields(value: ProjectSettings): ProjectSettings {
	return {
		...(value.effort !== undefined ? { effort: value.effort } : {}),
		...(value.involvement !== undefined ? { involvement: value.involvement } : {}),
		...(value.logLevel !== undefined ? { logLevel: value.logLevel } : {}),
	}
}

export function parseProjectSettingsText(text: string | null): ProjectSettings {
	if (text === null) return {}
	const parsed = safeJsonParse(text)
	if (!parsed.ok) return {}
	if (classifyVersion(parsed.value, SETTINGS_FORMAT_VERSION) !== 'current') return {}
	if (!isProjectSettings(parsed.value)) return {}
	return projectSettingsFields(parsed.value)
}

export function serializeProjectSettings(settings: ProjectSettings): string {
	return JSON.stringify({ version: SETTINGS_FORMAT_VERSION, ...projectSettingsFields(settings) }, null, 2)
}

export function createReadProjectSettings(workspaceRoot: string): ReadProjectSettings {
	const filePath = settingsFilePath(workspaceRoot)
	return () => {
		if (!fs.existsSync(filePath)) return {}
		let text: string
		try {
			text = fs.readFileSync(filePath, 'utf8')
		} catch {
			return {}
		}
		return parseProjectSettingsText(text)
	}
}

// Writes the project settings atomically (write-temp + rename) so a torn write cannot leave the file malformed for the next submission.
// The .orchestration directory is created if missing, since the first settings write may precede any run.
export function createWriteProjectSettings(workspaceRoot: string): WriteProjectSettings {
	const filePath = settingsFilePath(workspaceRoot)
	return (settings) => {
		const dir = path.dirname(filePath)
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
		writeFileAtomically(filePath, serializeProjectSettings(settings))
	}
}

export type ReadQueueText = () => string | null
export type WriteQueueText = (contents: string) => void

const QUEUE_FILE_NAME = 'queue.json'

function queueFilePath(workspaceRoot: string): string {
	return path.resolve(workspaceRoot, '.orchestration', QUEUE_FILE_NAME)
}

// The queue's text leaf: missing or unreadable reads as absent, and the queue module turns absence into an empty queue. The module owns parsing and validation, so this adapter never interprets the contents.
export function createReadQueueText(workspaceRoot: string): ReadQueueText {
	const filePath = queueFilePath(workspaceRoot)
	return () => {
		if (!fs.existsSync(filePath)) return null
		try {
			return fs.readFileSync(filePath, 'utf8')
		} catch {
			return null
		}
	}
}

// The queue's write leaf: atomic replacement (write-temp + rename), creating the .orchestration directory if needed, while the module supplies the serialized text.
export function createWriteQueueText(workspaceRoot: string): WriteQueueText {
	const filePath = queueFilePath(workspaceRoot)
	return (contents) => {
		const dir = path.dirname(filePath)
		if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
		const tempPath = `${filePath}.${process.pid}.tmp`
		fs.writeFileSync(tempPath, contents)
		fs.renameSync(tempPath, filePath)
	}
}

export type ReadPauseRequestById = (runId: string) => PauseIntent | null
export type WritePauseRequestResult = { ok: true; requestedAt: string } | { ok: false }
export type WritePauseRequest = (runId: string, requestedAt: string) => WritePauseRequestResult
export type DeletePauseRequest = (runId: string) => boolean

// The marker is tiny platform bookkeeping; a larger file is foreign or corrupt and reads as absent so a runaway document cannot be parsed into a pause.
export const PAUSE_REQUEST_MAX_BYTES = 8 * 1024

// The durable operator-pause marker is advisory bookkeeping: an absent, malformed, or foreign marker reads as absent and never fails a run.
export function parsePauseRequestText(text: string | null): PauseIntent | null {
	if (text === null) return null
	if (Buffer.byteLength(text, 'utf8') > PAUSE_REQUEST_MAX_BYTES) return null
	const parsed = safeJsonParse(text)
	return parsed.ok && isPauseIntent(parsed.value) ? parsed.value : null
}

export function createReadPauseRequestById(baseDir: string): ReadPauseRequestById {
	return (runId) => {
		const markerPath = path.resolve(baseDir, runId, PAUSE_REQUEST_FILE_NAME)
		if (!fs.existsSync(markerPath)) return null
		let text: string
		try {
			// The stat and read share one guard: a marker removed or replaced between existsSync and statSync is absent bookkeeping, not a boot failure.
			if (fs.statSync(markerPath).size > PAUSE_REQUEST_MAX_BYTES) return null
			text = fs.readFileSync(markerPath, 'utf8')
		} catch {
			return null
		}
		return parsePauseRequestText(text)
	}
}

// Writes the marker atomically before the live pause signal is sent. The first valid request wins: a repeat keeps the original timestamp so a live pause and a boot-materialized pause cannot disagree. A failed write is reported so the HTTP layer can refuse the request instead of accepting a pause it cannot honor across a crash.
export function createWritePauseRequest(baseDir: string): WritePauseRequest {
	const readPauseRequest = createReadPauseRequestById(baseDir)
	return (runId, requestedAt) => {
		const existing = readPauseRequest(runId)
		if (existing !== null) return { ok: true, requestedAt: existing.requestedAt }
		const markerPath = path.resolve(baseDir, runId, PAUSE_REQUEST_FILE_NAME)
		const intent: PauseIntent = { version: PAUSE_REQUEST_FORMAT_VERSION, requestedAt }
		try {
			fs.mkdirSync(path.dirname(markerPath), { recursive: true })
			writeFileAtomically(markerPath, JSON.stringify(intent))
			return { ok: true, requestedAt }
		} catch {
			return { ok: false }
		}
	}
}

// Best-effort cleanup: the marker is advisory, so a failed delete must not fail a settlement or a boot reconciliation. The boolean lets the operator resume refuse to start while a stale intent would still materialize a pause after a crash.
export function createDeletePauseRequest(baseDir: string): DeletePauseRequest {
	return (runId) => {
		const markerPath = path.resolve(baseDir, runId, PAUSE_REQUEST_FILE_NAME)
		try {
			if (fs.existsSync(markerPath)) fs.unlinkSync(markerPath)
			return true
		} catch {
			return false
		}
	}
}
