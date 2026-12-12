import * as fs from 'node:fs'
import * as path from 'node:path'
import { isObject, safeJsonParse } from '../executor/validation.js'
import { isRunIdShape } from '../executor/run-id.js'
import { RUN_MANIFEST_VERSION } from '../executor/orchestration-version.js'
import { writeFileAtomically } from '../executor/persistence.js'
import type { LogEvent } from '../executor/types.js'
import { parseLogEvents, parseRunMeta } from '../run-log/parse.js'
import {
	agentFileRoleIdOf,
	BODY_EXTERNALIZATION_THRESHOLD,
	bodyTextWithinSizeCap,
	collectBodyRefs,
	createRunBodyStore,
	ensureAgentsDirectory,
	externalizeEvent,
	formatBodyRef,
	hasCommittedV2RunLog,
	isRoleIndexEvent,
	isSafeAgentRoleId,
	isV2RunLog,
	LOG_FORMAT_FILE_NAME,
	materializeRunLogEvents,
	readFileSafely,
	readRunLogAgentText,
	readRunLogEventsMaterialized,
	readRunLogFormat,
	ROLE_INDEX_FILE_NAME,
	RUN_LOG_FILE_NAME,
	RUN_LOG_READ_MAX_BYTES,
	RUN_LOG_FORMAT_VERSION,
	runLogReadMaxBytes,
	RUN_MANIFEST_FILE_NAME,
	serializeRunLogFormat,
	sha256HexOfText,
} from '../run-log/store/index.js'
import type { PutBody } from '../run-log/store/index.js'

export const LEGACY_LOG_FILE_NAME = 'log.v1.jsonl'
const SMALL_FILE_MAX_BYTES = 1024 * 1024

function readSafeText(filePath: string, maxBytes: number): string | null {
	const result = readFileSafely(filePath, maxBytes)
	return result.ok ? result.text : null
}

const RESUMABLE_STATUSES: ReadonlySet<string> = new Set(['running', 'suspended', 'needs_clarification'])

export interface MigrationAgentEvent {
	roleId: string
	event: LogEvent
}

export interface V2MigrationPlan {
	events: LogEvent[]
	agentEvents: MigrationAgentEvent[]
}

export function planV2Migration(events: LogEvent[], putBody: PutBody): V2MigrationPlan {
	const externalizedEvents = events.map((event, seq) => externalizeEvent({ ...event, seq }, putBody).event)
	const agentEvents: MigrationAgentEvent[] = []
	for (const event of externalizedEvents) {
		const roleId = agentFileRoleIdOf(event)
		if (roleId === null) continue
		agentEvents.push({ roleId, event })
	}
	return { events: externalizedEvents, agentEvents }
}

export function migrationRefusalReason(hasCheckpoint: boolean, metaStatus: string | undefined): string | null {
	if (hasCheckpoint) return 'the run has a live checkpoint (state.json)'
	if (metaStatus !== undefined && RESUMABLE_STATUSES.has(metaStatus)) return `the run status is "${metaStatus}"`
	return null
}

export function manifestWithLogFormat(text: string | null): string {
	if (text === null) return JSON.stringify({ version: RUN_MANIFEST_VERSION, logFormat: RUN_LOG_FORMAT_VERSION }, null, 2)
	const parsed = safeJsonParse(text)
	if (!parsed.ok || !isObject(parsed.value)) throw new Error('run manifest is malformed')
	return JSON.stringify({ ...parsed.value, logFormat: RUN_LOG_FORMAT_VERSION }, null, 2)
}

export function agentProjectionMismatch(agentEvents: LogEvent[], runEvents: LogEvent[]): string | null {
	if (agentEvents.length !== runEvents.length) return `line count ${agentEvents.length} differs from the run-level count ${runEvents.length}`
	if (agentEvents.length === 0) return null
	const agentLast = agentEvents[agentEvents.length - 1]
	const runLast = runEvents[runEvents.length - 1]
	if (agentLast === undefined || runLast === undefined) return 'projection is missing a last event'
	if (JSON.stringify(agentLast) !== JSON.stringify(runLast)) return 'last event differs from the run-level last event'
	return null
}

export function resolveCliRunDir(runsDir: string, runId: string): string {
	if (!isRunIdShape(runId)) throw new Error(`invalid run id: ${runId}`)
	const baseDir = path.resolve(runsDir)
	const runDir = path.resolve(baseDir, runId)
	if (path.dirname(runDir) !== baseDir) throw new Error(`run id escapes the runs directory: ${runId}`)
	return runDir
}

