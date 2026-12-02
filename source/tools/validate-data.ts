// Data-validity gate for the shipped Guild (guild/), the deployment file (deployment/), the benchmark suite (benchmarks/), and the web client's inlined favicon (source/web/static/): loads every role prompt, tool manifest, and eval file and checks structural and cross-referential consistency, including that the manifest signatures match the handler tables they dispatch to.
// This reads the repo's data files by design, so it lives outside `bun test` (which runs purely in-memory). Run it via `bun run validate-data` after editing the Guild, the deployment, or the suite; it is also the data gate for image builds.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseEvalConfig, type EvalConfig } from '../benchmarks/validation.js'
import { createRunBaseTracker } from '../executor/base-state.js'
import { ERROR_KINDS } from '../executor/errors.js'
import { composeRolePrompt, createGuildLoader, resolveConceptContents, SHARED_CONCEPTS_PREAMBLE, type LoadedGuildFiles } from '../executor/loader.js'
import { LOG_FILE_NAME } from '../executor/persistence.js'
import { createRunParkTracker } from '../executor/park-state.js'
import { createRoleRegistry } from '../executor/role-registry.js'
import { createToolPlatform, type RunToolScope } from '../executor/tools/index.js'
import { createBunSubprocessRunner } from '../executor/bun-subprocess.js'
import type { HumanFacingText, ToolManifest } from '../executor/types.js'
import { isNonEmptyStringArray, validateToolManifest } from '../executor/validation.js'
import { faviconHref } from '../web/static/ts/favicon.js'

const repoRoot = path.resolve(import.meta.dir, '..', '..')
const guildDir = path.join(repoRoot, 'guild')
const deploymentPath = path.join(repoRoot, 'deployment', 'deployment.json')
const manifestDir = path.join(guildDir, 'tools')
const benchmarksDir = path.join(repoRoot, 'benchmarks')
const indexHtmlPath = path.join(repoRoot, 'source', 'web', 'static', 'index.html')

// The gate only compares handler names and never dispatches these handlers, so any positive value validates the wiring; this matches the bundled deployment.
const GATE_MAX_TOOL_OUTPUT_CHARS = 50_000

const FINISH_SUMMARY_CONTRACT = 'When you call `finish`, whoever receives your ResultCard never sees your assistant prose; put what it needs in the ResultCard: `summary` for the answer or report, `artifacts` for produced files.'

const failures: string[] = []

