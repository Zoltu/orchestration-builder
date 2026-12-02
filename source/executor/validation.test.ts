import { describe, expect, test } from 'bun:test'

import { ValidationError } from './errors.js'
import {
	isEffortLevel,
	isInvolvementLevel,
	isProjectSettings,
	isResultCard,
	isRunMeta,
	isSuspensionRecord,
	isTerminalRunStatus,
	validateDeploymentFileConfig,
	validateDeploymentRoleReferences,
	validateHandlerRolesAreReadOnly,
	validateGuildConfig,
	validateToolManifest,
} from './validation.ts'
import type { DeploymentFileConfig } from './types.js'

const validGuild = {
	entryRole: 'orchestrator',
	roles: { orchestrator: { systemPrompt: 'p', tools: ['finish'] } },
	tools: ['t.json'],
}

const validToolManifest = {
	name: 'finish',
	description: 'finish a role',
	parameters: { type: 'object', properties: {} },
}

const validResultCard = { status: 'success' as const, summary: 'done' }

const validDeployment: DeploymentFileConfig = {
	model: { name: 'm', apiBase: 'http://x', contextWindow: 1, generation: {} },
	executor: {
		maxAgentDepth: 1,
		defaultToolTimeoutSeconds: 1,
		maxCompactionAttempts: 1,
	},
	contextPolicy: { maxToolOutputChars: 1 },
}

