import { isErrorKind, ValidationError } from './errors.js'
import { deriveDisposition, dispositionForCategory, isSuspendedStatus } from './suspension.js'
import { isLogLevel } from './log-level.js'
import { isRunIdShape } from './run-id.js'
import type {
	ContextPolicy,
	DeploymentFileConfig,
	EffortLevel,
	ExecutorConfig,
	FailureDisposition,
	GenerationConfig,
	GuildConfig,
	HumanFacingText,
	InterruptTriggersConfig,
	InvolvementLevel,
	LoggingConfig,
	ModelConfig,
	OperationKind,
	OperatorPauseRecord,
	ResultCard,
	RoleDefinition,
	RunMeta,
	SuspensionCategory,
	SuspensionRecord,
	TerminalRunStatus,
	ToolManifest,
	ToolParameter,
	VisualizationConfig,
} from './types.js'
import type { ProjectSettings } from './persistence.js'

// The logging level's guard lives in log-level.ts next to the type and the event filter; re-exported here so validation.ts stays the one import home for the wire guards (isEffortLevel and friends).
export { isLogLevel }

// The shared record guard: a plain object (not null, not an array). Exported so every module validating external input reads one definition rather than re-declaring its own copy.
export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The record guard as a plain narrowing: for readers that treat absence-of-record as a value (undefined) rather than a rejected shape.
export function asRecord(value: unknown): Record<string, unknown> | undefined {
	return isObject(value) ? value : undefined
}

// A parse failure of untrusted JSON is an expected condition callers branch on, so the helper converts JSON.parse's throw into a value instead of letting the exception escape.
export function safeJsonParse(text: string): { ok: true; value: unknown } | { ok: false } {
	try {
		return { ok: true, value: JSON.parse(text) }
	} catch {
		return { ok: false }
	}
}

export function isString(value: unknown): value is string {
	return typeof value === 'string'
}

function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value !== ''
}

function isNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value)
}

export function isNonNegativeNumber(value: unknown): value is number {
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isNonNegativeInteger(value: unknown): value is number {
	return isNonNegativeNumber(value) && Number.isInteger(value)
}

function isBoolean(value: unknown): value is boolean {
	return typeof value === 'boolean'
}

function isOptionalString(value: unknown): boolean {
	return value === undefined || isString(value)
}

function isOptionalNumber(value: unknown): boolean {
	return value === undefined || isNumber(value)
}

function isOptionalBoolean(value: unknown): boolean {
	return value === undefined || isBoolean(value)
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(isString)
}

// The shared shape of projectDocs, a role's concepts, and the HumanFacingText tiers: a non-empty array whose every element is a non-empty string.
export function isNonEmptyStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.length > 0 && value.every(isNonEmptyString)
}

function isOptionalNonEmptyStringArray(value: unknown): boolean {
	return value === undefined || isNonEmptyStringArray(value)
}

function isHumanFacingText(value: unknown): value is HumanFacingText {
	if (!isObject(value)) return false
	if (!isNonEmptyStringArray(value.detailed)) return false
	if (!isOptionalNonEmptyStringArray(value.whimsical)) return false
	if (!isOptionalNonEmptyStringArray(value.friendly)) return false
	return true
}

const resultCardStatuses: readonly ResultCard['status'][] = ['success', 'error', 'needs_clarification']

const runMetaStatuses: readonly RunMeta['status'][] = ['running', 'suspended', 'success', 'error', 'needs_clarification', 'interrupted']

const suspensionCategories: readonly SuspensionCategory[] = ['transient', 'billing', 'auth', 'request_rejected', 'novel', 'unknown']

const failureDispositions: readonly FailureDisposition[] = ['human', 'recoverable', 'novel']

export function isSuspensionCategory(value: unknown): value is SuspensionCategory {
	return typeof value === 'string' && suspensionCategories.some((category) => category === value)
}

export function isFailureDisposition(value: unknown): value is FailureDisposition {
	return typeof value === 'string' && failureDispositions.some((disposition) => disposition === value)
}

function isIsoTimestamp(value: unknown): value is string {
	if (!isString(value)) return false
	if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value)) return false
	return !Number.isNaN(Date.parse(value))
}

