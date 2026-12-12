import * as path from 'node:path'
import type { LogEvent } from '../../executor/types.js'
import { parseLogEventLine, parseLogEvents } from '../parse.js'
import { isRoleIndexEvent, readAgentFileText, readRoleIndexText } from './agents.js'
import { createRunBodyStore } from './body-store.js'
import { DISPLAY_SKIPPED_BODY_PROPERTIES, materializeEvent as materializeEventWithBody, materializeEventForDisplay as materializeEventForDisplayWithBody, materializeEventWithBudget } from './event-bodies.js'
import { isV2RunLog, readRunLogFormat, RUN_LOG_FILE_NAME, RUN_LOG_FORMAT_VERSION, type RunLogFormatVersion } from './layout.js'
import { createLegacyV1RunLogStore } from './legacy-v1.js'
import { createV2AppendLog } from './v2-writer.js'
import type { ReadBody } from './event-bodies.js'
import { readFileSafely } from './safe-read.js'
import { createMaterializationBudget, MATERIALIZATION_MAX_BYTES } from './materialization-budget.js'

export type RunLogAppender = (event: LogEvent) => void
export type RunLogMaterializer = (event: LogEvent) => LogEvent
export type ReadRunLogAgentText = (roleId: string) => string | null
// Must exceed BODY_MAX_BYTES: an over-cap body stays inline, so an equal cap would make that log unreadable.
export const RUN_LOG_READ_MAX_BYTES = 512 * 1024 * 1024
// Legacy v1 logs predate the cap and can be larger; capping them would make an old in-flight run unresumable after an upgrade.
export const LEGACY_RUN_LOG_READ_MAX_BYTES = Number.MAX_SAFE_INTEGER

export function runLogReadMaxBytes(format: RunLogFormatVersion): number {
	return format === RUN_LOG_FORMAT_VERSION ? RUN_LOG_READ_MAX_BYTES : LEGACY_RUN_LOG_READ_MAX_BYTES
}

export interface RunLogStore {
	append: RunLogAppender
	readAgentText: ReadRunLogAgentText
	materializeEvent: RunLogMaterializer
	materializeEventForDisplay: RunLogMaterializer
	materializeEvents: (events: LogEvent[]) => LogEvent[]
}

function createV2RunLogStore(runDir: string): RunLogStore {
	const bodyStore = createRunBodyStore(runDir)
	let append: RunLogAppender | undefined
	return {
		append(event) {
			append ??= createV2AppendLog(runDir)
			append(event)
		},
		readAgentText(roleId) {
			return readAgentFileText(runDir, roleId)
		},
		materializeEvent(event) {
			return materializeEventWithBody(event, bodyStore.read)
		},
		materializeEventForDisplay(event) {
			return materializeEventForDisplayWithBody(event, bodyStore.read)
		},
		materializeEvents(events) {
			return events.map((event) => materializeEventWithBody(event, bodyStore.read))
		},
	}
}

function createRunLogStoreForRunDir(runDir: string): RunLogStore {
	if (!isV2RunLog(runDir)) return createLegacyV1RunLogStore(runDir)
	return createV2RunLogStore(runDir)
}

export function createRunLogStore(runId: string, baseDir: string): RunLogStore {
	return createRunLogStoreForRunDir(path.resolve(baseDir, runId))
}

export function createRunLogAppender(runId: string, baseDir: string): RunLogAppender {
	const runDir = path.resolve(baseDir, runId)
	let append: RunLogAppender | undefined
	return (event) => {
		append ??= createRunLogStoreForRunDir(runDir).append
		append(event)
	}
}

export function readRunLogAgentText(runId: string, roleId: string, baseDir: string): string | null {
	return createRunLogStore(runId, baseDir).readAgentText(roleId)
}

export function materializeRunLogEvent(runId: string, event: LogEvent, baseDir: string): LogEvent {
	return createRunLogStore(runId, baseDir).materializeEvent(event)
}

export function materializeRunLogEvents(runId: string, events: LogEvent[], baseDir: string): LogEvent[] {
	return createRunLogStore(runId, baseDir).materializeEvents(events)
}

export function materializeEventsForFormat(events: LogEvent[], format: RunLogFormatVersion, readBody: ReadBody): LogEvent[] {
	if (format !== RUN_LOG_FORMAT_VERSION) return events
	return events.map((event) => materializeEventWithBody(event, readBody))
}

export function materializeRunLogEventForDisplay(runId: string, event: LogEvent, baseDir: string): LogEvent {
	return createRunLogStore(runId, baseDir).materializeEventForDisplay(event)
}