describe('boolean guards', () => {
	test('isResultCard accepts a valid ResultCard', () => {
		expect(isResultCard(validResultCard)).toBe(true)
	})
	test('isResultCard rejects an invalid status', () => {
		expect(isResultCard({ status: 'ok', summary: 'x' })).toBe(false)
	})
	test('isResultCard accepts every declared error kind, including context_handoff', () => {
		expect(isResultCard({ status: 'error', summary: 'x', error: { kind: 'context_handoff' } })).toBe(true)
		expect(isResultCard({ status: 'error', summary: 'x', error: { kind: 'not_a_kind' } })).toBe(false)
	})
	test('isResultCard accepts and would preserve an optional string detail', () => {
		expect(isResultCard({ status: 'error', summary: 'x', error: { kind: 'llm_unavailable', message: 'HTTP 402' }, detail: '{"error":"Insufficient credit"}' })).toBe(true)
		expect(isResultCard({ status: 'error', summary: 'x', detail: 42 })).toBe(false)
	})
	test('isRunMeta accepts a minimal valid RunMeta', () => {
		expect(isRunMeta({
			runId: 'r',
			guildPath: 'g',
			benchmarkPath: 'b',
			task: 't',
			status: 'running',
			startTime: 'now',
		})).toBe(true)
		// An interrupted meta composed from lost run data omits the absent optional fields rather than pinning empty-string sentinels.
		expect(isRunMeta({
			runId: 'r',
			task: 't',
			status: 'interrupted',
			startTime: 'now',
			endTime: 'later',
			error: { kind: 'interrupted', message: 'lost' },
		})).toBe(true)
	})
	test('isRunMeta accepts a suspended meta only with a valid suspension record', () => {
		const suspension = { category: 'billing' as const, resumePolicy: 'operator' as const, message: 'Top up.', suspendedAt: '2026-01-01T00:00:00.000Z' }
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension })).toBe(true)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now' })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension, endTime: 'later' })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'running', startTime: 'now', suspension })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension: { ...suspension, resumePolicy: 'auto' } })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension: { ...suspension, category: 'transient', resumeAttempts: 6 } })).toBe(true)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension: { ...suspension, resumeAttempts: 2 } })).toBe(true)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension: { ...suspension, resumeAttempts: -1 } })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension: { ...suspension, autoResumeAfter: '2026-01-01T00:00:05.000Z' } })).toBe(false)
	})

	test('isSuspensionRecord accepts legacy records and validates the new disposition fields', () => {
		const legacy = { category: 'transient' as const, resumePolicy: 'auto' as const, message: 'Retry later.', suspendedAt: '2026-01-01T00:00:00.000Z' }
		expect(isSuspensionRecord(legacy)).toBe(true)
		expect(isSuspensionRecord({ ...legacy, disposition: 'recoverable', resumeAttempts: 100 })).toBe(true)
		expect(isSuspensionRecord({ ...legacy, disposition: 'human' })).toBe(false)
		expect(isSuspensionRecord({ ...legacy, disposition: 'unexpected' })).toBe(false)
		expect(isSuspensionRecord({ ...legacy, disposition: 'recoverable', escalateAfter: '2026-01-01T00:15:00.000Z' })).toBe(true)
		expect(isSuspensionRecord({ ...legacy, disposition: 'recoverable', escalateAfter: '2025-12-31T23:59:59.000Z' })).toBe(false)
		// A legacy record downgraded by the removed attempt cap kept its operator policy; it must remain human.
		const legacyCapped = { ...legacy, resumePolicy: 'operator' as const, resumeAttempts: 6 }
		expect(isSuspensionRecord(legacyCapped)).toBe(true)

		// A present disposition must match its category mapping and its policy.
		expect(isSuspensionRecord({ ...legacy, disposition: 'human', resumePolicy: 'operator' })).toBe(false)
		expect(isSuspensionRecord({ ...legacy, disposition: 'recoverable', resumePolicy: 'operator' })).toBe(false)
		const human = { category: 'billing' as const, disposition: 'human' as const, resumePolicy: 'operator' as const, message: 'Top up.', suspendedAt: '2026-01-01T00:00:00.000Z' }
		expect(isSuspensionRecord(human)).toBe(true)
		expect(isSuspensionRecord({ ...human, resumePolicy: 'auto' })).toBe(false)
		expect(isSuspensionRecord({ ...human, disposition: 'recoverable' })).toBe(false)
		expect(isSuspensionRecord({ ...human, escalateAfter: '2026-01-01T00:15:00.000Z' })).toBe(false)

		const novel = {
			category: 'novel' as const,
			disposition: 'novel' as const,
			resumePolicy: 'auto' as const,
			message: 'Unexpected.',
			suspendedAt: '2026-01-01T00:00:00.000Z',
			escalateAfter: '2026-01-01T00:15:00.000Z',
			autoResumeAfter: '2026-01-01T00:00:05.000Z',
		}
		expect(isSuspensionRecord(novel)).toBe(true)
		expect(isSuspensionRecord({ ...novel, escalateAfter: undefined })).toBe(false)
		expect(isSuspensionRecord({ ...novel, escalateAfter: '2025-12-31T23:59:59.000Z' })).toBe(false)
		expect(isSuspensionRecord({ ...novel, escalateAfter: 'not-a-time' })).toBe(false)
		expect(isSuspensionRecord({ ...novel, resumePolicy: 'operator' })).toBe(false)
		expect(isSuspensionRecord({ ...novel, disposition: 'recoverable' })).toBe(false)
	})
	test('isRunMeta accepts exactly one pause cause on a suspended meta and none otherwise', () => {
		const suspension = { category: 'billing' as const, resumePolicy: 'operator' as const, message: 'Top up.', suspendedAt: '2026-01-01T00:00:00.000Z' }
		const pause = { message: 'The operator paused this run.', pausedAt: '2026-01-01T00:00:00.000Z' }
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', pause })).toBe(true)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', suspension, pause })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', pause: { ...pause, message: '' } })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'suspended', startTime: 'now', pause: { ...pause, pausedAt: 'not-a-date' } })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'running', startTime: 'now', pause })).toBe(false)
		expect(isRunMeta({ runId: 'r', task: 't', status: 'success', startTime: 'now', endTime: 'later', pause })).toBe(false)
	})

	test('isRunMeta accepts an optional effort and rejects an invalid one', () => {
		const base = {
			runId: 'r',
			guildPath: 'g',
			benchmarkPath: 'b',
			task: 't',
			status: 'running' as const,
			startTime: 'now',
		}
		expect(isRunMeta({ ...base, effort: 'thorough' })).toBe(true)
		expect(isRunMeta({ ...base, effort: 3 })).toBe(false)
		expect(isRunMeta({ ...base, effort: 'copious' })).toBe(false)
	})
	test('isRunMeta accepts an optional involvement and rejects an invalid one', () => {
		const base = {
			runId: 'r',
			guildPath: 'g',
			benchmarkPath: 'b',
			task: 't',
			status: 'running' as const,
			startTime: 'now',
		}
		expect(isRunMeta({ ...base, involvement: 'autonomous' })).toBe(true)
		expect(isRunMeta({ ...base, involvement: 'early-engagement' })).toBe(true)
		expect(isRunMeta({ ...base, involvement: 'collaborative' })).toBe(true)
		expect(isRunMeta({ ...base, involvement: 3 })).toBe(false)
		expect(isRunMeta({ ...base, involvement: 'hands-off' })).toBe(false)
	})
	test('isRunMeta accepts an optional logLevel and rejects an invalid one', () => {
		const base = {
			runId: 'r',
			guildPath: 'g',
			benchmarkPath: 'b',
			task: 't',
			status: 'running' as const,
			startTime: 'now',
		}
		expect(isRunMeta(base)).toBe(true)
		expect(isRunMeta({ ...base, logLevel: 'standard' })).toBe(true)
		expect(isRunMeta({ ...base, logLevel: 'full' })).toBe(true)
		expect(isRunMeta({ ...base, logLevel: 'copious' })).toBe(false)
		expect(isRunMeta({ ...base, logLevel: 3 })).toBe(false)
	})
	test('isRunMeta accepts a run-id-shaped continuesFrom and rejects a malformed one', () => {
		const base = {
			runId: 'r',
			guildPath: 'g',
			benchmarkPath: 'b',
			task: 't',
			status: 'running' as const,
			startTime: 'now',
		}
		expect(isRunMeta({ ...base, continuesFrom: 'run-20260101-000000' })).toBe(true)
		expect(isRunMeta({ ...base, continuesFrom: 'not-a-run-id' })).toBe(false)
		expect(isRunMeta({ ...base, continuesFrom: 7 })).toBe(false)
	})
	test('isEffortLevel accepts the three tier strings and rejects everything else', () => {
		expect(isEffortLevel('quick')).toBe(true)
		expect(isEffortLevel('standard')).toBe(true)
		expect(isEffortLevel('thorough')).toBe(true)
		expect(isEffortLevel('Quick')).toBe(false)
		expect(isEffortLevel('')).toBe(false)
		expect(isEffortLevel(3)).toBe(false)
		expect(isEffortLevel(0)).toBe(false)
		expect(isEffortLevel(null)).toBe(false)
		expect(isEffortLevel(undefined)).toBe(false)
	})
	test('isInvolvementLevel accepts the three level strings and rejects everything else', () => {
		expect(isInvolvementLevel('autonomous')).toBe(true)
		expect(isInvolvementLevel('early-engagement')).toBe(true)
		expect(isInvolvementLevel('collaborative')).toBe(true)
		expect(isInvolvementLevel('Autonomous')).toBe(false)
		expect(isInvolvementLevel('early_engagement')).toBe(false)
		expect(isInvolvementLevel('')).toBe(false)
		expect(isInvolvementLevel(3)).toBe(false)
		expect(isInvolvementLevel(null)).toBe(false)
		expect(isInvolvementLevel(undefined)).toBe(false)
	})
	test('isTerminalRunStatus accepts every settled status and rejects running', () => {
		expect(isTerminalRunStatus('success')).toBe(true)
		expect(isTerminalRunStatus('error')).toBe(true)
		expect(isTerminalRunStatus('needs_clarification')).toBe(true)
		expect(isTerminalRunStatus('interrupted')).toBe(true)
		expect(isTerminalRunStatus('running')).toBe(false)
	})
	test('isProjectSettings accepts empty, valid effort, and rejects invalid effort', () => {
		expect(isProjectSettings({})).toBe(true)
		expect(isProjectSettings({ effort: 'quick' })).toBe(true)
		expect(isProjectSettings({ effort: 'copious' })).toBe(false)
		expect(isProjectSettings({ effort: 3 })).toBe(false)
		expect(isProjectSettings('not an object')).toBe(false)
		expect(isProjectSettings(null)).toBe(false)
	})
	test('isProjectSettings accepts a valid logLevel and rejects an invalid one', () => {
		expect(isProjectSettings({ logLevel: 'standard' })).toBe(true)
		expect(isProjectSettings({ effort: 'quick', logLevel: 'full' })).toBe(true)
		expect(isProjectSettings({ logLevel: 'copious' })).toBe(false)
		expect(isProjectSettings({ logLevel: 1 })).toBe(false)
	})
	test('isProjectSettings accepts a valid involvement and rejects an invalid one', () => {
		expect(isProjectSettings({ involvement: 'collaborative' })).toBe(true)
		expect(isProjectSettings({ effort: 'quick', involvement: 'autonomous', logLevel: 'full' })).toBe(true)
		expect(isProjectSettings({ involvement: 'hands-off' })).toBe(false)
		expect(isProjectSettings({ involvement: 3 })).toBe(false)
	})
})

