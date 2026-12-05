import * as fs from 'node:fs'
import { createToolError } from '../errors.js'
import { createReadRunFormat, type MaterializeRunLogEvent } from '../persistence.js'
import type { ToolHandler } from './tool-dispatch.js'
import type { LogEvent, ToolResult } from '../types.js'
import { parseLogEventLine } from '../../run-log/parse.js'
import { optionalNonNegativeInt, optionalPositiveInt } from './shared.js'

export interface RunLogToolConfig {
	logPath: string
	runsBaseDir: string
	runId: string
	materializeEvent: MaterializeRunLogEvent
}

// Pagination defaults and hard caps. Both tools return whole events, and llm_call payloads carry full conversations, so the caps are what keep one call from flooding the handler's context on a long run.
export const READ_RUN_LOG_DEFAULT_LIMIT = 50
export const READ_RUN_LOG_MAX_LIMIT = 200
export const SEARCH_RUN_LOG_DEFAULT_LIMIT = 20
export const SEARCH_RUN_LOG_MAX_LIMIT = 50
export const SEARCH_RUN_LOG_MAX_MATERIALIZED_EVENTS = 200

// Chars of surrounding raw-line context on each side of a search match — the same excerpt shape the role-inspection search uses, widened a little because log lines are serialized JSON whose payload text is denser than conversation prose.
export const SEARCH_RUN_LOG_WINDOW_RADIUS = 200

// One parsed log event: its position in the full event sequence, the event fields, and the raw serialized line the search excerpts window into.
export interface RunLogEntry extends LogEvent {
	index: number
	rawLine: string
}

// Lenient parse of the log's lines: a line that fails JSON.parse (a torn write, possible because the log is append-only and a reader can race the writer) or is not a timestamped event object is skipped, so a partially written tail never fails a read.
export function parseRunLogEntries(text: string): RunLogEntry[] {
	const entries: RunLogEntry[] = []
	for (const line of text.split('\n')) {
		const event = parseLogEventLine(line)
		if (event === null) continue
		entries.push({ index: entries.length, ...event, rawLine: line })
	}
	return entries
}

function eventOfEntry(entry: RunLogEntry): LogEvent {
	const event: LogEvent = { timestamp: entry.timestamp, type: entry.type, payload: entry.payload }
	if (entry.bodyRefs !== undefined) event.bodyRefs = entry.bodyRefs
	return event
}

function materializedEntry(entry: RunLogEntry, materializeEvent: MaterializeRunLogEvent): RunLogEntry {
	const event = materializeEvent(eventOfEntry(entry))
	return { index: entry.index, timestamp: event.timestamp, type: event.type, payload: event.payload, rawLine: JSON.stringify(event) }
}

export function materializeRunLogEntries(entries: RunLogEntry[], materializeEvent: MaterializeRunLogEvent): RunLogEntry[] {
	return entries.map((entry) => materializedEntry(entry, materializeEvent))
}

export interface RunLogPageEvent {
	index: number
	timestamp: string
	type: string
	payload: unknown
}

export interface RunLogPage {
	events: RunLogPageEvent[]
	totalEvents: number
	hasMore: boolean
}

// Pagination is over parsed events, not bytes; the requested limit is capped so one read cannot return the log's full llm_call conversations.
export function readRunLogPage(entries: RunLogEntry[], offset: number, requestedLimit: number): RunLogPage {
	const limit = Math.min(requestedLimit, READ_RUN_LOG_MAX_LIMIT)
	const events: RunLogPageEvent[] = []
	for (const entry of entries.slice(offset, offset + limit)) {
		events.push({ index: entry.index, timestamp: entry.timestamp, type: entry.type, payload: entry.payload })
	}
	return { events, totalEvents: entries.length, hasMore: offset + events.length < entries.length }
}

export function materializeRunLogPage(entries: RunLogEntry[], offset: number, requestedLimit: number, materializeEvent: MaterializeRunLogEvent): RunLogPage {
	const limit = Math.min(requestedLimit, READ_RUN_LOG_MAX_LIMIT)
	const events: RunLogPageEvent[] = []
	for (const entry of entries.slice(offset, offset + limit)) {
		const materialized = materializedEntry(entry, materializeEvent)
		events.push({ index: materialized.index, timestamp: materialized.timestamp, type: materialized.type, payload: materialized.payload })
	}
	return { events, totalEvents: entries.length, hasMore: offset + events.length < entries.length }
}

export interface RunLogSearchMatch {
	index: number
	timestamp: string
	type: string
	window: string
}

export interface RunLogSearchResult {
	matches: RunLogSearchMatch[]
	totalMatches: number
}

export interface SearchRunLogOptions {
	query: string
	type?: string
	requestedLimit: number
}

function excerptWindow(line: string, offset: number, matchLength: number): string {
	const start = Math.max(0, offset - SEARCH_RUN_LOG_WINDOW_RADIUS)
	const end = Math.min(line.length, offset + matchLength + SEARCH_RUN_LOG_WINDOW_RADIUS)
	return line.slice(start, end)
}