export function isOperatorPauseRecord(value: unknown): value is OperatorPauseRecord {
	if (!isObject(value)) return false
	if (!isString(value.message) || value.message === '') return false
	if (!isIsoTimestamp(value.pausedAt)) return false
	return true
}

export function isSuspensionRecord(value: unknown): value is SuspensionRecord {
	if (!isObject(value)) return false
	if (!isSuspensionCategory(value.category)) return false
	if (value.resumePolicy !== 'auto' && value.resumePolicy !== 'operator') return false
	let disposition: FailureDisposition
	if (value.disposition === undefined) {
		disposition = deriveDisposition(value.category, value.resumePolicy)
	} else {
		if (!isFailureDisposition(value.disposition)) return false
		if (value.disposition !== dispositionForCategory(value.category)) return false
		disposition = value.disposition
	}
	// The disposition and the persisted policy are one decision: human records are operator-only, recoverable and novel records are automatic. A legacy transient record with an operator policy is the removed cap's downgrade and reads as human.
	const requiredPolicy = disposition === 'human' ? 'operator' : 'auto'
	if (value.resumePolicy !== requiredPolicy) return false
	if (!isString(value.message) || value.message === '') return false
	if (!isIsoTimestamp(value.suspendedAt)) return false
	if (value.autoResumeAfter !== undefined) {
		if (value.resumePolicy !== 'auto' || !isIsoTimestamp(value.autoResumeAfter)) return false
		if (Date.parse(value.autoResumeAfter) < Date.parse(value.suspendedAt)) return false
	}
	// The deadline belongs to the incident, so a recoverable record may carry one inherited from an earlier novel failure. A novel failure still starts an incident and therefore requires it; a human decision never carries one.
	if (value.escalateAfter !== undefined) {
		if (disposition === 'human' || !isIsoTimestamp(value.escalateAfter)) return false
		if (Date.parse(value.escalateAfter) < Date.parse(value.suspendedAt)) return false
	}
	if (disposition === 'novel' && value.escalateAfter === undefined) return false
	if (value.resumeAttempts !== undefined && !isNonNegativeInteger(value.resumeAttempts)) return false
	return true
}

// A continuation must anchor to a settled prior run: 'running' means the prior run is still in flight (or the service died mid-run without reconciliation), and continuing it would brief the new run from an outcome that does not exist yet.
export const TERMINAL_RUN_STATUSES: readonly TerminalRunStatus[] = ['success', 'error', 'needs_clarification', 'interrupted']

export function isTerminalRunStatus(status: RunMeta['status']): status is TerminalRunStatus {
	return TERMINAL_RUN_STATUSES.some((terminal) => terminal === status)
}

const operationKinds: readonly OperationKind[] = ['call', 'return', 'observe', 'terminate']

function isRecordOfHumanFacingText(value: unknown): value is Record<string, HumanFacingText> {
	if (!isObject(value)) return false
	for (const key of Object.keys(value)) {
		if (!isHumanFacingText(value[key])) return false
	}
	return true
}

// A map of non-empty names to non-empty strings: the guild's concept registry, whose keys are concept names and whose values are guild-relative file paths.
function isRecordOfNonEmptyStrings(value: unknown): value is Record<string, string> {
	if (!isObject(value)) return false
	for (const [key, entry] of Object.entries(value)) {
		if (key === '') return false
		if (typeof entry !== 'string' || entry === '') return false
	}
	return true
}

function isOperationTemplates(value: unknown): value is Record<OperationKind, Record<string, HumanFacingText>> {
	if (!isObject(value)) return false
	for (const kind of operationKinds) {
		const entry = value[kind]
		if (entry === undefined) return false
		if (!isRecordOfHumanFacingText(entry)) return false
	}
	return true
}

function isGenericOperationTemplates(value: unknown): value is Record<OperationKind, HumanFacingText> {
	if (!isObject(value)) return false
	for (const kind of operationKinds) {
		const entry = value[kind]
		if (entry === undefined) return false
		if (!isHumanFacingText(entry)) return false
	}
	return true
}