describe('validateGuildConfig throws ValidationError with a path-based message', () => {
	test('validateGuildConfig passes on a valid GuildConfig', () => {
		expect(() => validateGuildConfig(validGuild)).not.toThrow()
	})
	test('validateGuildConfig throws with entryRole path', () => {
		const bad = { ...validGuild, entryRole: 42 }
		try {
			validateGuildConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.message).toMatch(/entryRole/)
				expect(e.path).toBe('entryRole')
			}
		}
	})
	test('validateGuildConfig throws with roles path', () => {
		const bad = { ...validGuild, roles: 'no' }
		expect(() => validateGuildConfig(bad)).toThrow(/roles/)
	})
	test('validateGuildConfig throws with nested roles path', () => {
		const bad = { ...validGuild, roles: { orchestrator: { systemPrompt: 42, tools: ['finish'] } } }
		try {
			validateGuildConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.message).toMatch(/roles\.orchestrator\.systemPrompt/)
			}
		}
	})
	test.each(['schemaVersion', 'model', 'executor', 'contextPolicy'])('validateGuildConfig rejects the deployment-shaped key %s with a pointer to deployment.json', (key) => {
		const bad: Record<string, unknown> = { ...validGuild, [key]: {} }
		try {
			validateGuildConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe(key)
				expect(e.message).toMatch(/deployment\.json/)
			}
		}
		expect(() => validateGuildConfig(bad)).toThrow(ValidationError)
	})
	test('rejects includeReasoning as an unknown key inside a role definition', () => {
		const bad = { ...validGuild, roles: { orchestrator: { systemPrompt: 'p', tools: ['finish'], includeReasoning: true } } }
		expect(() => validateGuildConfig(bad)).toThrow(/roles\.orchestrator\.includeReasoning.*unknown key "includeReasoning"/)
	})
	test('rejects an unknown top-level guild key with the key path', () => {
		const bad = { ...validGuild, rolez: {} }
		expect(() => validateGuildConfig(bad)).toThrow(ValidationError)
		expect(() => validateGuildConfig(bad)).toThrow(/rolez: unknown key "rolez"/)
	})
	test('validateToolManifest throws on non-string name', () => {
		expect(() => validateToolManifest({ ...validToolManifest, name: 123 })).toThrow(/name/)
	})
	test('validateToolManifest throws when parameters type is not object', () => {
		expect(() => validateToolManifest({ ...validToolManifest, parameters: { type: 'array' } })).toThrow(/parameters\.type/)
	})
	test('validateToolManifest rejects a property whose declared type drifts from the expected type', () => {
		const drifted = { ...validToolManifest, parameters: { type: 'object', required: ['commands'], properties: { commands: { type: 'string' } } } }
		expect(() => validateToolManifest(drifted, { commands: 'array' })).toThrow(/parameters\.properties\.commands\.type/)
		const pinned = { ...validToolManifest, parameters: { type: 'object', required: ['commands'], properties: { commands: { type: 'array' } } } }
		expect(() => validateToolManifest(pinned, { commands: 'array' })).not.toThrow()
	})
})

