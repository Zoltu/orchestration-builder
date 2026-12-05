import { describe, expect, test } from 'bun:test'
import type { LogEvent } from '../../executor/types.js'
import { agentFileRoleIdOf, isRoleIndexEvent, isSafeAgentRoleId } from './agents.js'

function eventWith(payload: unknown): LogEvent {
	return { timestamp: '2026-01-01T00:00:00.000Z', type: 'llm_call', payload }
}

describe('agentFileRoleIdOf', () => {
	test('prefers payload.roleId', () => {
		expect(agentFileRoleIdOf(eventWith({ roleId: 'coder-1-4', parentCallId: 'role:planner-0-1' }))).toBe('coder-1-4')
	})

	test('falls back to a parentCallId of the form role:<roleId>', () => {
		expect(agentFileRoleIdOf(eventWith({ parentCallId: 'role:coder-1-4' }))).toBe('coder-1-4')
	})

	test('returns null when there is no usable role identity', () => {
		expect(agentFileRoleIdOf(eventWith({ role: 'planner' }))).toBeNull()
		expect(agentFileRoleIdOf(eventWith({ parentCallId: 'tool:abc' }))).toBeNull()
		expect(agentFileRoleIdOf(eventWith({ roleId: 'coder/../../escape' }))).toBeNull()
		expect(agentFileRoleIdOf(eventWith({ parentCallId: 'role:../escape' }))).toBeNull()
		expect(agentFileRoleIdOf(eventWith(null))).toBeNull()
	})
})

describe('isSafeAgentRoleId', () => {
	test('accepts a single safe path segment', () => {
		expect(isSafeAgentRoleId('coder-1-4')).toBe(true)
		expect(isSafeAgentRoleId('role_name.v2')).toBe(true)
	})

	test('rejects empty, traversal, separators, and non-strings', () => {
		expect(isSafeAgentRoleId('')).toBe(false)
		expect(isSafeAgentRoleId('.')).toBe(false)
		expect(isSafeAgentRoleId('..')).toBe(false)
		expect(isSafeAgentRoleId('a/b')).toBe(false)
		expect(isSafeAgentRoleId('a\\b')).toBe(false)
		expect(isSafeAgentRoleId('a b')).toBe(false)
		expect(isSafeAgentRoleId(undefined)).toBe(false)
	})
})

describe('role index projection', () => {
	test('accepts only role_start and role_finished events', () => {
		expect(isRoleIndexEvent(eventWith({ roleId: 'coder-1-4' }))).toBe(false)
		expect(isRoleIndexEvent({ timestamp: 't', type: 'role_start', payload: {} })).toBe(true)
		expect(isRoleIndexEvent({ timestamp: 't', type: 'role_finished', payload: {} })).toBe(true)
		expect(isRoleIndexEvent({ timestamp: 't', type: 'llm_call', payload: {} })).toBe(false)
		expect(isRoleIndexEvent({ timestamp: 't', type: 'tool_call', payload: {} })).toBe(false)
	})
})