export function isResultCard(value: unknown): value is ResultCard {
	if (!isObject(value)) return false
	if (!isString(value.status) || !resultCardStatuses.some((s) => s === value.status)) return false
	if (!isString(value.summary)) return false
	if (value.artifacts !== undefined && !isStringArray(value.artifacts)) return false
	// The technical detail on an error card is accepted and preserved (an unknown key would silently drop it from every meta read back).
	if (!isOptionalString(value.detail)) return false
	if (value.error !== undefined) {
		if (!isObject(value.error)) return false
		if (!isErrorKind(value.error.kind)) return false
		if (!isOptionalString(value.error.message)) return false
	}
	return true
}

export function isEffortLevel(value: unknown): value is EffortLevel {
	return value === 'quick' || value === 'standard' || value === 'thorough'
}

export function isInvolvementLevel(value: unknown): value is InvolvementLevel {
	return value === 'autonomous' || value === 'early-engagement' || value === 'collaborative'
}

export function isProjectSettings(value: unknown): value is ProjectSettings {
	if (!isObject(value)) return false
	if (value.effort !== undefined && !isEffortLevel(value.effort)) return false
	if (value.involvement !== undefined && !isInvolvementLevel(value.involvement)) return false
	if (value.logLevel !== undefined && !isLogLevel(value.logLevel)) return false
	return true
}

export function isRunMeta(value: unknown): value is RunMeta {
	if (!isObject(value)) return false
	if (!isString(value.runId)) return false
	if (!isOptionalString(value.guildPath)) return false
	if (!isOptionalString(value.benchmarkPath)) return false
	if (!isString(value.task)) return false
	if (value.effort !== undefined && !isEffortLevel(value.effort)) return false
	if (value.involvement !== undefined && !isInvolvementLevel(value.involvement)) return false
	if (value.logLevel !== undefined && !isLogLevel(value.logLevel)) return false
	if (value.continuesFrom !== undefined && !isRunIdShape(value.continuesFrom)) return false
	if (!isString(value.status) || !runMetaStatuses.some((s) => s === value.status)) return false
	if (!isString(value.startTime)) return false
	if (!isOptionalString(value.endTime)) return false
	if (value.result !== undefined && !isResultCard(value.result)) return false
	if (value.error !== undefined) {
		if (!isObject(value.error)) return false
		if (!isErrorKind(value.error.kind)) return false
		if (!isString(value.error.message)) return false
	}
	if (isSuspendedStatus(value.status)) {
		const hasSuspension = value.suspension !== undefined
		const hasPause = value.pause !== undefined
		if (hasSuspension === hasPause) return false
		if (hasSuspension && !isSuspensionRecord(value.suspension)) return false
		if (hasPause && !isOperatorPauseRecord(value.pause)) return false
		if (value.endTime !== undefined || value.result !== undefined || value.error !== undefined) return false
	} else if (value.suspension !== undefined || value.pause !== undefined) {
		return false
	}
	return true
}

function ensure(guard: (value: unknown) => boolean, value: unknown, path: string, message: string): void {
	if (!guard(value)) throw new ValidationError(path, message)
}

function rejectUnknownKeys(value: Record<string, unknown>, allowedKeys: readonly string[], path: string): void {
	for (const key of Object.keys(value)) {
		if (allowedKeys.includes(key)) continue
		const keyPath = path === '' ? key : `${path}.${key}`
		throw new ValidationError(keyPath, `unknown key "${key}" (expected one of: ${allowedKeys.join(', ')})`)
	}
}

const generationKeys: readonly string[] = ['temperature', 'maxTokens']

function validateGenerationConfig(value: unknown, path: string): asserts value is GenerationConfig {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	rejectUnknownKeys(value, generationKeys, path)
	ensure(isOptionalNumber, value.temperature, `${path}.temperature`, 'expected a number or undefined')
	ensure(isOptionalNumber, value.maxTokens, `${path}.maxTokens`, 'expected a number or undefined')
}

const modelKeys: readonly string[] = ['name', 'apiBase', 'contextWindow', 'supportsImageInput', 'generation']