interface CommandLine {
	command: string | undefined
	positional: string[]
	runsDir: string | undefined
	out: string | undefined
	agent: string | undefined
	event: string | undefined
}

function parseCommandLine(argv: string[]): CommandLine {
	let command: string | undefined
	const positional: string[] = []
	let runsDir: string | undefined
	let out: string | undefined
	let agent: string | undefined
	let event: string | undefined
	for (let index = 0; index < argv.length; index++) {
		const argument = argv[index]
		if (argument === undefined) continue
		if (argument === '--runs' || argument === '--out' || argument === '--agent' || argument === '--event') {
			const value = argv[index + 1]
			if (value === undefined) throw new Error(`missing value for ${argument}`)
			if (argument === '--runs') runsDir = value
			if (argument === '--out') out = value
			if (argument === '--agent') agent = value
			if (argument === '--event') event = value
			index++
			continue
		}
		if (argument.startsWith('--')) throw new Error(`unknown option ${argument}`)
		if (command === undefined) {
			command = argument
			continue
		}
		positional.push(argument)
	}
	return { command, positional, runsDir, out, agent, event }
}

function defaultRunsDir(): string {
	const workspaceRoot = Bun.env.WORKSPACE_ROOT
	const root = workspaceRoot !== undefined && workspaceRoot !== '' ? workspaceRoot : '/workspace'
	return path.resolve(root, '.orchestration', 'runs')
}

function parseEventIndex(value: string | undefined): number | undefined {
	if (value === undefined) return undefined
	if (!/^\d+$/.test(value)) throw new Error(`--event must be a non-negative integer (got "${value}")`)
	const index = Number(value)
	if (!Number.isSafeInteger(index)) throw new Error(`--event is too large: ${value}`)
	return index
}

function requireRunId(commandLine: CommandLine): string {
	const runId = commandLine.positional[0]
	if (runId === undefined) throw new Error('a run id is required')
	return runId
}

function serializeEvents(events: LogEvent[]): string {
	return events.map((event) => JSON.stringify(event) + '\n').join('')
}

function writeAgentFiles(runDir: string, agentEvents: MigrationAgentEvent[]): void {
	const agentsDir = ensureAgentsDirectory(runDir)
	const linesByRole = new Map<string, string[]>()
	for (const entry of agentEvents) {
		if (!isSafeAgentRoleId(entry.roleId)) throw new Error(`invalid role id: ${entry.roleId}`)
		const lines = linesByRole.get(entry.roleId) ?? []
		lines.push(JSON.stringify(entry.event))
		linesByRole.set(entry.roleId, lines)
	}
	for (const [roleId, lines] of linesByRole) {
		writeFileAtomically(path.join(agentsDir, `${roleId}.jsonl`), lines.join('\n') + '\n')
	}
	const roleIndexLines = agentEvents.filter((entry) => isRoleIndexEvent(entry.event)).map((entry) => JSON.stringify(entry.event))
	if (roleIndexLines.length > 0) writeFileAtomically(path.join(agentsDir, ROLE_INDEX_FILE_NAME), roleIndexLines.join('\n') + '\n')
}

function metaStatusOf(runDir: string): string | undefined {
	const text = readSafeText(path.resolve(runDir, 'meta.json'), SMALL_FILE_MAX_BYTES)
	if (text === null) return undefined
	const meta = parseRunMeta(text)
	return meta?.status
}

function planPut(value: unknown): string | null {
	const text = JSON.stringify(value)
	if (text === undefined || !bodyTextWithinSizeCap(text)) return null
	return formatBodyRef(sha256HexOfText(text))
}

function writeMigratedBodies(events: LogEvent[], bodyStore: ReturnType<typeof createRunBodyStore>): void {
	for (const event of events) {
		if (!isObject(event.payload)) continue
		for (const value of Object.values(event.payload)) {
			const text = JSON.stringify(value)
			if (text === undefined || text.length < BODY_EXTERNALIZATION_THRESHOLD) continue
			bodyStore.put(value)
		}
	}
}

