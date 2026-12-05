import * as fs from 'node:fs'
import * as path from 'node:path'
import { isObject, safeJsonParse } from '../../executor/validation.js'
import { AGENTS_DIR_NAME } from './agents.js'
import { BODIES_DIR_NAME } from './body-store.js'
import { readFileSafely } from './safe-read.js'

export const RUN_LOG_FILE_NAME = 'log.jsonl'
export const RUN_MANIFEST_FILE_NAME = 'manifest.json'
export const LOG_FORMAT_FILE_NAME = 'log-format.json'
export const RUN_LOG_FORMAT_VERSION = 2
export const LEGACY_RUN_LOG_FORMAT_VERSION = 1
export const LOG_FORMAT_MAX_BYTES = 4 * 1024
const RUN_MANIFEST_MAX_BYTES = 1024 * 1024

export type RunLogFormatVersion = typeof LEGACY_RUN_LOG_FORMAT_VERSION | typeof RUN_LOG_FORMAT_VERSION

export interface RunLogFormatMarker {
	version: RunLogFormatVersion
}

export interface RunLogFormatInputs {
	markerText: string | null
	manifestText: string | null
	hasBodyOrAgentDirectory: boolean
}

export function serializeRunLogFormat(): string {
	return JSON.stringify({ version: RUN_LOG_FORMAT_VERSION })
}

export function parseRunLogFormatText(text: string | null): RunLogFormatMarker | null {
	if (text === null) return null
	const parsed = safeJsonParse(text)
	if (!parsed.ok) return null
	if (!isObject(parsed.value)) return null
	if (parsed.value.version !== RUN_LOG_FORMAT_VERSION) return null
	return { version: RUN_LOG_FORMAT_VERSION }
}

export function manifestDeclaresV2LogFormat(text: string | null): boolean {
	if (text === null) return false
	const parsed = safeJsonParse(text)
	if (!parsed.ok) return false
	if (!isObject(parsed.value)) return false
	return parsed.value.logFormat === RUN_LOG_FORMAT_VERSION
}

// Precedence is deliberate: a present marker is authoritative, then the manifest's additive declaration, then the evidence left by an interrupted migration. Absent all three, the run is legacy v1.
export function resolveRunLogFormat(inputs: RunLogFormatInputs): RunLogFormatVersion {
	if (inputs.markerText !== null) {
		const marker = parseRunLogFormatText(inputs.markerText)
		if (marker !== null) return marker.version
	}
	if (manifestDeclaresV2LogFormat(inputs.manifestText)) return RUN_LOG_FORMAT_VERSION
	if (inputs.hasBodyOrAgentDirectory) return RUN_LOG_FORMAT_VERSION
	return LEGACY_RUN_LOG_FORMAT_VERSION
}

function readFileIfPresent(filePath: string, maxBytes: number): string | null {
	const result = readFileSafely(filePath, maxBytes)
	return result.ok ? result.text : null
}

function formatInputsFor(runDir: string): RunLogFormatInputs {
	return {
		markerText: readFileIfPresent(path.resolve(runDir, LOG_FORMAT_FILE_NAME), LOG_FORMAT_MAX_BYTES),
		manifestText: readFileIfPresent(path.resolve(runDir, RUN_MANIFEST_FILE_NAME), RUN_MANIFEST_MAX_BYTES),
		hasBodyOrAgentDirectory: fs.existsSync(path.resolve(runDir, BODIES_DIR_NAME)) || fs.existsSync(path.resolve(runDir, AGENTS_DIR_NAME)),
	}
}

export function readRunLogFormat(runDir: string): RunLogFormatVersion {
	return resolveRunLogFormat(formatInputsFor(runDir))
}

export function hasCommittedV2RunLog(runDir: string): boolean {
	const markerText = readFileIfPresent(path.resolve(runDir, LOG_FORMAT_FILE_NAME), LOG_FORMAT_MAX_BYTES)
	if (markerText !== null && parseRunLogFormatText(markerText) !== null) return true
	return manifestDeclaresV2LogFormat(readFileIfPresent(path.resolve(runDir, RUN_MANIFEST_FILE_NAME), RUN_MANIFEST_MAX_BYTES))
}

export function isV2RunLog(runDir: string): boolean {
	return readRunLogFormat(runDir) === RUN_LOG_FORMAT_VERSION
}