function validateModelConfig(value: unknown, path: string): asserts value is ModelConfig {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	// A deployment file carrying a credential is misplaced configuration: fail with the env-var pointer instead of silently ignoring the key (the deployment file is strict, so a near-miss like this must not pass as an unknown key with a generic message).
	if ('apiKey' in value) throw new ValidationError(`${path}.apiKey`, 'model credentials are runtime configuration: set the ORCHESTRATOR_API_KEY environment variable instead of writing them into the deployment file')
	rejectUnknownKeys(value, modelKeys, path)
	if (value.name !== undefined && (typeof value.name !== 'string' || value.name === '')) throw new ValidationError(`${path}.name`, 'expected a non-empty string')
	ensure(isString, value.apiBase, `${path}.apiBase`, 'expected a string')
	if (value.contextWindow !== undefined && (!isNumber(value.contextWindow) || value.contextWindow <= 0)) throw new ValidationError(`${path}.contextWindow`, 'expected a positive number')
	ensure(isOptionalBoolean, value.supportsImageInput, `${path}.supportsImageInput`, 'expected a boolean or undefined')
	validateGenerationConfig(value.generation, `${path}.generation`)
}

const interruptTriggersKeys: readonly string[] = ['handlerRole', 'everyToolCalls', 'everyTokens', 'planOwnerRole']

function validateInterruptTriggersConfig(value: unknown, path: string): asserts value is InterruptTriggersConfig {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	rejectUnknownKeys(value, interruptTriggersKeys, path)
	if (typeof value.handlerRole !== 'string' || value.handlerRole === '') throw new ValidationError(`${path}.handlerRole`, 'expected a non-empty string')
	if (!isNumber(value.everyToolCalls) || value.everyToolCalls <= 0) throw new ValidationError(`${path}.everyToolCalls`, 'expected a positive number')
	if (!isNumber(value.everyTokens) || value.everyTokens <= 0) throw new ValidationError(`${path}.everyTokens`, 'expected a positive number')
	if (value.planOwnerRole !== undefined && (typeof value.planOwnerRole !== 'string' || value.planOwnerRole === '')) {
		throw new ValidationError(`${path}.planOwnerRole`, 'expected a non-empty string or undefined')
	}
}

const executorKeys: readonly string[] = ['maxAgentDepth', 'defaultToolTimeoutSeconds', 'maxCompactionAttempts', 'contextPressureThreshold', 'contextHandlerRole', 'inquiryHandlerRole', 'defaultInvolvement', 'interruptTriggers']

function validateExecutorConfig(value: unknown, path: string): asserts value is ExecutorConfig {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	rejectUnknownKeys(value, executorKeys, path)
	ensure(isNumber, value.maxAgentDepth, `${path}.maxAgentDepth`, 'expected a number')
	ensure(isNumber, value.defaultToolTimeoutSeconds, `${path}.defaultToolTimeoutSeconds`, 'expected a number')
	ensure(isNumber, value.maxCompactionAttempts, `${path}.maxCompactionAttempts`, 'expected a number')
	if (value.contextPressureThreshold !== undefined && (!isNumber(value.contextPressureThreshold) || value.contextPressureThreshold <= 0 || value.contextPressureThreshold >= 1)) {
		throw new ValidationError(`${path}.contextPressureThreshold`, 'expected a number in (0, 1)')
	}
	if (value.contextHandlerRole !== undefined && (typeof value.contextHandlerRole !== 'string' || value.contextHandlerRole === '')) {
		throw new ValidationError(`${path}.contextHandlerRole`, 'expected a non-empty string or undefined')
	}
	if (value.inquiryHandlerRole !== undefined && (typeof value.inquiryHandlerRole !== 'string' || value.inquiryHandlerRole === '')) {
		throw new ValidationError(`${path}.inquiryHandlerRole`, 'expected a non-empty string or undefined')
	}
	if (value.defaultInvolvement !== undefined && !isInvolvementLevel(value.defaultInvolvement)) {
		throw new ValidationError(`${path}.defaultInvolvement`, 'expected "autonomous", "early-engagement", or "collaborative" or undefined')
	}
	if (value.interruptTriggers !== undefined) validateInterruptTriggersConfig(value.interruptTriggers, `${path}.interruptTriggers`)
}

const contextPolicyKeys: readonly string[] = ['maxToolOutputChars']

function validateContextPolicy(value: unknown, path: string): asserts value is ContextPolicy {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	rejectUnknownKeys(value, contextPolicyKeys, path)
	ensure(isNumber, value.maxToolOutputChars, `${path}.maxToolOutputChars`, 'expected a number')
}

const loggingKeys: readonly string[] = ['level']

