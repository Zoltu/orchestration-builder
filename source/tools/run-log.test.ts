import { describe, expect, test } from 'bun:test'
import type { LogEvent } from '../executor/types.js'
import { BODY_EXTERNALIZATION_THRESHOLD } from '../run-log/store/event-bodies.js'
import { agentProjectionMismatch, manifestWithLogFormat, migrationRefusalReason, planV2Migration, resolveCliRunDir } from './run-log.js'

const LARGE_REF = `sha256:${'a'.repeat(64)}`

function event(type: string, payload: unknown): LogEvent {
	return { timestamp: '2026-01-01T00:00:00.000Z', type, payload }
}

describe('planV2Migration', () => {
	test('externalizes large bodies and groups agent events by their owning role', () => {
		const large = 'x'.repeat(BODY_EXTERNALIZATION_THRESHOLD)
		const events = [
			event('role_start', { role: 'planner', roleId: 'planner-0-1' }),
			event('llm_call', { role: 'planner', roleId: 'planner-0-1', sent: large }),
			event('effort_set', { effort: 'quick' }),
		]
		const putValues: unknown[] = []
		const plan = planV2Migration(events, (value) => {
			putValues.push(value)
			return LARGE_REF
		})

		expect(putValues).toEqual([large])
		expect(plan.events.length).toBe(3)
		expect(plan.events.map((entry) => entry.seq)).toEqual([0, 1, 2])
		expect(plan.events[1]?.payload).toEqual({ role: 'planner', roleId: 'planner-0-1' })
		expect(plan.events[1]?.bodyRefs).toEqual({ sent: LARGE_REF })
		expect(plan.agentEvents.map((entry) => entry.roleId)).toEqual(['planner-0-1', 'planner-0-1'])
		expect(plan.agentEvents.map((entry) => entry.event.type)).toEqual(['role_start', 'llm_call'])
	})
})

describe('migration safety', () => {
	test('refuses a run with a checkpoint or a resumable meta status', () => {
		expect(migrationRefusalReason(true, 'success')).toContain('checkpoint')
		expect(migrationRefusalReason(false, 'running')).toContain('running')
		expect(migrationRefusalReason(false, 'suspended')).toContain('suspended')
		expect(migrationRefusalReason(false, 'needs_clarification')).toContain('needs_clarification')
		expect(migrationRefusalReason(false, 'success')).toBeNull()
		expect(migrationRefusalReason(false, 'error')).toBeNull()
		expect(migrationRefusalReason(false, undefined)).toBeNull()
	})

	test('updates the manifest log format while preserving its version and other fields', () => {
		const updated = manifestWithLogFormat(JSON.stringify({ version: 1, task: 'keep me' }))
		expect(JSON.parse(updated)).toEqual({ version: 1, task: 'keep me', logFormat: 2 })
		expect(JSON.parse(manifestWithLogFormat(null))).toEqual({ version: 1, logFormat: 2 })
		expect(() => manifestWithLogFormat('{bad')).toThrow('malformed')
	})
})

describe('agent projection verification', () => {
	test('reports count and last-event mismatches', () => {
		const first = event('role_start', { roleId: 'planner-0-1' })
		const second = event('role_finished', { roleId: 'planner-0-1' })
		expect(agentProjectionMismatch([first], [first, second])).toContain('line count')
		expect(agentProjectionMismatch([first, second], [first])).toContain('line count')
		expect(agentProjectionMismatch([first], [second])).toContain('last event')
		expect(agentProjectionMismatch([first, second], [first, second])).toBeNull()
		expect(agentProjectionMismatch([], [])).toBeNull()
	})
})

describe('resolveCliRunDir', () => {
	test('accepts a canonical run id and keeps it directly under the runs directory', () => {
		expect(resolveCliRunDir('/runs', 'run-20260101-000000')).toBe('/runs/run-20260101-000000')
	})

	test('rejects traversal, absolute paths, and malformed ids', () => {
		expect(() => resolveCliRunDir('/runs', '../escape')).toThrow('invalid run id')
		expect(() => resolveCliRunDir('/runs', '/etc/passwd')).toThrow('invalid run id')
		expect(() => resolveCliRunDir('/runs', 'run-20260101-000001/../escape')).toThrow('invalid run id')
		expect(() => resolveCliRunDir('/runs', 'not-a-run-id')).toThrow('invalid run id')
	})
})