export function createRunLogDisplayMaterializer(runId: string, baseDir: string, maxBytes: number = MATERIALIZATION_MAX_BYTES): RunLogMaterializer {
	const runDir = path.resolve(baseDir, runId)
	if (!isV2RunLog(runDir)) return (event) => event
	const bodyStore = createRunBodyStore(runDir)
	const budget = createMaterializationBudget(bodyStore, maxBytes)
	return (event) => materializeEventWithBudget(event, budget, DISPLAY_SKIPPED_BODY_PROPERTIES)
}

export class RunLogReadError extends Error {
	constructor(message: string) {
		super(message)
		this.name = 'RunLogReadError'
	}
}

export function readRunLogEventsRaw(runId: string, baseDir: string): LogEvent[] {
	const runDir = path.resolve(baseDir, runId)
	const result = readFileSafely(path.resolve(runDir, RUN_LOG_FILE_NAME), runLogReadMaxBytes(readRunLogFormat(runDir)))
	if (result.ok) return parseLogEvents(result.text)
	if (result.reason === 'missing') return []
	throw new RunLogReadError(result.reason === 'too-large' ? 'run log exceeds the safe read cap' : 'run log is not a readable regular file')
}

export function readAgentIndexEvents(runId: string, baseDir: string): LogEvent[] | null {
	const text = readRoleIndexText(path.resolve(baseDir, runId))
	if (text === null) return null
	const events: LogEvent[] = []
	for (const line of text.split('\n')) {
		if (line === '') continue
		const event = parseLogEventLine(line)
		if (event === null) return null
		if (!isRoleIndexEvent(event)) return null
		events.push(event)
	}
	return events
}

export function readRunLogEventsMaterialized(runId: string, baseDir: string): LogEvent[] {
	const runDir = path.resolve(baseDir, runId)
	const events = readRunLogEventsRaw(runId, baseDir)
	if (events.length === 0) return events
	if (!isV2RunLog(runDir) && !events.some((event) => event.bodyRefs !== undefined)) return events
	return createV2RunLogStore(runDir).materializeEvents(events)
}

export type { ExternalizedEvent, PutBody, ReadBody } from './event-bodies.js'
export { BODY_EXTERNALIZATION_THRESHOLD, BODY_OMITTED_PLACEHOLDER, collectBodyRefs, DISPLAY_SKIPPED_BODY_PROPERTIES, externalizeEvent, materializeEvent, materializeEventForDisplay, materializeEventWithBudget, MAX_BODY_REFS_PER_EVENT } from './event-bodies.js'
export { createMaterializationBudget, MATERIALIZATION_MAX_BYTES } from './materialization-budget.js'
export type { BodySizeReader, MaterializationBudget } from './materialization-budget.js'
export { BODIES_DIR_NAME, BODY_MAX_BYTES, BODY_REF_PREFIX, bodyTextIsValid, bodyTextWithinSizeCap, createRunBodyStore, formatBodyRef, isBodyRef, parseBodyRef, sha256HexOfText } from './body-store.js'
export type { ParsedBodyRef, RunBodyStore } from './body-store.js'
export { AGENTS_DIR_NAME, agentFileRoleIdOf, agentFilePath, appendAgentEvent, createAgentEventAppender, createRoleIndexAppender, ensureAgentsDirectory, isRoleIndexEvent, isSafeAgentRoleId, readAgentFileText, readRoleIndexText, ROLE_INDEX_FILE_NAME } from './agents.js'
export type { AgentEventAppender, RoleIndexAppender } from './agents.js'
export { hasCommittedV2RunLog, isV2RunLog, LOG_FORMAT_FILE_NAME, manifestDeclaresV2LogFormat, parseRunLogFormatText, readRunLogFormat, resolveRunLogFormat, RUN_LOG_FILE_NAME, RUN_LOG_FORMAT_VERSION, RUN_MANIFEST_FILE_NAME, serializeRunLogFormat } from './layout.js'
export type { RunLogFormatInputs, RunLogFormatMarker, RunLogFormatVersion } from './layout.js'
export { createV2AppendLog } from './v2-writer.js'
export type { V2AppendLog } from './v2-writer.js'
export { readFileSafely, readFileTailSafely, safeFileSize } from './safe-read.js'
export type { SafeFileRead, SafeTailRead } from './safe-read.js'
export { allocateRunSeq, createSeqAllocatorRegistry } from './sequence.js'
export { createLegacyV1RunLogStore } from './legacy-v1.js'
export type { LegacyV1RunLogStore } from './legacy-v1.js'