function validateLoggingConfig(value: unknown, path: string): asserts value is LoggingConfig {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	rejectUnknownKeys(value, loggingKeys, path)
	if (value.level !== undefined && !isLogLevel(value.level)) throw new ValidationError(`${path}.level`, 'expected "full" or "standard"')
}

const roleKeys: readonly string[] = ['systemPrompt', 'tools', 'label', 'description', 'workingLabel', 'concepts', 'projectDocs']

function validateRoleDefinition(value: unknown, path: string): asserts value is RoleDefinition {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	rejectUnknownKeys(value, roleKeys, path)
	ensure(isString, value.systemPrompt, `${path}.systemPrompt`, 'expected a string')
	if (!isOptionalNonEmptyStringArray(value.concepts)) {
		throw new ValidationError(`${path}.concepts`, 'expected a non-empty array of non-empty strings or undefined')
	}
	if (!isOptionalNonEmptyStringArray(value.projectDocs)) {
		throw new ValidationError(`${path}.projectDocs`, 'expected a non-empty array of non-empty strings or undefined')
	}
	ensure(isStringArray, value.tools, `${path}.tools`, 'expected an array of strings')
	if (value.label !== undefined && !isHumanFacingText(value.label)) {
		throw new ValidationError(`${path}.label`, 'expected an object with detailed (a non-empty string array), optional whimsical and friendly (non-empty string arrays)')
	}
	if (value.description !== undefined && !isHumanFacingText(value.description)) {
		throw new ValidationError(`${path}.description`, 'expected an object with detailed (a non-empty string array), optional whimsical and friendly (non-empty string arrays)')
	}
	if (value.workingLabel !== undefined && !isHumanFacingText(value.workingLabel)) {
		throw new ValidationError(`${path}.workingLabel`, 'expected an object with detailed (a non-empty string array), optional whimsical and friendly (non-empty string arrays)')
	}
}

// Keys that belong in the deployment file; their presence in a guild file means a stale or hand-merged file, so the validator names the right home instead of silently ignoring the sections.
const guildDeploymentKeys: readonly string[] = ['schemaVersion', 'model', 'executor', 'contextPolicy']

// The guild file's own top-level keys: the deployment keys above are caught first with a pointer to deployment.json, so this allowlist rejects only stray or misspelled keys.
const guildKeys: readonly string[] = ['entryRole', 'roles', 'tools', 'concepts', 'visualization']

export function validateGuildConfig(value: unknown): asserts value is GuildConfig {
	if (!isObject(value)) throw new ValidationError('', 'expected an object')
	for (const key of guildDeploymentKeys) {
		if (key in value) throw new ValidationError(key, `"${key}" is deployment configuration: move it to deployment.json (the guild file describes only orchestrator behavior)`)
	}
	rejectUnknownKeys(value, guildKeys, '')
	ensure(isString, value.entryRole, 'entryRole', 'expected a string')
	if (!isObject(value.roles)) throw new ValidationError('roles', 'expected an object')
	const declaredConceptRegistry = value.concepts
	if (declaredConceptRegistry !== undefined && !isRecordOfNonEmptyStrings(declaredConceptRegistry)) {
		throw new ValidationError('concepts', 'expected an object mapping concept names to non-empty guild-relative file paths')
	}
	const conceptRegistry = new Set(declaredConceptRegistry === undefined ? [] : Object.keys(declaredConceptRegistry))
	for (const [name, role] of Object.entries(value.roles)) {
		validateRoleDefinition(role, `roles.${name}`)
		const declaredConcepts = role.concepts
		if (declaredConcepts === undefined) continue
		for (let index = 0; index < declaredConcepts.length; index++) {
			const conceptName = declaredConcepts[index]
			if (conceptName === undefined) continue
			if (!conceptRegistry.has(conceptName)) {
				throw new ValidationError(`roles.${name}.concepts[${index}]`, `references unknown concept "${conceptName}" (not declared in guild.json "concepts")`)
			}
		}
	}
	ensure(isStringArray, value.tools, 'tools', 'expected an array of strings')
	if (value.visualization !== undefined) validateVisualizationConfig(value.visualization, 'visualization')
	if (value.visualization?.roleOrder !== undefined) {
		const roleNames = new Set(Object.keys(value.roles))
		for (let index = 0; index < value.visualization.roleOrder.length; index++) {
			const name = value.visualization.roleOrder[index]
			if (name === undefined) continue
			if (!roleNames.has(name)) {
				throw new ValidationError(`visualization.roleOrder[${index}]`, `references unknown role "${name}" (not declared in guild.json "roles")`)
			}
		}
	}
}