function migrateRunLog(runId: string, runsDir: string): void {
	const runDir = resolveCliRunDir(runsDir, runId)
	if (!fs.existsSync(runDir)) throw new Error(`run directory not found: ${runId}`)
	if (hasCommittedV2RunLog(runDir)) {
		console.log(`run ${runId} is already v2; nothing to do`)
		return
	}
	const refusal = migrationRefusalReason(fs.existsSync(path.resolve(runDir, 'state.json')), metaStatusOf(runDir))
	if (refusal !== null) throw new Error(`refusing to migrate run ${runId}: ${refusal}`)
	const logPath = path.resolve(runDir, RUN_LOG_FILE_NAME)
	const readMaxBytes = runLogReadMaxBytes(readRunLogFormat(runDir))
	const currentText = readSafeText(logPath, readMaxBytes)
	if (currentText === null) throw new Error(`run ${runId} has no readable ${RUN_LOG_FILE_NAME}`)
	const currentEvents = parseLogEvents(currentText)
	const currentHasBodyRefs = collectBodyRefs(currentEvents).length > 0
	const legacyPath = path.resolve(runDir, LEGACY_LOG_FILE_NAME)
	const legacyExists = fs.existsSync(legacyPath)
	const legacyText = legacyExists ? readSafeText(legacyPath, readMaxBytes) : null
	if (legacyExists && legacyText === null) throw new Error(`existing ${LEGACY_LOG_FILE_NAME} is unreadable`)
	const sourceText = currentHasBodyRefs && legacyText !== null ? legacyText : currentText
	if (!currentHasBodyRefs && legacyText !== null && legacyText !== currentText) {
		throw new Error(`refusing to overwrite ${LEGACY_LOG_FILE_NAME}: it differs from ${RUN_LOG_FILE_NAME}`)
	}
	const manifestPath = path.resolve(runDir, RUN_MANIFEST_FILE_NAME)
	const manifestText = readSafeText(manifestPath, SMALL_FILE_MAX_BYTES)
	const updatedManifest = manifestWithLogFormat(manifestText)
	const sourceEvents = parseLogEvents(sourceText)
	const plan = planV2Migration(sourceEvents, planPut)
	const bodyStore = createRunBodyStore(runDir)
	writeMigratedBodies(sourceEvents, bodyStore)
	writeAgentFiles(runDir, plan.agentEvents)
	if (!legacyExists) writeFileAtomically(legacyPath, sourceText)
	writeFileAtomically(logPath, serializeEvents(plan.events))
	writeFileAtomically(path.resolve(runDir, LOG_FORMAT_FILE_NAME), serializeRunLogFormat())
	writeFileAtomically(manifestPath, updatedManifest)
	console.log(`migrated run ${runId} to v2 (${plan.events.length} events, ${plan.agentEvents.length} agent events)`)
}

function exportRunLog(runId: string, runsDir: string, outPath: string | undefined): void {
	const runDir = resolveCliRunDir(runsDir, runId)
	if (!fs.existsSync(runDir)) throw new Error(`run directory not found: ${runId}`)
	const text = serializeEvents(readRunLogEventsMaterialized(runId, runsDir))
	if (outPath === undefined) {
		process.stdout.write(text)
		return
	}
	const targetPath = path.resolve(outPath)
	fs.mkdirSync(path.dirname(targetPath), { recursive: true })
	writeFileAtomically(targetPath, text)
	console.log(`exported run ${runId} to ${targetPath}`)
}

function selectedAgentEvents(runId: string, runsDir: string, roleId: string): LogEvent[] {
	if (!isSafeAgentRoleId(roleId)) throw new Error(`invalid role id: ${roleId}`)
	const agentText = readRunLogAgentText(runId, roleId, runsDir)
	if (agentText !== null) return materializeRunLogEvents(runId, parseLogEvents(agentText), runsDir)
	return readRunLogEventsMaterialized(runId, runsDir).filter((event) => agentFileRoleIdOf(event) === roleId)
}

function catRunLog(runId: string, runsDir: string, roleId: string | undefined, eventIndex: number | undefined): void {
	const events = roleId === undefined ? readRunLogEventsMaterialized(runId, runsDir) : selectedAgentEvents(runId, runsDir, roleId)
	if (eventIndex === undefined) {
		process.stdout.write(serializeEvents(events))
		return
	}
	const event = events[eventIndex]
	if (event === undefined) throw new Error(`event index ${eventIndex} is out of range (${events.length} events)`)
	process.stdout.write(JSON.stringify(event) + '\n')
}