describe('validateGuildConfig concepts', () => {
	const role = { systemPrompt: 'p', tools: ['finish'] }
	function guild(roleDefinition: unknown, concepts?: unknown): unknown {
		return concepts === undefined
			? { ...validGuild, roles: { coder: roleDefinition } }
			: { ...validGuild, roles: { coder: roleDefinition }, concepts }
	}
	test('a valid role with concepts passes', () => {
		expect(() => validateGuildConfig(guild({ ...role, concepts: ['style'] }, { style: 'concepts/style.md' }))).not.toThrow()
	})
	test('a role without concepts passes', () => {
		expect(() => validateGuildConfig(guild(role))).not.toThrow()
	})
	test('a non-array concepts is rejected with the role path', () => {
		expect(() => validateGuildConfig(guild({ ...role, concepts: 42 }))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild({ ...role, concepts: 42 }))).toThrow(/roles\.coder\.concepts/)
	})
	test('an empty concepts array is rejected with the role path', () => {
		expect(() => validateGuildConfig(guild({ ...role, concepts: [] }))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild({ ...role, concepts: [] }))).toThrow(/roles\.coder\.concepts/)
	})
	test('a non-string concept element is rejected with the role path', () => {
		expect(() => validateGuildConfig(guild({ ...role, concepts: [42] }))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild({ ...role, concepts: [42] }))).toThrow(/roles\.coder\.concepts/)
	})
	test('an empty-string concept element is rejected with the role path', () => {
		expect(() => validateGuildConfig(guild({ ...role, concepts: [''] }, { style: 'concepts/style.md' }))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild({ ...role, concepts: [''] }, { style: 'concepts/style.md' }))).toThrow(/roles\.coder\.concepts/)
	})
	test('an empty-string projectDocs element is rejected with the role path', () => {
		expect(() => validateGuildConfig(guild({ ...role, projectDocs: [''] }))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild({ ...role, projectDocs: [''] }))).toThrow(/roles\.coder\.projectDocs/)
	})
	test('a role referencing an unknown concept is rejected with the role path', () => {
		expect(() => validateGuildConfig(guild({ ...role, concepts: ['ghost'] }, { style: 'concepts/style.md' }))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild({ ...role, concepts: ['ghost'] }, { style: 'concepts/style.md' }))).toThrow(/roles\.coder\.concepts\[0\].*ghost/)
	})
	test('a role referencing a concept with no registry at all is rejected', () => {
		expect(() => validateGuildConfig(guild({ ...role, concepts: ['style'] }))).toThrow(/roles\.coder\.concepts\[0\].*style/)
	})
	test('a valid top-level concepts map passes', () => {
		expect(() => validateGuildConfig(guild(role, { style: 'concepts/style.md', conventions: 'concepts/conventions.md' }))).not.toThrow()
	})
	test('a non-object concepts is rejected at the concepts path', () => {
		expect(() => validateGuildConfig(guild(role, 42))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild(role, 42))).toThrow(/concepts/)
	})
	test('a concepts map with a non-string value is rejected', () => {
		expect(() => validateGuildConfig(guild(role, { style: 42 }))).toThrow(/concepts/)
	})
	test('a concepts map with an empty value is rejected', () => {
		expect(() => validateGuildConfig(guild(role, { style: '' }))).toThrow(/concepts/)
	})
	test('a concepts map with an empty key is rejected', () => {
		expect(() => validateGuildConfig(guild(role, { '': 'concepts/style.md' }))).toThrow(/concepts/)
	})
})

