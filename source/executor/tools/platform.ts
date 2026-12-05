import { suspendsChild } from '../suspending-tools.js'
import type { RunToolScope, ToolPlatform } from '../tool-platform-port.js'
import type { LogEvent, RoleDefinition, ToolCall, ToolExecutionOutcome, ToolResult } from '../types.js'
import type { ToolInvocation } from '../invocation.js'
import { createRunLogStore } from '../../run-log/store/index.js'
import { createBuiltInToolHandlers, OBSERVATION_TOOL_NAMES } from './builtin-tools.js'
import { createNativeToolHandlers } from './native-tools.js'
import { createPlanToolHandlers } from './plan.js'
import { createRunLogToolHandlers } from './run-log.js'
import { createStyleGuideToolHandlers } from './style-guide.js'
import { createToolDispatch, dispatchToolCall, validateToolCall, type AnyToolHandler } from './tool-dispatch.js'
import type { Fetcher } from './fetch-url.js'
import type { SubprocessRunner } from '../subprocess.js'
import type { ImageProcessor } from '../images/image-processor.js'
import type { ImageStore } from '../images/image-store.js'

export interface ToolPlatformConfig {
	workspaceRoot: string
	defaultToolTimeoutSeconds: number
	runsBaseDir: string
	runId: string
	logPath: string
	// Must match the engine's maxToolOutputChars so a write accepted within the delivery budget reads back whole.
	maxToolOutputChars: number
	// Gates only view_image's runtime result; the tool stays registered so the Guild surface is static.
	supportsImageInput: boolean
	kagiApiKey?: string
}

export interface ToolPlatformDependencies {
	subprocessRunner: SubprocessRunner
	imageStore: ImageStore
	imageProcessor: ImageProcessor
	fetcher?: Fetcher
}

export function createToolPlatform(config: ToolPlatformConfig, dependencies: ToolPlatformDependencies): ToolPlatform {
	// handlerNames builds the same handler table as dispatch but never executes it, so it needs a well-formed invocation value without a real tool call behind it.
	const inventoryInvocation: ToolInvocation = {
		toolCall: { id: '', type: 'function', function: { name: '', arguments: '{}' } },
		questionId: '',
		callId: '',
		parentCallId: '',
	}
	const planHandlers = createPlanToolHandlers({ runsBaseDir: config.runsBaseDir, runId: config.runId, workspaceRoot: config.workspaceRoot, maxToolOutputChars: config.maxToolOutputChars })
	const styleGuideHandlers = createStyleGuideToolHandlers({ runsBaseDir: config.runsBaseDir, runId: config.runId, workspaceRoot: config.workspaceRoot, maxToolOutputChars: config.maxToolOutputChars })
	let runLogStore: ReturnType<typeof createRunLogStore> | undefined
	const materializeRunLogEvent = (event: LogEvent) => {
		runLogStore ??= createRunLogStore(config.runId, config.runsBaseDir)
		return runLogStore.materializeEvent(event)
	}
	const runLogHandlers = createRunLogToolHandlers({ logPath: config.logPath, runsBaseDir: config.runsBaseDir, runId: config.runId, materializeEvent: materializeRunLogEvent })

	function composeHandlers(runScope: RunToolScope, invocation: ToolInvocation): Record<string, AnyToolHandler> {
		const nativeHandlers = createNativeToolHandlers({
			workspaceRoot: config.workspaceRoot,
			defaultToolTimeoutSeconds: config.defaultToolTimeoutSeconds,
			maxToolOutputChars: config.maxToolOutputChars,
			supportsImageInput: config.supportsImageInput,
			imageStore: dependencies.imageStore,
			imageProcessor: dependencies.imageProcessor,
			fetcher: dependencies.fetcher,
			kagiApiKey: config.kagiApiKey,
			subprocessRunner: dependencies.subprocessRunner,
			baseTracker: runScope.baseTracker,
		})
		const builtInHandlers = createBuiltInToolHandlers({
			spawnAgent: runScope.spawnAgent,
			continueAgent: runScope.continueAgent,
			roleState: runScope.roleState,
			humanBackend: runScope.humanBackend,
			contextWindow: runScope.contextWindow,
			roleRegistry: runScope.roleRegistry,
			ownRoleId: runScope.ownRoleId,
			appendLog: runScope.appendLog,
			parkTracker: runScope.parkTracker,
			...(runScope.handlerOf !== undefined ? { handlerOf: runScope.handlerOf } : {}),
			invocation,
		})
		// Built-ins spread last: platform invariants (finish, agent, ask_human, the context tools) are not shadowable by a role's allowed set or by any native handler that happens to collide on a key.
		return { ...nativeHandlers, ...planHandlers, ...styleGuideHandlers, ...runLogHandlers, ...builtInHandlers }
	}

	function handlerNames(runScope: RunToolScope): readonly string[] {
		return Object.keys(composeHandlers(runScope, inventoryInvocation))
	}

	function validateCall(roleDefinition: RoleDefinition, runScope: RunToolScope, call: ToolCall): ToolResult | null {
		return validateToolCall({ allowedTools: roleDefinition.tools, manifestNames: [...runScope.manifestNames] }, call)
	}

	async function dispatch(roleDefinition: RoleDefinition, runScope: RunToolScope, call: ToolCall, invocation: ToolInvocation): Promise<ToolExecutionOutcome> {
		const invalid = validateCall(roleDefinition, runScope, call)
		if (invalid !== null) return { kind: 'result', result: invalid }
		const dispatchTool = createToolDispatch(composeHandlers(runScope, invocation))
		return dispatchToolCall(
			{
				allowedTools: roleDefinition.tools,
				manifestNames: [...runScope.manifestNames],
				dispatch: dispatchTool,
			},
			call,
		)
	}

	return {
		handlerNames,
		validateCall,
		dispatch,
		suspendsChild,
		observesRole: (toolName) => OBSERVATION_TOOL_NAMES.has(toolName),
	}
}