function eventsFromTextFile(filePath: string): LogEvent[] {
	const text = readSafeText(filePath, RUN_LOG_READ_MAX_BYTES)
	return text === null ? [] : parseLogEvents(text)
}

function verifyRunLog(runId: string, runsDir: string): boolean {
	const runDir = resolveCliRunDir(runsDir, runId)
	if (!fs.existsSync(runDir)) throw new Error(`run directory not found: ${runId}`)
	const runEvents = eventsFromTextFile(path.resolve(runDir, RUN_LOG_FILE_NAME))
	const hasBodyRefs = collectBodyRefs(runEvents).length > 0
	if (!isV2RunLog(runDir) && !hasBodyRefs) {
		console.log(`run ${runId} is legacy v1; it has no bodies to verify`)
		return true
	}
	const bodyStore = createRunBodyStore(runDir)
	const failures: string[] = []
	const checkEvents = (label: string, events: LogEvent[]): void => {
		for (const ref of collectBodyRefs(events)) {
			if (bodyStore.verify(ref)) continue
			failures.push(`${label}: missing or corrupt body ${ref}`)
		}
	}
	checkEvents(RUN_LOG_FILE_NAME, runEvents)
	const eventsByRole = new Map<string, LogEvent[]>()
	for (const event of runEvents) {
		const roleId = agentFileRoleIdOf(event)
		if (roleId === null) continue
		const events = eventsByRole.get(roleId) ?? []
		events.push(event)
		eventsByRole.set(roleId, events)
	}
	const agentsDir = path.resolve(runDir, 'agents')
	if (fs.existsSync(agentsDir)) {
		const agentsStat = fs.lstatSync(agentsDir)
		if (agentsStat.isSymbolicLink() || !agentsStat.isDirectory()) {
			failures.push('agents: not a real directory')
		} else {
			const roleIndexEvents = eventsFromTextFile(path.resolve(agentsDir, ROLE_INDEX_FILE_NAME))
			const expectedRoleIndex = runEvents.filter(isRoleIndexEvent)
			if (roleIndexEvents.length > 0 || expectedRoleIndex.length > 0) {
				const mismatch = agentProjectionMismatch(roleIndexEvents, expectedRoleIndex)
				if (mismatch !== null) failures.push(`agents/${ROLE_INDEX_FILE_NAME}: ${mismatch}`)
			}
			for (const entry of fs.readdirSync(agentsDir)) {
				if (!entry.endsWith('.jsonl') || entry === ROLE_INDEX_FILE_NAME) continue
				const roleId = entry.slice(0, -'.jsonl'.length)
				const agentEvents = eventsFromTextFile(path.resolve(agentsDir, entry))
				checkEvents(`agents/${entry}`, agentEvents)
				const mismatch = agentProjectionMismatch(agentEvents, eventsByRole.get(roleId) ?? [])
				if (mismatch !== null) failures.push(`agents/${entry}: ${mismatch}`)
			}
		}
	}
	if (failures.length > 0) {
		for (const failure of failures) console.error(`verify: FAIL ${failure}`)
		console.error(`verify: ${failures.length} failure(s)`)
		return false
	}
	console.log(`verify: run ${runId} OK`)
	return true
}

function printUsage(): void {
	console.error('usage: bun source/tools/run-log.ts <migrate|export|cat|verify> <runId> [--runs <dir>] [--out <path>] [--agent <roleId>] [--event <index>]')
}

function main(): void {
	const commandLine = parseCommandLine(process.argv.slice(2))
	const command = commandLine.command
	if (command === undefined) {
		printUsage()
		process.exitCode = 1
		return
	}
	const runsDir = path.resolve(commandLine.runsDir ?? defaultRunsDir())
	const runId = requireRunId(commandLine)
	resolveCliRunDir(runsDir, runId)
	if (command === 'migrate') {
		migrateRunLog(runId, runsDir)
		return
	}
	if (command === 'export') {
		exportRunLog(runId, runsDir, commandLine.out)
		return
	}
	if (command === 'cat') {
		catRunLog(runId, runsDir, commandLine.agent, parseEventIndex(commandLine.event))
		return
	}
	if (command === 'verify') {
		if (!verifyRunLog(runId, runsDir)) process.exitCode = 1
		return
	}
	printUsage()
	process.exitCode = 1
}

if (import.meta.main) main()