describe('validateGuildConfig roleOrder', () => {
	// A minimal valid visualization section so the roleOrder shape and cross-check are exercised without a full seed guild.
	const validVisualization = {
		pseudoRoleLabels: {},
		operationTemplates: { call: {}, return: {}, observe: {}, terminate: {} },
		genericOperationTemplates: {
			call: { detailed: ['call'] },
			return: { detailed: ['return'] },
			observe: { detailed: ['observe'] },
			terminate: { detailed: ['terminate'] },
		},
	}
	const baseRoles = {
		orchestrator: { systemPrompt: 'p', tools: ['finish'] },
		coder: { systemPrompt: 'p', tools: ['finish'] },
	}
	function guild(roleOrder: unknown): unknown {
		return { ...validGuild, roles: baseRoles, visualization: { ...validVisualization, roleOrder } }
	}
	test('a roleOrder naming declared roles passes', () => {
		expect(() => validateGuildConfig(guild(['orchestrator', 'coder']))).not.toThrow()
	})
	test('an absent roleOrder passes', () => {
		expect(() => validateGuildConfig({ ...validGuild, roles: baseRoles, visualization: validVisualization })).not.toThrow()
	})
	test('an empty roleOrder passes', () => {
		expect(() => validateGuildConfig(guild([]))).not.toThrow()
	})
	test('a non-array roleOrder is rejected with the roleOrder path', () => {
		expect(() => validateGuildConfig(guild('orchestrator'))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild('orchestrator'))).toThrow(/visualization\.roleOrder/)
	})
	test('a non-string roleOrder element is rejected', () => {
		expect(() => validateGuildConfig(guild(['orchestrator', 42]))).toThrow(/visualization\.roleOrder/)
	})
	test('an empty-string roleOrder element is rejected', () => {
		expect(() => validateGuildConfig(guild(['orchestrator', '']))).toThrow(/visualization\.roleOrder/)
	})
	test('a duplicate roleOrder name is rejected with the element path', () => {
		expect(() => validateGuildConfig(guild(['coder', 'coder']))).toThrow(/visualization\.roleOrder\[1\].*duplicate/)
	})
	test('a roleOrder naming an undeclared role is rejected with the element path', () => {
		expect(() => validateGuildConfig(guild(['orchestrator', 'ghost']))).toThrow(ValidationError)
		expect(() => validateGuildConfig(guild(['orchestrator', 'ghost']))).toThrow(/visualization\.roleOrder\[1\].*ghost/)
	})
})