// Plain case-insensitive substring over each event's raw serialized line (so payload text matches without re-serializing), one excerpt per matching event around its first occurrence. Returned matches are capped so a common query cannot flood the handler's context; totalMatches reports the uncapped count so the caller knows when to narrow the query or add a type filter.
export function searchRunLog(entries: RunLogEntry[], options: SearchRunLogOptions): RunLogSearchResult {
	const limit = Math.min(options.requestedLimit, SEARCH_RUN_LOG_MAX_LIMIT)
	const needle = options.query.toLowerCase()
	const matches: RunLogSearchMatch[] = []
	let totalMatches = 0
	for (const entry of entries) {
		if (options.type !== undefined && entry.type !== options.type) continue
		const offset = entry.rawLine.toLowerCase().indexOf(needle)
		if (offset === -1) continue
		totalMatches++
		if (matches.length >= limit) continue
		matches.push({ index: entry.index, timestamp: entry.timestamp, type: entry.type, window: excerptWindow(entry.rawLine, offset, options.query.length) })
	}
	return { matches, totalMatches }
}

// Search checks metadata on every event but materializes body-bearing events only up to a fixed candidate budget, so a query cannot force one call to load every body in a long run.
export function searchRunLogMaterialized(
	entries: RunLogEntry[],
	options: SearchRunLogOptions,
	materializeEvent: MaterializeRunLogEvent,
	maxMaterializedEvents: number = SEARCH_RUN_LOG_MAX_MATERIALIZED_EVENTS,
): RunLogSearchResult {
	const limit = Math.min(options.requestedLimit, SEARCH_RUN_LOG_MAX_LIMIT)
	const needle = options.query.toLowerCase()
	const matches: RunLogSearchMatch[] = []
	let totalMatches = 0
	let materializedCount = 0
	for (const entry of entries) {
		if (options.type !== undefined && entry.type !== options.type) continue
		let line = entry.rawLine
		if (entry.bodyRefs !== undefined && materializedCount < maxMaterializedEvents) {
			line = materializedEntry(entry, materializeEvent).rawLine
			materializedCount++
		}
		const offset = line.toLowerCase().indexOf(needle)
		if (offset === -1) continue
		totalMatches++
		if (matches.length >= limit) continue
		matches.push({ index: entry.index, timestamp: entry.timestamp, type: entry.type, window: excerptWindow(line, offset, options.query.length) })
	}
	return { matches, totalMatches }
}

function readRunLogEntries(logPath: string): { ok: true; entries: RunLogEntry[] } | { ok: false; result: ToolResult } {
	// A missing log is a normal state (the tools can be invoked before the run's first event lands), reported as unavailable rather than an IO error.
	if (!fs.existsSync(logPath)) return { ok: false, result: createToolError('unavailable', 'this run has no log yet') }
	let text: string
	try {
		text = fs.readFileSync(logPath, 'utf8')
	} catch {
		return { ok: false, result: createToolError('unavailable', 'Cannot read run log') }
	}
	return { ok: true, entries: parseRunLogEntries(text) }
}

function unavailableMaterializationResult(error: unknown): ToolResult {
	const message = error instanceof Error && error.message !== '' ? error.message : 'Cannot materialize run log'
	return createToolError('unavailable', message)
}

function createReadRunLog(config: RunLogToolConfig): ToolHandler {
	const readRunFormat = createReadRunFormat(config.runsBaseDir)
	return (args) => {
		if (readRunFormat(config.runId) !== 'current') return createToolError('unavailable', 'this run format is not supported by the current build')
		const offset = optionalNonNegativeInt(args['offset'], 0)
		if (offset === null) return createToolError('invalid_arguments', 'offset must be a non-negative integer')
		const limit = optionalPositiveInt(args['limit'], READ_RUN_LOG_DEFAULT_LIMIT)
		if (limit === null) return createToolError('invalid_arguments', 'limit must be a positive integer')
		const read = readRunLogEntries(config.logPath)
		if (!read.ok) return read.result
		try {
			return { kind: 'success', data: materializeRunLogPage(read.entries, offset, limit, config.materializeEvent) }
		} catch (error) {
			return unavailableMaterializationResult(error)
		}
	}
}

function createSearchRunLog(config: RunLogToolConfig): ToolHandler {
	const readRunFormat = createReadRunFormat(config.runsBaseDir)
	return (args) => {
		if (readRunFormat(config.runId) !== 'current') return createToolError('unavailable', 'this run format is not supported by the current build')
		const queryValue = args['query']
		if (typeof queryValue !== 'string' || queryValue === '') {
			return createToolError('invalid_arguments', 'query must be a non-empty string')
		}
		const typeValue = args['type']
		if (typeValue !== undefined && (typeof typeValue !== 'string' || typeValue === '')) {
			return createToolError('invalid_arguments', 'type must be a non-empty string')
		}
		const limit = optionalPositiveInt(args['limit'], SEARCH_RUN_LOG_DEFAULT_LIMIT)
		if (limit === null) return createToolError('invalid_arguments', 'limit must be a positive integer')
		const read = readRunLogEntries(config.logPath)
		if (!read.ok) return read.result
		try {
			return { kind: 'success', data: searchRunLogMaterialized(read.entries, { query: queryValue, ...(typeValue !== undefined ? { type: typeValue } : {}), requestedLimit: limit }, config.materializeEvent) }
		} catch (error) {
			return unavailableMaterializationResult(error)
		}
	}
}

export function createRunLogToolHandlers(config: RunLogToolConfig): Record<string, ToolHandler> {
	return { read_run_log: createReadRunLog(config), search_run_log: createSearchRunLog(config) }
}
