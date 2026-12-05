import { describe, expect, test } from 'bun:test'
import {
	LEGACY_RUN_LOG_FORMAT_VERSION,
	manifestDeclaresV2LogFormat,
	parseRunLogFormatText,
	resolveRunLogFormat,
	RUN_LOG_FORMAT_VERSION,
	serializeRunLogFormat,
} from './layout.js'

const validMarker = serializeRunLogFormat()
const manifestV2 = JSON.stringify({ version: 1, logFormat: 2 })
const legacyManifest = JSON.stringify({ version: 1 })

describe('run log format marker', () => {
	test('serializes the exact version 2 marker', () => {
		expect(validMarker).toBe('{"version":2}')
		expect(parseRunLogFormatText(validMarker)).toEqual({ version: RUN_LOG_FORMAT_VERSION })
	})

	test('rejects malformed and unsupported markers', () => {
		expect(parseRunLogFormatText(null)).toBeNull()
		expect(parseRunLogFormatText('not json')).toBeNull()
		expect(parseRunLogFormatText(JSON.stringify({ version: 1 }))).toBeNull()
		expect(parseRunLogFormatText(JSON.stringify({ version: 3 }))).toBeNull()
	})
})

describe('resolveRunLogFormat', () => {
	test('a valid marker wins over the manifest and directory evidence', () => {
		expect(resolveRunLogFormat({ markerText: validMarker, manifestText: legacyManifest, hasBodyOrAgentDirectory: false })).toBe(RUN_LOG_FORMAT_VERSION)
		expect(resolveRunLogFormat({ markerText: validMarker, manifestText: manifestV2, hasBodyOrAgentDirectory: true })).toBe(RUN_LOG_FORMAT_VERSION)
	})

	test('a malformed marker falls through to manifest and directory evidence', () => {
		expect(resolveRunLogFormat({ markerText: '{nope', manifestText: manifestV2, hasBodyOrAgentDirectory: true })).toBe(RUN_LOG_FORMAT_VERSION)
		expect(resolveRunLogFormat({ markerText: JSON.stringify({ version: 3 }), manifestText: legacyManifest, hasBodyOrAgentDirectory: true })).toBe(RUN_LOG_FORMAT_VERSION)
		expect(resolveRunLogFormat({ markerText: '{nope', manifestText: legacyManifest, hasBodyOrAgentDirectory: false })).toBe(LEGACY_RUN_LOG_FORMAT_VERSION)
	})

	test('without a marker, the manifest logFormat declares v2', () => {
		expect(manifestDeclaresV2LogFormat(manifestV2)).toBe(true)
		expect(manifestDeclaresV2LogFormat(legacyManifest)).toBe(false)
		expect(resolveRunLogFormat({ markerText: null, manifestText: manifestV2, hasBodyOrAgentDirectory: false })).toBe(RUN_LOG_FORMAT_VERSION)
	})

	test('without a marker or manifest declaration, bodies or agents evidence reads as v2', () => {
		expect(resolveRunLogFormat({ markerText: null, manifestText: legacyManifest, hasBodyOrAgentDirectory: true })).toBe(RUN_LOG_FORMAT_VERSION)
	})

	test('a run with no marker, manifest declaration, bodies, or agents remains legacy', () => {
		expect(resolveRunLogFormat({ markerText: null, manifestText: legacyManifest, hasBodyOrAgentDirectory: false })).toBe(LEGACY_RUN_LOG_FORMAT_VERSION)
		expect(resolveRunLogFormat({ markerText: null, manifestText: '{bad', hasBodyOrAgentDirectory: false })).toBe(LEGACY_RUN_LOG_FORMAT_VERSION)
		expect(resolveRunLogFormat({ markerText: null, manifestText: JSON.stringify({ version: 1, logFormat: 3 }), hasBodyOrAgentDirectory: false })).toBe(LEGACY_RUN_LOG_FORMAT_VERSION)
	})
})