describe('validateDeploymentFileConfig throws ValidationError with a path-based message', () => {
	test('passes on a valid DeploymentFileConfig', () => {
		expect(() => validateDeploymentFileConfig(validDeployment)).not.toThrow()
	})
	test('tolerates every optional field', () => {
		const full: unknown = {
			model: { name: 'm', apiBase: 'http://x', contextWindow: 1, generation: { temperature: 0.2, maxTokens: 512 } },
			executor: {
				maxAgentDepth: 1,
				defaultToolTimeoutSeconds: 1,
				maxCompactionAttempts: 1,
				contextPressureThreshold: 0.8,
				contextHandlerRole: 'context_manager',
				inquiryHandlerRole: 'inquiry_responder',
				defaultInvolvement: 'collaborative',
				interruptTriggers: { handlerRole: 'loop_detector', everyToolCalls: 12, everyTokens: 30000, planOwnerRole: 'planner' },
			},
			contextPolicy: { maxToolOutputChars: 1 },
		}
		expect(() => validateDeploymentFileConfig(full)).not.toThrow()
	})
	test('accepts a model without name and contextWindow (the fields the model API can also report)', () => {
		const incomplete: unknown = { ...validDeployment, model: { apiBase: 'http://x', generation: {} } }
		expect(() => validateDeploymentFileConfig(incomplete)).not.toThrow()
	})
	test('accepts an optional boolean model.supportsImageInput and rejects other values', () => {
		for (const value of [true, false]) {
			const withCapability = { ...validDeployment, model: { ...validDeployment.model, supportsImageInput: value } }
			expect(() => validateDeploymentFileConfig(withCapability)).not.toThrow()
		}
		const bad = { ...validDeployment, model: { ...validDeployment.model, supportsImageInput: 'yes' } }
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/model\.supportsImageInput/)
	})
	test('rejects a present-but-empty model.name and non-positive model.contextWindow', () => {
		const emptyName = { ...validDeployment, model: { ...validDeployment.model, name: '' } }
		expect(() => validateDeploymentFileConfig(emptyName)).toThrow(/model\.name/)
		for (const window of [0, -1]) {
			const nonPositive = { ...validDeployment, model: { ...validDeployment.model, contextWindow: window } }
			expect(() => validateDeploymentFileConfig(nonPositive)).toThrow(/model\.contextWindow/)
		}
	})
	test('rejects a non-object', () => {
		expect(() => validateDeploymentFileConfig('nope')).toThrow(ValidationError)
		expect(() => validateDeploymentFileConfig(null)).toThrow(ValidationError)
		expect(() => validateDeploymentFileConfig([])).toThrow(ValidationError)
	})
	test.each(['model', 'executor', 'contextPolicy'])('rejects a missing or malformed %s', (section) => {
		const bad: Record<string, unknown> = { ...validDeployment }
		bad[section] = 42
		expect(() => validateDeploymentFileConfig(bad)).toThrow(new RegExp(`${section}`))
	})
	test.each([
		['name', 42],
		['apiBase', 42],
		['contextWindow', 'big'],
		['generation', 42],
	])('rejects a malformed model.%s', (field, value) => {
		const bad = { ...validDeployment, model: { ...validDeployment.model, [field]: value } }
		expect(() => validateDeploymentFileConfig(bad)).toThrow(new RegExp(`model\\.${field}`))
	})
	test('rejects reasoningField as an unknown key inside model', () => {
		const bad = { ...validDeployment, model: { ...validDeployment.model, reasoningField: 'reasoning' } }
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/model\.reasoningField.*unknown key "reasoningField"/)
	})
	test.each([
		['maxAgentDepth', 'deep'],
		['defaultToolTimeoutSeconds', 'long'],
		['maxCompactionAttempts', 'many'],
	])('rejects a malformed executor.%s', (field, value) => {
		const bad = { ...validDeployment, executor: { ...validDeployment.executor, [field]: value } }
		expect(() => validateDeploymentFileConfig(bad)).toThrow(new RegExp(`executor\\.${field}`))
	})
	test('rejects a malformed generation.temperature and maxTokens', () => {
		const hot = { ...validDeployment, model: { ...validDeployment.model, generation: { temperature: 'hot' } } }
		expect(() => validateDeploymentFileConfig(hot)).toThrow(/model\.generation\.temperature/)
		const big = { ...validDeployment, model: { ...validDeployment.model, generation: { maxTokens: 'big' } } }
		expect(() => validateDeploymentFileConfig(big)).toThrow(/model\.generation\.maxTokens/)
	})
	test('rejects an unknown key inside model.generation (near-miss maxtokens)', () => {
		const bad = { ...validDeployment, model: { ...validDeployment.model, generation: { maxtokens: 512 } } }
		try {
			validateDeploymentFileConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('model.generation.maxtokens')
			}
		}
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/model\.generation\.maxtokens.*unknown key "maxtokens"/)
	})
	test('rejects a contextPressureThreshold outside (0, 1)', () => {
		const withThreshold = (contextPressureThreshold: unknown) => ({
			...validDeployment,
			executor: { ...validDeployment.executor, contextPressureThreshold },
		})
		expect(() => validateDeploymentFileConfig(withThreshold(0.8))).not.toThrow()
		expect(() => validateDeploymentFileConfig(withThreshold(0.01))).not.toThrow()
		expect(() => validateDeploymentFileConfig(withThreshold(0))).toThrow(/executor\.contextPressureThreshold/)
		expect(() => validateDeploymentFileConfig(withThreshold(1))).toThrow(/executor\.contextPressureThreshold/)
		expect(() => validateDeploymentFileConfig(withThreshold(1.5))).toThrow(/executor\.contextPressureThreshold/)
		expect(() => validateDeploymentFileConfig(withThreshold('high'))).toThrow(/executor\.contextPressureThreshold/)
	})
	test('accepts a contextHandlerRole string and rejects empty or non-string values', () => {
		const withHandler = (contextHandlerRole: unknown) => ({
			...validDeployment,
			executor: { ...validDeployment.executor, contextHandlerRole },
		})
		expect(() => validateDeploymentFileConfig(withHandler('context_manager'))).not.toThrow()
		expect(() => validateDeploymentFileConfig(withHandler(''))).toThrow(/executor\.contextHandlerRole/)
		expect(() => validateDeploymentFileConfig(withHandler(42))).toThrow(/executor\.contextHandlerRole/)
	})
	test('accepts an inquiryHandlerRole string and rejects empty or non-string values', () => {
		const withHandler = (inquiryHandlerRole: unknown) => ({
			...validDeployment,
			executor: { ...validDeployment.executor, inquiryHandlerRole },
		})
		expect(() => validateDeploymentFileConfig(withHandler('inquirer'))).not.toThrow()
		expect(() => validateDeploymentFileConfig(withHandler(''))).toThrow(/executor\.inquiryHandlerRole/)
		expect(() => validateDeploymentFileConfig(withHandler(42))).toThrow(/executor\.inquiryHandlerRole/)
	})
	test('accepts a valid defaultInvolvement and rejects an invalid one', () => {
		const withInvolvement = (defaultInvolvement: unknown) => ({
			...validDeployment,
			executor: { ...validDeployment.executor, defaultInvolvement },
		})
		expect(() => validateDeploymentFileConfig(withInvolvement('autonomous'))).not.toThrow()
		expect(() => validateDeploymentFileConfig(withInvolvement('early-engagement'))).not.toThrow()
		expect(() => validateDeploymentFileConfig(withInvolvement('collaborative'))).not.toThrow()
		expect(() => validateDeploymentFileConfig(withInvolvement('hands-off'))).toThrow(/executor\.defaultInvolvement/)
		expect(() => validateDeploymentFileConfig(withInvolvement(42))).toThrow(/executor\.defaultInvolvement/)
	})
	test('rejects unknown top-level keys', () => {
		const bad = { ...validDeployment, budgest: {} }
		try {
			validateDeploymentFileConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('budgest')
			}
		}
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/unknown key "budgest"/)
	})
	test('rejects unknown keys inside model', () => {
		const bad = { ...validDeployment, model: { ...validDeployment.model, contextwindow: 1 } }
		try {
			validateDeploymentFileConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('model.contextwindow')
			}
		}
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/unknown key "contextwindow"/)
	})
	test('rejects unknown keys inside executor', () => {
		const bad = { ...validDeployment, executor: { ...validDeployment.executor, maxAgentDepht: 8 } }
		try {
			validateDeploymentFileConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('executor.maxAgentDepht')
			}
		}
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/unknown key "maxAgentDepht"/)
	})
	test('rejects unknown keys inside contextPolicy', () => {
		const bad = { ...validDeployment, contextPolicy: { maxToolOutputChars: 1, maxOutpuChars: 1 } }
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/contextPolicy\.maxOutpuChars.*unknown key "maxOutpuChars"/)
	})
	test('accepts an optional logging section with a valid level', () => {
		expect(() => validateDeploymentFileConfig({ ...validDeployment, logging: {} })).not.toThrow()
		expect(() => validateDeploymentFileConfig({ ...validDeployment, logging: { level: 'full' } })).not.toThrow()
		expect(() => validateDeploymentFileConfig({ ...validDeployment, logging: { level: 'standard' } })).not.toThrow()
	})
	test('rejects a malformed logging.level', () => {
		const bad = { ...validDeployment, logging: { level: 'quiet' } }
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/logging\.level/)
		const numeric = { ...validDeployment, logging: { level: 3 } }
		expect(() => validateDeploymentFileConfig(numeric)).toThrow(/logging\.level/)
	})
	test('rejects unknown keys inside logging (near-miss levels)', () => {
		const bad = { ...validDeployment, logging: { levels: 'full' } }
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/logging\.levels.*unknown key "levels"/)
	})
	test('rejects unknown keys inside executor.interruptTriggers (near-miss planOwnerRol)', () => {
		const bad = {
			...validDeployment,
			executor: {
				...validDeployment.executor,
				interruptTriggers: { handlerRole: 'loop_detector', everyToolCalls: 12, everyTokens: 30000, planOwnerRol: 'planner' },
			},
		}
		try {
			validateDeploymentFileConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('executor.interruptTriggers.planOwnerRol')
			}
		}
		expect(() => validateDeploymentFileConfig(bad)).toThrow(/executor\.interruptTriggers\.planOwnerRol.*unknown key "planOwnerRol"/)
	})
	test('rejects model.apiKey with a pointer to the ORCHESTRATOR_API_KEY environment variable', () => {
		const bad = { ...validDeployment, model: { ...validDeployment.model, apiKey: 'secret' } }
		try {
			validateDeploymentFileConfig(bad)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('model.apiKey')
				expect(e.message).toMatch(/ORCHESTRATOR_API_KEY/)
			}
		}
		expect(() => validateDeploymentFileConfig(bad)).toThrow(ValidationError)
	})
})