function check(condition: boolean, message: string): void {
	if (!condition) failures.push(message)
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

function checkSameSet(label: string, actual: ReadonlySet<string>, expected: ReadonlySet<string>): void {
	const missing = [...expected].filter((name) => !actual.has(name))
	const extra = [...actual].filter((name) => !expected.has(name))
	check(missing.length === 0 && extra.length === 0, `${label}: missing [${missing.join(', ') || 'none'}], extra [${extra.join(', ') || 'none'}]`)
}

function countOccurrences(text: string, fragment: string): number {
	if (fragment.length === 0) return 0
	return text.split(fragment).length - 1
}

// detailed is required; whimsical and friendly are optional but must be non-empty when present (the shape itself is already enforced by the loader's validation — this guards presence and non-emptiness).
function checkTieredText(label: string, value: HumanFacingText | undefined): void {
	if (value === undefined) {
		failures.push(`${label}: missing`)
		return
	}
	check(isNonEmptyStringArray(value.detailed), `${label}.detailed: expected a non-empty string array`)
	if (value.whimsical !== undefined) check(isNonEmptyStringArray(value.whimsical), `${label}.whimsical: expected a non-empty string array`)
	if (value.friendly !== undefined) check(isNonEmptyStringArray(value.friendly), `${label}.friendly: expected a non-empty string array`)
}

// All three tiers are required, and the whimsical list needs more than one phrase so captions rotate instead of repeating.
function checkRotatingTieredText(label: string, value: HumanFacingText | undefined): void {
	if (value === undefined) {
		failures.push(`${label}: missing`)
		return
	}
	check(isNonEmptyStringArray(value.detailed), `${label}.detailed: expected a non-empty string array`)
	check(isNonEmptyStringArray(value.friendly), `${label}.friendly: expected a non-empty string array`)
	check(isNonEmptyStringArray(value.whimsical) && value.whimsical.length > 1, `${label}.whimsical: expected more than one phrase`)
}

const expectedRoles = [
	'orchestrator', 'planner', 'coder', 'researcher', 'change_summarizer',
	'analyst', 'technical_writer', 'verifier',
	'architecture_lead', 'architecture_reviewer',
	'style_lead', 'style_reviewer', 'style_guide_author',
	'security_lead', 'security_reviewer',
	'acceptance_lead', 'acceptance_reviewer',
	'context_manager', 'recovery', 'loop_detector', 'inquiry_responder',
] as const

const expectedToolNames = new Set([
	'agent', 'continue_agent', 'finish', 'context_info', 'edit_context', 'ask_human',
	'list_directory', 'glob_files', 'read_file', 'read_file_partial', 'view_image', 'search_text', 'write_file', 'read_plan', 'write_plan', 'read_style_guide', 'write_style_guide', 'fetch_url', 'typecheck', 'test',
	'run_shell', 'repo_map', 'web_search',
	'git_status', 'git_log', 'git_diff', 'git_init', 'git_commit', 'git_branch',
	'git_set_base', 'git_changes_since_base', 'git_uncommitted_changes',
	'read_run_log', 'search_run_log',
	'trigger_interrupt', 'list_role_messages', 'read_message_window', 'search_role_blocks', 'recent_role_tool_calls',
])

const nativeToolNames = new Set(['list_directory', 'glob_files', 'read_file', 'read_file_partial', 'view_image', 'search_text', 'write_file', 'read_plan', 'write_plan', 'read_style_guide', 'write_style_guide', 'read_run_log', 'search_run_log', 'fetch_url', 'typecheck', 'test', 'run_shell', 'repo_map', 'web_search', 'git_status', 'git_log', 'git_diff', 'git_init', 'git_commit', 'git_branch', 'git_set_base', 'git_changes_since_base', 'git_uncommitted_changes'])

const builtInToolNames = new Set(['agent', 'continue_agent', 'finish', 'context_info', 'edit_context', 'ask_human', 'trigger_interrupt', 'list_role_messages', 'read_message_window', 'search_role_blocks', 'recent_role_tool_calls'])

interface ExpectedSignature {
	file: string
	required: string[]
	properties: string[]
	// Optional per-property JSON-schema type pins (checked by validateToolManifest) so a property whose type drifts fails the gate, not just one whose name or presence drifts.
	propertyTypes?: Record<string, string>
}

const expectedSignatures: ExpectedSignature[] = [
	{ file: 'list_directory.json', required: [], properties: ['path'] },
	{ file: 'glob_files.json', required: ['pattern'], properties: ['pattern', 'exclude'] },
	{ file: 'read_file.json', required: ['path'], properties: ['path'] },
	{ file: 'read_file_partial.json', required: ['path', 'offset', 'limit'], properties: ['path', 'offset', 'limit'] },
	{ file: 'view_image.json', required: ['path'], properties: ['path'], propertyTypes: { path: 'string' } },
	{ file: 'search_text.json', required: ['pattern'], properties: ['pattern', 'paths', 'include', 'exclude'] },
	{ file: 'write_file.json', required: ['path', 'content'], properties: ['path', 'content'] },
	{ file: 'read_plan.json', required: [], properties: ['runId'] },
	{ file: 'write_plan.json', required: ['content'], properties: ['content'] },
	{ file: 'read_style_guide.json', required: [], properties: ['runId'] },
	{ file: 'write_style_guide.json', required: ['content'], properties: ['content'] },
	{ file: 'read_run_log.json', required: [], properties: ['offset', 'limit'] },
	{ file: 'search_run_log.json', required: ['query'], properties: ['query', 'type', 'limit'] },
	{ file: 'fetch_url.json', required: ['url'], properties: ['url', 'method'] },
	{ file: 'web_search.json', required: ['query'], properties: ['query', 'limit'] },
	{ file: 'repo_map.json', required: [], properties: ['path'] },
	{ file: 'typecheck.json', required: ['commands'], properties: ['commands', 'timeoutSeconds'], propertyTypes: { commands: 'array', timeoutSeconds: 'number' } },
	{ file: 'test.json', required: ['commands'], properties: ['commands', 'timeoutSeconds'], propertyTypes: { commands: 'array', timeoutSeconds: 'number' } },
	{ file: 'run_shell.json', required: ['command'], properties: ['command', 'timeoutSeconds'] },
	{ file: 'git_status.json', required: [], properties: ['timeoutSeconds'], propertyTypes: { timeoutSeconds: 'number' } },
	{ file: 'git_log.json', required: [], properties: ['count', 'timeoutSeconds'], propertyTypes: { count: 'integer', timeoutSeconds: 'number' } },
	{ file: 'git_diff.json', required: [], properties: ['staged', 'paths', 'timeoutSeconds'], propertyTypes: { staged: 'boolean', paths: 'array', timeoutSeconds: 'number' } },
	{ file: 'git_init.json', required: [], properties: ['timeoutSeconds'], propertyTypes: { timeoutSeconds: 'number' } },
	{ file: 'git_commit.json', required: ['message'], properties: ['message', 'timeoutSeconds'], propertyTypes: { message: 'string', timeoutSeconds: 'number' } },
	{ file: 'git_branch.json', required: ['name'], properties: ['name', 'timeoutSeconds'], propertyTypes: { name: 'string', timeoutSeconds: 'number' } },
	{ file: 'git_set_base.json', required: [], properties: ['ref', 'timeoutSeconds'], propertyTypes: { ref: 'string', timeoutSeconds: 'number' } },
	{ file: 'git_changes_since_base.json', required: [], properties: ['paths', 'includeDiff', 'timeoutSeconds'], propertyTypes: { paths: 'array', includeDiff: 'boolean', timeoutSeconds: 'number' } },
	{ file: 'git_uncommitted_changes.json', required: [], properties: ['paths', 'includeDiff', 'timeoutSeconds'], propertyTypes: { paths: 'array', includeDiff: 'boolean', timeoutSeconds: 'number' } },
	{ file: 'trigger_interrupt.json', required: ['targetRole', 'action', 'reason'], properties: ['targetRole', 'action', 'reason'] },
	{ file: 'list_role_messages.json', required: ['targetRole'], properties: ['targetRole'] },
	{ file: 'read_message_window.json', required: ['targetRole', 'index', 'field', 'start', 'end'], properties: ['targetRole', 'index', 'field', 'start', 'end'] },
	{ file: 'search_role_blocks.json', required: ['targetRole', 'pattern'], properties: ['targetRole', 'pattern', 'kind', 'field', 'maxMatches'] },
	{ file: 'recent_role_tool_calls.json', required: ['targetRole'], properties: ['targetRole', 'limit'] },
	{ file: 'agent.json', required: ['role', 'task'], properties: ['role', 'task'] },
	{ file: 'continue_agent.json', required: ['role'], properties: ['role', 'roleId', 'comment'] },
	{ file: 'finish.json', required: ['status', 'summary'], properties: ['status', 'summary', 'artifacts', 'error'] },
	{ file: 'context_info.json', required: [], properties: ['targetRole'] },
	{ file: 'edit_context.json', required: ['operations'], properties: ['operations', 'targetRole'] },
	{ file: 'ask_human.json', required: ['question'], properties: ['question', 'context'] },
]

// The guild's static concepts registry: each name maps to a guild-relative Markdown file whose content the loader appends to the prompts of the roles that declare it (source/executor/loader.ts). Pinning the registry keeps a rename from silently orphaning a role's declaration.
const expectedConcepts: Record<string, string> = {
	style: 'concepts/style.md',
	simplicity: 'concepts/simplicity.md',
	'dependency-injection': 'concepts/dependency-injection.md',
	'module-boundaries': 'concepts/module-boundaries.md',
	'type-safety': 'concepts/type-safety.md',
	'error-handling': 'concepts/error-handling.md',
	'external-data-validation': 'concepts/external-data-validation.md',
	testability: 'concepts/testability.md',
	'verification-and-evidence': 'concepts/verification-and-evidence.md',
	'security-posture': 'concepts/security-posture.md',
	'privacy-posture': 'concepts/privacy-posture.md',
	delegation: 'concepts/delegation.md',
}

// The concept names each role must declare, in order; the raw array is compared, not a set, so a duplicate or reordered entry fails. A role absent here must declare no concepts, so a new declaration is a deliberate, pinned change.
const expectedRoleConcepts: Record<string, string[]> = {
	orchestrator: ['delegation'],
	coder: ['style', 'simplicity', 'dependency-injection', 'module-boundaries', 'type-safety', 'error-handling', 'external-data-validation', 'testability', 'verification-and-evidence', 'security-posture', 'privacy-posture'],
	style_lead: ['style', 'delegation'],
	style_reviewer: ['style'],
	style_guide_author: ['style'],
	change_summarizer: ['style'],
	planner: ['simplicity', 'module-boundaries', 'error-handling', 'external-data-validation', 'testability', 'verification-and-evidence', 'security-posture', 'privacy-posture'],
	architecture_lead: ['simplicity', 'dependency-injection', 'module-boundaries', 'type-safety', 'error-handling', 'external-data-validation', 'testability', 'verification-and-evidence', 'security-posture', 'privacy-posture', 'delegation'],
	architecture_reviewer: ['simplicity', 'dependency-injection', 'module-boundaries', 'type-safety', 'error-handling', 'external-data-validation', 'testability', 'verification-and-evidence', 'security-posture', 'privacy-posture'],
	security_lead: ['external-data-validation', 'security-posture', 'privacy-posture', 'simplicity', 'delegation'],
	security_reviewer: ['external-data-validation', 'security-posture', 'privacy-posture', 'simplicity'],
	acceptance_lead: ['simplicity', 'testability', 'verification-and-evidence', 'delegation'],
	acceptance_reviewer: ['simplicity', 'testability', 'verification-and-evidence'],
	analyst: ['module-boundaries', 'security-posture', 'privacy-posture'],
	technical_writer: ['style', 'verification-and-evidence'],
	verifier: ['verification-and-evidence'],
	recovery: ['delegation'],
}

// Headings each concept file must carry, pinned so gutting a file's content while keeping its name fails the gate the way a dropped file does.
const conceptHeadings: Record<string, string[]> = {
	style: ['## Style standard', '## Formatting', '## Prose and documentation', '## Comments'],
	simplicity: ['## Simplicity'],
	'dependency-injection': ['## Dependency injection'],
	'module-boundaries': ['## Module boundaries'],
	'type-safety': ['## Type safety'],
	'error-handling': ['## Error handling'],
	'external-data-validation': ['## External data validation'],
	testability: ['## Testability'],
	'verification-and-evidence': ['## Verification and evidence'],
	'security-posture': ['## Security posture'],
	'privacy-posture': ['## Privacy posture'],
	delegation: ['## Delegation'],
}

// Distinctive fragments of each concept's body, pinned so gutting a file's content while keeping its headings fails the gate the way a dropped heading does.
const conceptFragments: Record<string, string[]> = {
	style: ['Newlines carry semantic meaning', 'A comment earns its place only', 'Do not add a comment block'],
	simplicity: ['Build the smallest thing that satisfies the task', 'Thoroughness is deeper verification'],
	'dependency-injection': ['Construct dependencies at the edge', 'Dependency injection is about who constructs a dependency'],
	'module-boundaries': ['A module is a unit of information hiding', 'Draw boundaries to maximize auditability', 'An external consumer is evidence the module is real', 'Configuration, including environment-derived values, is data'],
	'type-safety': ['Never use a typecast'],
	'error-handling': ['Fail fast'],
	'external-data-validation': ['Treat every value that crosses a trust boundary', 'Apply this in proportion to exposure'],
	testability: ['Keep decision logic in functions', 'Test the logic that can be wrong'],
	'verification-and-evidence': ['Verification means running the project'],
	'security-posture': ['Minimize dependencies', 'fix every issue reachable across the trust boundary'],
	'privacy-posture': ['Default to local processing', 'delete the collection, logging, storage, or egress'],
	delegation: ['A subagent is a specialist, not a blank assistant'],
}

// The style concept owns these fragments; the composed style prompts must not re-inline them, so any that appears in a composed prompt is a failure.
const removedInlineStyleRules = ['Default to no comments', 'Keep newlines meaningful']

// The shared concepts own these rules; the composed prompts must not re-inline them, so any that appears is a failure. Each fragment is distinctive to the removed inline copy and absent from the concept files themselves, whose own wording necessarily appears in a composed prompt.
const removedInlineConceptRules = [
	'Check inputs before use and fail fast',
	'and an abstraction with a single caller earns its place only when it isolates an external system for testing',
	'keep one clear job per file',
	'no shell, SQL, or path interpolation of input',
	'is the decision logic reachable from the project\'s tests',
	'does each file and symbol have one clear job',
	'weigh a reported pass as a claim, not evidence',
	'outside intended locations',
]

function loadGuildData(): LoadedGuildFiles | null {
	try {
		return createGuildLoader(deploymentPath)(guildDir)
	} catch (error) {
		failures.push(`guild: ${errorMessage(error)}`)
		return null
	}
}

// The top-level concepts registry, each role's declaration, and the composed prompts the loader must produce — each pinned so the load-time wiring cannot rot silently.
function checkConcepts(loaded: LoadedGuildFiles): void {
	const config = loaded.config
	const registry = config.concepts ?? {}
	const registryNames = new Set(Object.keys(registry))
	checkSameSet('guild: concepts registry', registryNames, new Set(Object.keys(expectedConcepts)))
	for (const [name, expectedPath] of Object.entries(expectedConcepts)) {
		const declaredPath = registry[name]
		check(declaredPath === expectedPath, `guild: concept "${name}" must map to "${expectedPath}" (got ${JSON.stringify(declaredPath ?? null)})`)
		if (declaredPath === undefined) continue
		const conceptFilePath = path.join(guildDir, declaredPath)
		if (!fs.existsSync(conceptFilePath)) {
			failures.push(`guild: concept "${name}" file missing: ${declaredPath}`)
			continue
		}
		const content = fs.readFileSync(conceptFilePath, 'utf8')
		check(content.trim().length > 0, `guild: concept "${name}" file ${declaredPath} is empty`)
		for (const heading of conceptHeadings[name] ?? []) {
			check(content.includes(heading), `guild: concept "${name}" file ${declaredPath} lacks the "${heading}" heading`)
		}
		for (const fragment of conceptFragments[name] ?? []) {
			check(content.includes(fragment), `guild: concept "${name}" file ${declaredPath} lacks the expected fragment "${fragment}"`)
		}
	}
	for (const [name, role] of Object.entries(config.roles)) {
		const declared = role.concepts
		const expected = expectedRoleConcepts[name]
		if (expected === undefined) {
			check(declared === undefined, `guild: role "${name}" must not declare concepts (only ${Object.keys(expectedRoleConcepts).join(', ')} do)`)
			continue
		}
		const exact = declared !== undefined && declared.length === expected.length && declared.every((entry, index) => entry === expected[index])
		check(exact, `guild: role "${name}" concepts must be exactly ${JSON.stringify(expected)} in order (got ${JSON.stringify(declared ?? null)})`)
		if (declared === undefined) continue
		for (let index = 0; index < declared.length; index++) {
			const conceptName = declared[index]
			if (conceptName === undefined) continue
			check(registryNames.has(conceptName), `guild: role "${name}" declares unknown concept "${conceptName}"`)
		}
	}
}

// The loader composes each role's prompt from its base prompt, the shared concepts preamble, and its declared concept files, in declaration order; the composed coder prompt is pinned exactly (including the preamble appearing once) so an unexpected separator, extra content, or loader regression fails the gate.
function checkComposedConceptPrompt(loaded: LoadedGuildFiles): void {
	const config = loaded.config
	const coder = config.roles['coder']
	if (coder === undefined) {
		failures.push('guild: missing role "coder"')
		return
	}
	check(coder.systemPrompt === 'prompts/coder.md', 'guild: role "coder" must declare systemPrompt "prompts/coder.md" (the composed-prompt pin reads that file)')
	const coderPromptFilePath = path.join(guildDir, 'prompts', 'coder.md')
	if (!fs.existsSync(coderPromptFilePath)) {
		failures.push('guild: prompts/coder.md missing')
		return
	}
	const baseCoderPrompt = fs.readFileSync(coderPromptFilePath, 'utf8')
	// checkConcepts reports an unresolvable or missing concept file; bail out here so composing does not throw an uncaught ENOENT before the collected failures are printed.
	for (const conceptName of coder.concepts ?? []) {
		const conceptPath = config.concepts?.[conceptName]
		if (conceptPath === undefined || !fs.existsSync(path.join(guildDir, conceptPath))) return
	}
	const conceptContents = resolveConceptContents('coder', coder.concepts ?? [], config.concepts ?? {}, (_conceptName, conceptPath) => fs.readFileSync(path.join(guildDir, conceptPath), 'utf8'))
	const expectedCoderPrompt = composeRolePrompt(baseCoderPrompt, conceptContents)
	check(loaded.prompts['coder'] === expectedCoderPrompt, 'guild: the composed coder prompt is not exactly prompts/coder.md composed with its declared concepts (unexpected separator, extra content, or a loader regression)')
	const preambleCount = (loaded.prompts['coder'] ?? '').split(SHARED_CONCEPTS_PREAMBLE).length - 1
	check(preambleCount === 1, `guild: the composed coder prompt must contain the shared concepts preamble exactly once (found ${preambleCount})`)
	// The converse invariant: a role that declares no concepts keeps its prompt byte-identical, so the loader must not inject the preamble into it.
	for (const [name, role] of Object.entries(config.roles)) {
		if ((role.concepts ?? []).length > 0) continue
		const noConceptPreambleCount = (loaded.prompts[name] ?? '').split(SHARED_CONCEPTS_PREAMBLE).length - 1
		check(noConceptPreambleCount === 0, `guild: role "${name}" declares no concepts, so its composed prompt must not carry the shared concepts preamble (found ${noConceptPreambleCount})`)
	}
	for (const name of ['coder', 'style_lead', 'style_reviewer', 'style_guide_author', 'change_summarizer']) {
		const composedPrompt = loaded.prompts[name] ?? ''
		for (const removedRule of removedInlineStyleRules) {
			check(!composedPrompt.includes(removedRule), `guild: the composed ${name} prompt still duplicates the removed inline style rule "${removedRule}"`)
		}
	}
	for (const [name, composedPrompt] of Object.entries(loaded.prompts)) {
		for (const removedRule of removedInlineConceptRules) {
			check(!composedPrompt.includes(removedRule), `guild: the composed ${name} prompt still duplicates the removed inline concept rule "${removedRule}"`)
		}
	}
}

// The caller only ever receives the finish card, so a role that writes its answer as assistant prose and a placeholder summary delivers nothing; every prompt and the finish manifest must state that the summary and artifacts are the result.
function checkFinishSummaryContract(loaded: LoadedGuildFiles): void {
	for (const [role, prompt] of Object.entries(loaded.prompts)) {
		const occurrenceCount = countOccurrences(prompt, FINISH_SUMMARY_CONTRACT)
		check(occurrenceCount === 1, `guild: role "${role}" prompt must contain the finish-summary contract exactly once (expected 1, found ${occurrenceCount})`)
	}
	const finishTool = loaded.tools['finish']
	check(finishTool !== undefined, 'guild: tool "finish" is missing')
	if (finishTool === undefined) return
	check(finishTool.description.includes('never sees your assistant prose'), 'guild: tool "finish" description must state that the caller never sees the assistant prose')
	const summaryParameter = finishTool.parameters.properties?.['summary']
	const summaryDescription = summaryParameter !== undefined && 'description' in summaryParameter && typeof summaryParameter.description === 'string' ? summaryParameter.description : undefined
	check(summaryDescription !== undefined && summaryDescription.includes('The result the caller receives'), 'guild: tool "finish" summary parameter must describe the result the caller receives')
}

function checkGuild(loaded: LoadedGuildFiles): void {
	const config = loaded.config
	const deployment = loaded.deployment
	check(config.entryRole === 'orchestrator', `guild: entryRole must be "orchestrator" (got "${config.entryRole}")`)
	for (const role of expectedRoles) {
		check(config.roles[role] !== undefined, `guild: missing role "${role}"`)
		const prompt = loaded.prompts[role]
		check(typeof prompt === 'string' && prompt.length > 0, `guild: role "${role}" has an empty or missing system prompt`)
	}

	checkSameSet('guild: declared tool manifests', new Set(Object.keys(loaded.tools)), expectedToolNames)
	check(config.tools.length === expectedToolNames.size, `guild: tools list has ${config.tools.length} entries, expected ${expectedToolNames.size}`)
	for (const [name, role] of Object.entries(config.roles)) {
		for (const toolName of role.tools) {
			check(expectedToolNames.has(toolName), `guild: role "${name}" references undeclared tool "${toolName}"`)
		}
	}

	const orchestrator = config.roles[config.entryRole]
	if (orchestrator === undefined) {
		failures.push('guild: entry role is not declared in roles')
	} else {
		for (const tool of ['agent', 'finish', 'ask_human']) {
			check(orchestrator.tools.includes(tool), `guild: orchestrator must hold "${tool}"`)
		}
	}
	// The entry role's projectDocs name workspace-relative files injected as untrusted project context at run start; the pin keeps the declaring role and the exact paths and order from drifting silently (mirroring the concepts pins). The paths resolve against the run's workspace, not this repository, so their presence is not checked here. The raw array is compared, not a set, so a duplicate or reordered entry fails.
	const projectDocsRoles = new Set(['orchestrator'])
	const expectedProjectDocs = ['AGENTS.md', 'README.md']
	for (const [name, role] of Object.entries(config.roles)) {
		if (projectDocsRoles.has(name)) {
			const declared = role.projectDocs
			const exact = declared !== undefined && declared.length === expectedProjectDocs.length && declared.every((entry, index) => entry === expectedProjectDocs[index])
			check(exact, `guild: role "${name}" projectDocs must be exactly ${JSON.stringify(expectedProjectDocs)} in order (got ${JSON.stringify(declared ?? null)})`)
		} else {
			check(role.projectDocs === undefined, `guild: role "${name}" must not declare projectDocs (only ${[...projectDocsRoles].join(', ')} do)`)
		}
	}
	const orchestratorPrompt = (loaded.prompts['orchestrator'] ?? '').toLowerCase()
	check(orchestratorPrompt.includes('clarifying'), 'guild: orchestrator prompt lacks clarifying-question guidance')
	check(orchestratorPrompt.includes('ask_human'), 'guild: orchestrator prompt does not mention ask_human')

	// These roles scale their behavior to the run's effort tier, so each prompt must name all three tier modes.
	for (const role of ['orchestrator', 'planner', 'coder', 'researcher', 'analyst', 'technical_writer', 'verifier']) {
		const prompt = (loaded.prompts[role] ?? '').toLowerCase()
		for (const tier of ['quick mode', 'standard mode', 'thorough mode']) {
			check(prompt.includes(tier), `guild: role "${role}" prompt lacks the "${tier}" tier`)
		}
	}

	// A lead's prompt sets the effort scene rather than restating the modes, so it must name all three levels.
	for (const role of ['architecture_lead', 'style_lead', 'security_lead', 'acceptance_lead']) {
		const prompt = (loaded.prompts[role] ?? '').toLowerCase()
		for (const level of ['quick:', 'standard:', 'thorough:']) {
			check(prompt.includes(level), `guild: role "${role}" prompt lacks the "${level}" effort level`)
		}
	}

	// A lead's prompt is judge language: it must never reintroduce reviewer severity vocabulary.
	for (const role of ['architecture_lead', 'style_lead', 'security_lead', 'acceptance_lead']) {
		const prompt = (loaded.prompts[role] ?? '').toLowerCase()
		for (const token of ['blocking', 'suggestion', 'severity']) {
			check(!prompt.includes(token), `guild: role "${role}" prompt must not contain "${token}"`)
		}
	}

	// These roles hold the ask posture, so each prompt must defer to the run's human-involvement directive and name all three levels.
	for (const role of ['orchestrator', 'recovery', 'style_guide_author']) {
		const prompt = (loaded.prompts[role] ?? '').toLowerCase()
		check(prompt.includes('human-involvement directive'), `guild: role "${role}" prompt does not defer to the human-involvement directive`)
		for (const level of ['autonomous', 'early-engagement', 'collaborative']) {
			check(prompt.includes(level), `guild: role "${role}" prompt lacks the "${level}" involvement level`)
		}
	}

	const recoveryPrompt = (loaded.prompts['recovery'] ?? '').toLowerCase()
	for (const kind of ERROR_KINDS) {
		check(recoveryPrompt.includes(kind), `guild: recovery prompt does not cover error kind "${kind}"`)
	}

	for (const role of expectedRoles) {
		if (!role.endsWith('_lead')) continue
		const lead = config.roles[role]
		if (lead === undefined) continue
		check(lead.tools.includes('agent'), `guild: lead "${role}" must delegate (agent)`)
		check(lead.tools.includes('finish'), `guild: lead "${role}" must hold "finish"`)
		check(!lead.tools.includes('write_file') && !lead.tools.includes('read_file'), `guild: lead "${role}" must not hold workspace tools`)
	}
	for (const role of expectedRoles) {
		if (!role.endsWith('_reviewer')) continue
		const reviewer = config.roles[role]
		if (reviewer === undefined) continue
		check(!reviewer.tools.includes('agent'), `guild: reviewer "${role}" must not delegate`)
		check(!reviewer.tools.includes('write_file'), `guild: reviewer "${role}" must be read-only`)
		check(reviewer.tools.includes('read_file'), `guild: reviewer "${role}" must hold "read_file"`)
		// The shared reviewer contract: observations, not severity verdicts.
		const prompt = (loaded.prompts[role] ?? '').toLowerCase()
		check(prompt.includes('observation'), `guild: reviewer "${role}" prompt lacks the observation contract`)
		check(!prompt.includes('blocking') && !prompt.includes('suggestion') && !prompt.includes('severity'), `guild: reviewer "${role}" prompt must not carry severity tags`)
	}
	// view_image follows read_file: a role that can read arbitrary workspace files can also view images, and no read-restricted role gains an image-read path.
	for (const [roleName, role] of Object.entries(config.roles)) {
		check(role.tools.includes('view_image') === role.tools.includes('read_file'), `guild: role "${roleName}" must hold "view_image" exactly when it holds "read_file"`)
	}

	const detector = config.roles['loop_detector']
	if (detector === undefined) {
		failures.push('guild: missing role "loop_detector"')
	} else {
		// The handler inspects (read-only), decides (trigger_interrupt), and finishes — it cannot delegate or touch the workspace.
		for (const tool of ['list_role_messages', 'read_message_window', 'search_role_blocks', 'recent_role_tool_calls', 'trigger_interrupt', 'finish']) {
			check(detector.tools.includes(tool), `guild: loop_detector must hold "${tool}"`)
		}
		check(!detector.tools.includes('agent') && !detector.tools.includes('write_file'), 'guild: loop_detector must not delegate or touch the workspace')
	}
	const contextManager = config.roles['context_manager']
	if (contextManager === undefined) {
		failures.push('guild: missing role "context_manager"')
	} else {
		// The compaction handler inspects the suspended target (read-only), prunes it (context tools), and finishes — it cannot delegate or touch the workspace.
		for (const tool of ['context_info', 'edit_context', 'list_role_messages', 'read_message_window', 'search_role_blocks', 'recent_role_tool_calls', 'finish']) {
			check(contextManager.tools.includes(tool), `guild: context_manager must hold "${tool}"`)
		}
		check(!contextManager.tools.includes('agent') && !contextManager.tools.includes('write_file'), 'guild: context_manager must not delegate or touch the workspace')
	}
	const researcher = config.roles['researcher']
	if (researcher === undefined) {
		failures.push('guild: missing role "researcher"')
	} else {
		// The researcher is a read-only leaf: it digests broad exploration into compact briefs and cannot delegate, mutate, or run checkers.
		checkSameSet('guild: researcher tools', new Set(researcher.tools), new Set(['list_directory', 'glob_files', 'read_file', 'read_file_partial', 'view_image', 'search_text', 'repo_map', 'web_search', 'fetch_url', 'finish']))
		const prompt = (loaded.prompts['researcher'] ?? '').toLowerCase()
		check(prompt.includes('brief'), 'guild: researcher prompt lacks the compact-brief contract')
		check(prompt.includes('cite'), 'guild: researcher prompt lacks the cite-your-sources guidance')
	}
	const styleGuideAuthor = config.roles['style_guide_author']
	if (styleGuideAuthor === undefined) {
		failures.push('guild: missing role "style_guide_author"')
	} else {
		// The guide author is a read-only leaf: it inspects the workspace and writes only the run style guide, so it must hold none of the workspace-mutating tools.
		checkSameSet('guild: style_guide_author tools', new Set(styleGuideAuthor.tools), new Set(['list_directory', 'glob_files', 'read_file', 'read_file_partial', 'view_image', 'read_plan', 'read_style_guide', 'search_text', 'repo_map', 'write_style_guide', 'ask_human', 'finish']))
		for (const mutatingTool of ['write_file', 'run_shell', 'typecheck', 'test']) {
			check(!styleGuideAuthor.tools.includes(mutatingTool), `guild: style_guide_author must not hold workspace-mutating tool "${mutatingTool}"`)
		}
	}
	const analyst = config.roles['analyst']
	if (analyst === undefined) {
		failures.push('guild: missing role "analyst"')
	} else {
		// The analyst investigates the workspace read-only, writes its findings, and finishes — it cannot delegate or run checkers.
		checkSameSet('guild: analyst tools', new Set(analyst.tools), new Set(['list_directory', 'glob_files', 'read_file', 'read_file_partial', 'view_image', 'search_text', 'repo_map', 'read_plan', 'write_file', 'finish']))
	}
	const technicalWriter = config.roles['technical_writer']
	if (technicalWriter === undefined) {
		failures.push('guild: missing role "technical_writer"')
	} else {
		// The technical writer drafts deliverables against the run style guide and writes them — it cannot delegate or run checkers.
		checkSameSet('guild: technical_writer tools', new Set(technicalWriter.tools), new Set(['list_directory', 'glob_files', 'read_file', 'read_file_partial', 'view_image', 'search_text', 'repo_map', 'read_plan', 'read_style_guide', 'write_file', 'finish']))
	}
	const verifier = config.roles['verifier']
	if (verifier === undefined) {
		failures.push('guild: missing role "verifier"')
	} else {
		// The verifier is a read-only leaf: it checks deliverables against their evidence and cannot delegate, write, or run checkers.
		checkSameSet('guild: verifier tools', new Set(verifier.tools), new Set(['list_directory', 'glob_files', 'read_file', 'read_file_partial', 'view_image', 'search_text', 'repo_map', 'read_plan', 'web_search', 'fetch_url', 'finish']))
	}
	// The base and change-set tools are split by role — only the orchestrator moves the run's base, the three review roles read the change set since it, and the summarizer reads the uncommitted change set — so a role silently gaining or losing one of them fails the gate.
	const orchestratorRole = config.roles['orchestrator']
	if (orchestratorRole === undefined) {
		failures.push('guild: missing role "orchestrator"')
	} else {
		check(orchestratorRole.tools.includes('git_set_base'), 'guild: orchestrator must hold "git_set_base"')
		check(!orchestratorRole.tools.includes('git_changes_since_base') && !orchestratorRole.tools.includes('git_uncommitted_changes'), 'guild: orchestrator must not hold the read-only change-set tools')
		check(!orchestratorRole.tools.includes('read_file') && !orchestratorRole.tools.includes('view_image'), 'guild: orchestrator must not hold "read_file" or "view_image"')
	}
	for (const role of ['architecture_reviewer', 'style_reviewer', 'security_reviewer']) {
		const reviewer = config.roles[role]
		if (reviewer === undefined) continue
		check(reviewer.tools.includes('git_changes_since_base'), `guild: reviewer "${role}" must hold "git_changes_since_base"`)
	}
	const changeSummarizer = config.roles['change_summarizer']
	if (changeSummarizer === undefined) {
		failures.push('guild: missing role "change_summarizer"')
	} else {
		checkSameSet('guild: change_summarizer tools', new Set(changeSummarizer.tools), new Set(['git_uncommitted_changes', 'read_file', 'read_file_partial', 'view_image', 'search_text', 'repo_map', 'finish']))
		for (const writeTool of ['write_file', 'run_shell', 'typecheck', 'test', 'git_set_base', 'git_commit', 'git_init', 'git_branch']) {
			check(!changeSummarizer.tools.includes(writeTool), `guild: change_summarizer must not hold write-capable tool "${writeTool}"`)
		}
	}
	for (const role of ['acceptance_lead', 'acceptance_reviewer']) {
		const acceptanceRole = config.roles[role]
		if (acceptanceRole === undefined) continue
		for (const tool of ['git_set_base', 'git_changes_since_base', 'git_uncommitted_changes']) {
			check(!acceptanceRole.tools.includes(tool), `guild: acceptance role "${role}" must not hold "${tool}"`)
		}
	}
	// The run-log tools expose every role's full conversations, so they must stay exclusive to the inquiry handler — the one read-only, handler-only role the platform invokes for operator questions.
	for (const [name, role] of Object.entries(config.roles)) {
		for (const runLogTool of ['read_run_log', 'search_run_log']) {
			check(role.tools.includes(runLogTool) === (name === 'inquiry_responder'), `guild: run-log tool "${runLogTool}" must be held only by "inquiry_responder" (found on "${name}")`)
		}
	}
	checkConcepts(loaded)
	checkComposedConceptPrompt(loaded)
	checkFinishSummaryContract(loaded)
	check(deployment.executor.contextHandlerRole === 'context_manager', `deployment: executor.contextHandlerRole must be "context_manager" (got "${deployment.executor.contextHandlerRole ?? 'undefined'}")`)
	const triggers = deployment.executor.interruptTriggers
	if (triggers === undefined) {
		failures.push('deployment: executor.interruptTriggers missing')
	} else {
		check(triggers.handlerRole === 'loop_detector', `deployment: interrupt handler must be "loop_detector" (got "${triggers.handlerRole}")`)
		check(triggers.everyToolCalls > 0, 'deployment: interruptTriggers.everyToolCalls must be positive')
		check(triggers.everyTokens > 0, 'deployment: interruptTriggers.everyTokens must be positive')
	}
	check(deployment.model.apiBase.length > 0, 'deployment: model.apiBase must not be empty')

	check(deployment.executor.maxAgentDepth >= 8, 'deployment: maxAgentDepth must be at least 8 for long-horizon runs')
	check(deployment.executor.defaultToolTimeoutSeconds > 0, 'deployment: defaultToolTimeoutSeconds must be positive')
	check(deployment.executor.maxCompactionAttempts > 0, 'deployment: maxCompactionAttempts must be positive')
	check(deployment.contextPolicy.maxToolOutputChars > 0, 'deployment: contextPolicy.maxToolOutputChars must be positive')

	for (const [name, role] of Object.entries(config.roles)) {
		checkTieredText(`guild: role "${name}" label`, role.label)
		checkTieredText(`guild: role "${name}" description`, role.description)
		checkRotatingTieredText(`guild: role "${name}" workingLabel`, role.workingLabel)
	}
	const workingTemplates = config.visualization?.workingTemplates
	if (workingTemplates === undefined) {
		failures.push('guild: visualization.workingTemplates missing')
	} else {
		checkTieredText('guild: visualization workingTemplates.role', workingTemplates['role'])
		checkTieredText('guild: visualization workingTemplates.tool', workingTemplates['tool'])
	}
	for (const [name, tool] of Object.entries(loaded.tools)) {
		checkTieredText(`guild: tool "${name}" humanLabel`, tool.humanLabel)
		checkTieredText(`guild: tool "${name}" humanDescription`, tool.humanDescription)
		checkRotatingTieredText(`guild: tool "${name}" humanCallLabel`, tool.humanCallLabel)
		checkRotatingTieredText(`guild: tool "${name}" humanWorkingLabel`, tool.humanWorkingLabel)
	}
}

function loadManifest(signature: ExpectedSignature): ToolManifest | null {
	const file = signature.file
	const filePath = path.join(manifestDir, file)
	if (!fs.existsSync(filePath)) {
		failures.push(`guild/tools: missing manifest "${file}"`)
		return null
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
	} catch (error) {
		failures.push(`guild/tools/${file}: unreadable — ${errorMessage(error)}`)
		return null
	}
	try {
		validateToolManifest(parsed, signature.propertyTypes)
	} catch (error) {
		failures.push(`guild/tools/${file}: ${errorMessage(error)}`)
		return null
	}
	return parsed
}

function checkManifests(): void {
	if (!fs.existsSync(manifestDir)) {
		failures.push('guild/tools: directory missing')
		return
	}
	checkSameSet('guild/tools: manifest files', new Set(fs.readdirSync(manifestDir)), new Set(expectedSignatures.map((s) => s.file)))

	const manifests: ToolManifest[] = []
	for (const signature of expectedSignatures) {
		const manifest = loadManifest(signature)
		if (manifest === null) continue
		manifests.push(manifest)
		checkSameSet(`guild/tools/${signature.file}: required parameters`, new Set(manifest.parameters.required ?? []), new Set(signature.required))
		checkSameSet(`guild/tools/${signature.file}: declared properties`, new Set(Object.keys(manifest.parameters.properties ?? {})), new Set(signature.properties))
	}
	const manifestNames = manifests.map((m) => m.name)
	const duplicateNames = manifestNames.filter((name, index) => manifestNames.indexOf(name) !== index)
	check(new Set(manifestNames).size === manifestNames.length, `guild/tools: duplicate manifest names: ${[...new Set(duplicateNames)].join(', ')}`)

	// The platform is the single composer of every tool family, so the gate builds it over fixture bindings it never invokes and compares the public handler-name surface rather than reassembling the families by hand.
	const platform = createToolPlatform({
		workspaceRoot: manifestDir,
		defaultToolTimeoutSeconds: 30,
		runsBaseDir: manifestDir,
		runId: 'run-19700101-000000',
		logPath: path.join(manifestDir, LOG_FILE_NAME),
		maxToolOutputChars: GATE_MAX_TOOL_OUTPUT_CHARS,
		supportsImageInput: false,
	}, {
		subprocessRunner: createBunSubprocessRunner(),
		// The gate compares handler names and never dispatches view_image, so these in-memory leaves only need the right shapes.
		imageStore: {
			put: () => ({ sha256: '0'.repeat(64), mimeType: 'image/png', width: 1, height: 1 }),
			read: () => 'data:image/png;base64,AAAA',
			has: () => true,
			verify: () => undefined,
			validate: () => undefined,
		},
		imageProcessor: {
			runtimeAvailable: () => true,
			processImage: async () => ({ kind: 'unsupported_runtime', message: 'not available in the data gate' }),
		},
	})
	// Shape-only fixture: the handlers are compared by name and never invoked, so the role and scope only have to type-check.
	const fixtureScope: RunToolScope = {
		spawnAgent: async () => ({ kind: 'card', card: { status: 'success', summary: '' } }),
		continueAgent: async () => ({ kind: 'card', card: { status: 'success', summary: '' } }),
		roleState: {
			history: [],
			protectedPrefixLength: 2,
			lastPromptTokens: 0,
			recentCompactionPromptTokens: [],
			recentToolCalls: [],
			toolCallCount: 0,
			generatedTokens: 0,
			contextExceededAttempts: 0,
			loopCheckToolCallWatermark: 0,
			loopCheckTokenWatermark: 0,
		},
		humanBackend: { ask: async () => '' },
		roleRegistry: createRoleRegistry(),
		ownRoleId: 'fixture-0-0',
		appendLog: () => undefined,
		parkTracker: createRunParkTracker(),
		baseTracker: createRunBaseTracker(),
		contextWindow: 1000,
		manifestNames: expectedToolNames,
	}
	const allHandlerNames = new Set(platform.handlerNames(fixtureScope))
	const nativeHandlerNames = new Set([...allHandlerNames].filter((name) => !builtInToolNames.has(name)))
	const builtInHandlerNames = new Set([...allHandlerNames].filter((name) => builtInToolNames.has(name)))
	checkSameSet('native tool handler table', nativeHandlerNames, nativeToolNames)
	checkSameSet('built-in tool handler table', builtInHandlerNames, builtInToolNames)
	for (const manifest of manifests) {
		if (nativeToolNames.has(manifest.name)) check(allHandlerNames.has(manifest.name), `guild/tools: native handler missing for "${manifest.name}"`)
		if (builtInToolNames.has(manifest.name)) check(allHandlerNames.has(manifest.name), `guild/tools: built-in handler missing for "${manifest.name}"`)
	}
}

function checkBenchmarks(): void {
	if (!fs.existsSync(benchmarksDir)) {
		failures.push('benchmarks: directory missing')
		return
	}
	const names = fs.readdirSync(benchmarksDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.sort()
	check(names.length >= 5, `benchmarks: expected at least 5 benchmarks (smoke plus quick-fix), found ${names.length}`)
	check(names.includes('hello_001'), 'benchmarks: missing the hello_001 smoke benchmark')

	const configs = new Map<string, EvalConfig>()
	for (const name of names) {
		const evalPath = path.join(benchmarksDir, name, 'eval.json')
		if (!fs.existsSync(evalPath)) {
			failures.push(`benchmarks/${name}: eval.json missing`)
			continue
		}
		let config: EvalConfig
		try {
			config = parseEvalConfig(JSON.parse(fs.readFileSync(evalPath, 'utf8')))
		} catch (error) {
			failures.push(`benchmarks/${name}/eval.json: ${errorMessage(error)}`)
			continue
		}
		configs.set(name, config)
		check(config.taskType.length > 0, `benchmarks/${name}: taskType is empty`)
		check(config.description.length > 0, `benchmarks/${name}: description is empty`)
		check(config.validation.command.length > 0, `benchmarks/${name}: validation.command is empty`)
		const readmePath = path.join(benchmarksDir, name, 'README.md')
		if (!fs.existsSync(readmePath)) {
			failures.push(`benchmarks/${name}: README.md (the task description) missing`)
			continue
		}
		check(fs.readFileSync(readmePath, 'utf8').trim().length > 0, `benchmarks/${name}: README.md is empty`)
	}

	const medium = names.filter((name) => configs.get(name)?.taskType === 'medium').sort()
	check(medium.length >= 2, `benchmarks: expected at least two medium benchmarks, found ${medium.length}`)
	for (const name of ['add_cli_flag', 'feature_add_endpoint', 'refactor_extract_module']) {
		check(medium.includes(name), `benchmarks: missing medium benchmark "${name}"`)
	}
	const large = names.filter((name) => configs.get(name)?.taskType === 'large').sort()
	check(large.length >= 1, 'benchmarks: expected at least one large benchmark')
	check(large.includes('project_todo_cli'), 'benchmarks: missing large benchmark "project_todo_cli"')
}

// The index.html icon href hand-duplicates faviconHref('complete'), and the two can silently drift; pinning them here keeps the inline default and the module from diverging (the module comment in source/web/static/ts/favicon.ts documents the pairing).
function checkIndexHtmlFavicon(): void {
	if (!fs.existsSync(indexHtmlPath)) {
		failures.push('source/web/static: index.html missing')
		return
	}
	const iconMatch = fs.readFileSync(indexHtmlPath, 'utf8').match(/<link rel="icon" href="([^"]+)"/)
	if (iconMatch === null) {
		failures.push('source/web/static/index.html: <link rel="icon"> not found')
		return
	}
	const iconHref = iconMatch[1]
	if (iconHref === undefined) {
		failures.push('source/web/static/index.html: <link rel="icon"> has no href')
		return
	}
	const expectedHref = faviconHref('complete')
	check(iconHref === expectedHref, `source/web/static/index.html: the <link rel="icon"> href does not match faviconHref('complete') from source/web/static/ts/favicon.ts — regenerate it from ts/favicon.ts`)
}

const loaded = loadGuildData()
if (loaded !== null) checkGuild(loaded)
checkManifests()
checkBenchmarks()
checkIndexHtmlFavicon()

if (failures.length > 0) {
	for (const failure of failures) console.error(`validate-data: FAIL ${failure}`)
	console.error(`validate-data: ${failures.length} failure(s)`)
	process.exitCode = 1
} else {
	console.log(`validate-data: OK (guild: ${expectedRoles.length} roles, ${expectedSignatures.length} tool manifests; deployment: valid; benchmarks: suite valid)`)
}