const deploymentKeys: readonly string[] = ['model', 'executor', 'contextPolicy', 'logging']

export function validateDeploymentFileConfig(value: unknown): asserts value is DeploymentFileConfig {
	if (!isObject(value)) throw new ValidationError('', 'expected an object')
	rejectUnknownKeys(value, deploymentKeys, '')
	validateModelConfig(value.model, 'model')
	validateExecutorConfig(value.executor, 'executor')
	validateContextPolicy(value.contextPolicy, 'contextPolicy')
	if (value.logging !== undefined) validateLoggingConfig(value.logging, 'logging')
}

// Cross-checks the deployment's role references against the guild's declared roles (the two files are validated independently, so this is the one place the pair is consistent). Runs on the file-shaped deployment — at load time in the loader and again after the env merge; only the executor section is read. Each failure names the deployment path of the offending reference.
export function validateDeploymentRoleReferences(deployment: DeploymentFileConfig, roleNames: ReadonlySet<string>): void {
	const executor = deployment.executor
	if (executor.contextHandlerRole !== undefined && !roleNames.has(executor.contextHandlerRole)) {
		throw new ValidationError('executor.contextHandlerRole', `references unknown role "${executor.contextHandlerRole}" (not declared in guild.json "roles")`)
	}
	if (executor.inquiryHandlerRole !== undefined && !roleNames.has(executor.inquiryHandlerRole)) {
		throw new ValidationError('executor.inquiryHandlerRole', `references unknown role "${executor.inquiryHandlerRole}" (not declared in guild.json "roles")`)
	}
	const triggers = executor.interruptTriggers
	if (triggers === undefined) return
	if (!roleNames.has(triggers.handlerRole)) {
		throw new ValidationError('executor.interruptTriggers.handlerRole', `references unknown role "${triggers.handlerRole}" (not declared in guild.json "roles")`)
	}
	if (triggers.planOwnerRole !== undefined && !roleNames.has(triggers.planOwnerRole)) {
		throw new ValidationError('executor.interruptTriggers.planOwnerRole', `references unknown role "${triggers.planOwnerRole}" (not declared in guild.json "roles")`)
	}
}

function validateVisualizationConfig(value: unknown, path: string): asserts value is VisualizationConfig {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	if (!isRecordOfHumanFacingText(value.pseudoRoleLabels)) {
		throw new ValidationError(`${path}.pseudoRoleLabels`, 'expected an object of HumanFacingText entries')
	}
	if (!isOperationTemplates(value.operationTemplates)) {
		throw new ValidationError(`${path}.operationTemplates`, 'expected an object keyed by call/return/observe/terminate, each a record of HumanFacingText entries')
	}
	if (!isGenericOperationTemplates(value.genericOperationTemplates)) {
		throw new ValidationError(`${path}.genericOperationTemplates`, 'expected an object keyed by call/return/observe/terminate, each a HumanFacingText entry')
	}
	if (value.workingTemplates !== undefined && !isRecordOfHumanFacingText(value.workingTemplates)) {
		throw new ValidationError(`${path}.workingTemplates`, 'expected an object of HumanFacingText entries keyed by participant kind')
	}
	if (value.roleOrder !== undefined) {
		if (!Array.isArray(value.roleOrder) || !value.roleOrder.every(isNonEmptyString)) {
			throw new ValidationError(`${path}.roleOrder`, 'expected an array of non-empty role names')
		}
		const seenNames = new Set<string>()
		for (let index = 0; index < value.roleOrder.length; index++) {
			const name = value.roleOrder[index]
			if (name === undefined) continue
			if (seenNames.has(name)) throw new ValidationError(`${path}.roleOrder[${index}]`, `duplicate role name "${name}"`)
			seenNames.add(name)
		}
	}
}