describe('validateDeploymentRoleReferences', () => {
	const roleNames = new Set(['orchestrator', 'context_manager', 'inquiry_responder', 'loop_detector', 'planner'])
	const validDeploymentFor: (executor: Partial<DeploymentFileConfig['executor']>) => DeploymentFileConfig = (executor) => ({
		...validDeployment,
		executor: { ...validDeployment.executor, ...executor },
	})

	test('accepts unset handler roles and interrupt triggers', () => {
		expect(() => validateDeploymentRoleReferences(validDeployment, roleNames)).not.toThrow()
	})
	test('accepts handler roles and interrupt triggers that exist in the guild', () => {
		const deployment = validDeploymentFor({
			contextHandlerRole: 'context_manager',
			inquiryHandlerRole: 'inquiry_responder',
			interruptTriggers: { handlerRole: 'loop_detector', everyToolCalls: 12, everyTokens: 30000, planOwnerRole: 'planner' },
		})
		expect(() => validateDeploymentRoleReferences(deployment, roleNames)).not.toThrow()
	})
	test('rejects an unknown executor.contextHandlerRole with the precise path', () => {
		const deployment = validDeploymentFor({ contextHandlerRole: 'compactor' })
		try {
			validateDeploymentRoleReferences(deployment, roleNames)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('executor.contextHandlerRole')
				expect(e.message).toContain('compactor')
			}
		}
		expect(() => validateDeploymentRoleReferences(deployment, roleNames)).toThrow(ValidationError)
	})
	test('rejects an unknown executor.inquiryHandlerRole with the precise path', () => {
		const deployment = validDeploymentFor({ inquiryHandlerRole: 'responder' })
		try {
			validateDeploymentRoleReferences(deployment, roleNames)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('executor.inquiryHandlerRole')
				expect(e.message).toContain('responder')
			}
		}
		expect(() => validateDeploymentRoleReferences(deployment, roleNames)).toThrow(ValidationError)
	})
	test('rejects an unknown interruptTriggers.handlerRole with the precise path', () => {
		const deployment = validDeploymentFor({ interruptTriggers: { handlerRole: 'watchdog', everyToolCalls: 1, everyTokens: 1 } })
		try {
			validateDeploymentRoleReferences(deployment, roleNames)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('executor.interruptTriggers.handlerRole')
				expect(e.message).toContain('watchdog')
			}
		}
		expect(() => validateDeploymentRoleReferences(deployment, roleNames)).toThrow(ValidationError)
	})
	test('rejects an unknown interruptTriggers.planOwnerRole with the precise path', () => {
		const deployment = validDeploymentFor({ interruptTriggers: { handlerRole: 'loop_detector', everyToolCalls: 1, everyTokens: 1, planOwnerRole: 'owner' } })
		try {
			validateDeploymentRoleReferences(deployment, roleNames)
		} catch (e) {
			if (e instanceof ValidationError) {
				expect(e.path).toBe('executor.interruptTriggers.planOwnerRole')
				expect(e.message).toContain('owner')
			}
		}
		expect(() => validateDeploymentRoleReferences(deployment, roleNames)).toThrow(ValidationError)
	})
	test('accepts interrupt triggers without a planOwnerRole', () => {
		const deployment = validDeploymentFor({ interruptTriggers: { handlerRole: 'loop_detector', everyToolCalls: 1, everyTokens: 1 } })
		expect(() => validateDeploymentRoleReferences(deployment, roleNames)).not.toThrow()
	})
})

