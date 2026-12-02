import { describe, expect, test } from 'bun:test'

import type { RoleDefinition, ToolCall } from '../types.js'
import type { ToolInvocation } from '../invocation.js'
import { createFixtureRunScope, createFixtureToolPlatform } from '../test-fixtures.js'

function viewImageCall(path: string): ToolCall {
	return { id: '1', type: 'function', function: { name: 'view_image', arguments: JSON.stringify({ path }) } }
}

function invocationFor(call: ToolCall): ToolInvocation {
	return { toolCall: call, questionId: call.id, callId: `tool:${call.id}`, parentCallId: 'role:fixture-0-0' }
}

describe('view_image platform wiring', () => {
	test('registers view_image but gates dispatch on supportsImageInput before touching the workspace', async () => {
		const platform = createFixtureToolPlatform({ supportsImageInput: false })
		const role: RoleDefinition = { systemPrompt: '', tools: ['view_image'] }
		const scope = createFixtureRunScope({ manifestNames: new Set(['view_image']) })
		const call = viewImageCall('missing.png')

		const outcome = await platform.dispatch(role, scope, call, invocationFor(call))

		expect(outcome.kind).toBe('result')
		if (outcome.kind !== 'result') return
		expect(outcome.result).toEqual({
			kind: 'unavailable',
			message: expect.stringContaining('ORCHESTRATOR_SUPPORTS_IMAGE_INPUT'),
			details: undefined,
		})
		expect(platform.handlerNames(scope)).toContain('view_image')
	})
})