function validateToolParameter(value: unknown, path: string): asserts value is ToolParameter {
	if (!isObject(value)) throw new ValidationError(path, 'expected an object')
	ensure(isString, value.type, `${path}.type`, 'expected a string')
	if (value.required !== undefined) ensure(isStringArray, value.required, `${path}.required`, 'expected an array of strings or undefined')
	if (value.properties !== undefined) {
		if (!isObject(value.properties)) throw new ValidationError(`${path}.properties`, 'expected an object')
		for (const [key, prop] of Object.entries(value.properties)) {
			validateToolParameter(prop, `${path}.properties.${key}`)
		}
	}
	ensure(isOptionalBoolean, value.additionalProperties, `${path}.additionalProperties`, 'expected a boolean or undefined')
}

// expectedPropertyTypes pins declared properties to their JSON-schema type name (e.g. `{ commands: 'array' }`); a property that is missing or whose `type` drifted from the expectation is a stale or hand-mangled manifest. Callers without a pin (the loader) omit it.
export function validateToolManifest(value: unknown, expectedPropertyTypes?: Readonly<Record<string, string>>): asserts value is ToolManifest {
	if (!isObject(value)) throw new ValidationError('', 'expected an object')
	ensure(isString, value.name, 'name', 'expected a string')
	ensure(isString, value.description, 'description', 'expected a string')
	validateToolParameter(value.parameters, 'parameters')
	if (value.parameters.type !== 'object') throw new ValidationError('parameters.type', 'expected "object"')
	for (const [propertyName, expectedType] of Object.entries(expectedPropertyTypes ?? {})) {
		const property = value.parameters.properties?.[propertyName]
		if (property === undefined) throw new ValidationError(`parameters.properties.${propertyName}`, `missing, expected type "${expectedType}"`)
		if (property.type !== expectedType) throw new ValidationError(`parameters.properties.${propertyName}.type`, `expected "${expectedType}"`)
	}
	if (value.humanLabel !== undefined && !isHumanFacingText(value.humanLabel)) {
		throw new ValidationError('humanLabel', 'expected an object with detailed (a non-empty string array), optional whimsical and friendly (non-empty string arrays)')
	}
	if (value.humanDescription !== undefined && !isHumanFacingText(value.humanDescription)) {
		throw new ValidationError('humanDescription', 'expected an object with detailed (a non-empty string array), optional whimsical and friendly (non-empty string arrays)')
	}
	if (value.humanCallLabel !== undefined && !isHumanFacingText(value.humanCallLabel)) {
		throw new ValidationError('humanCallLabel', 'expected an object with detailed (a non-empty string array), optional whimsical and friendly (non-empty string arrays)')
	}
	if (value.humanWorkingLabel !== undefined && !isHumanFacingText(value.humanWorkingLabel)) {
		throw new ValidationError('humanWorkingLabel', 'expected an object with detailed (a non-empty string array), optional whimsical and friendly (non-empty string arrays)')
	}
}

// Handler roles are interlude observers, not workers: a provider suspension replays the interlude from its pre-interlude checkpoint, so any tool that mutates the workspace, repository metadata, durable run bookkeeping, or spawns arbitrary (possibly writing) roles could apply its effect twice. Conversation, plan, and interrupt tools remain allowed. git_set_base is included because it mutates durable run bookkeeping even though it does not touch the working tree.
const HANDLER_FORBIDDEN_TOOL_NAMES: ReadonlySet<string> = new Set([
	'write_file',
	'run_shell',
	'typecheck',
	'test',
	'git_init',
	'git_commit',
	'git_branch',
	'git_set_base',
	'agent',
	'continue_agent',
])
export function validateHandlerRolesAreReadOnly(roles: GuildConfig['roles'], executor: ExecutorConfig): void {
	const checks: Array<{ path: string; roleName: string | undefined }> = [
		{ path: 'executor.contextHandlerRole', roleName: executor.contextHandlerRole },
		{ path: 'executor.inquiryHandlerRole', roleName: executor.inquiryHandlerRole },
		{ path: 'executor.interruptTriggers.handlerRole', roleName: executor.interruptTriggers?.handlerRole },
	]
	for (const check of checks) {
		if (check.roleName === undefined) continue
		const role = roles[check.roleName]
		if (role === undefined) continue
		for (const toolName of role.tools) {
			if (!HANDLER_FORBIDDEN_TOOL_NAMES.has(toolName)) continue
			throw new ValidationError(check.path, `handler role "${check.roleName}" must not hold handler-forbidden tool "${toolName}"`)
		}
	}
}