describe('handler role read-only validation', () => {
	const validTools = ['read_file', 'context_info', 'edit_context', 'write_plan', 'trigger_interrupt', 'finish']
	const roles = {
		clean: { systemPrompt: 'c', tools: validTools },
	}
	const executor = (handlerRole: string) => ({
		maxAgentDepth: 8,
		defaultToolTimeoutSeconds: 30,
		maxCompactionAttempts: 5,
		contextHandlerRole: handlerRole,
		inquiryHandlerRole: 'clean',
		interruptTriggers: { handlerRole: 'clean', everyToolCalls: 10, everyTokens: 100 },
	})

	test('accepts a handler role holding only conversation, plan, and interrupt tools', () => {
		expect(() => validateHandlerRolesAreReadOnly(roles, executor('clean'))).not.toThrow()
	})

	test('rejects direct workspace writers and checker tools', () => {
		for (const tool of ['write_file', 'run_shell', 'typecheck', 'test']) {
			const withTool = { ...roles, bad: { systemPrompt: 'b', tools: [tool] } }
			expect(() => validateHandlerRolesAreReadOnly(withTool, executor('bad'))).toThrow('must not hold handler-forbidden tool')
		}
	})

	test('rejects every git-mutating tool, including git_set_base', () => {
		for (const tool of ['git_init', 'git_commit', 'git_branch', 'git_set_base']) {
			const withTool = { ...roles, bad: { systemPrompt: 'b', tools: [tool] } }
			expect(() => validateHandlerRolesAreReadOnly(withTool, executor('bad'))).toThrow('must not hold handler-forbidden tool')
		}
	})

	test('rejects delegation tools that could spawn a writer', () => {
		for (const tool of ['agent', 'continue_agent']) {
			const withTool = { ...roles, bad: { systemPrompt: 'b', tools: [tool] } }
			expect(() => validateHandlerRolesAreReadOnly(withTool, executor('bad'))).toThrow('must not hold handler-forbidden tool')
		}
	})

	test('applies the same check to the inquiry and interrupt handler roles', () => {
		const withTool = { ...roles, bad: { systemPrompt: 'b', tools: ['agent'] } }
		expect(() => validateHandlerRolesAreReadOnly(withTool, { ...executor('clean'), inquiryHandlerRole: 'bad' })).toThrow('must not hold handler-forbidden tool')
		expect(() => validateHandlerRolesAreReadOnly(withTool, { ...executor('clean'), interruptTriggers: { handlerRole: 'bad', everyToolCalls: 10, everyTokens: 100 } })).toThrow('must not hold handler-forbidden tool')
	})
})
