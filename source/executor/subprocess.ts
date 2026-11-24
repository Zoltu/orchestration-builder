export interface SubprocessOutcome {
	exitCode: number | null
	stdout: string
	stderr: string
	timedOut: boolean
}

export type SubprocessRunner = (options: {
	command: readonly string[]
	cwd: string
	timeoutMs: number
}) => Promise<SubprocessOutcome>

export interface SpawnedSubprocess {
	readonly exited: Promise<number | null>
	readonly stdout: ReadableStream<Uint8Array> | undefined
	readonly stderr: ReadableStream<Uint8Array> | undefined
	killTree(): void
}

export interface SubprocessDeadline {
	// Resolves when the deadline expires and never rejects, a guarantee the runner's cleanup relies on.
	readonly fired: Promise<void>
	cancel(): void
}

export interface SubprocessRunnerDependencies {
	spawn(command: readonly string[], cwd: string): SpawnedSubprocess
	scheduleDeadline(delayMs: number): SubprocessDeadline
}

interface StreamDrain {
	readonly readToEnd: Promise<string>
	stopAndRead(): string
}

// `stopAndRead` must not await reader cancellation because an escaped grandchild can keep the pipe open.
function drainStream(stream: ReadableStream<Uint8Array> | undefined): StreamDrain {
	if (stream === undefined) return { readToEnd: Promise.resolve(''), stopAndRead: () => '' }
	const reader = stream.getReader()
	const decoder = new TextDecoder()
	let text = ''
	const readToEnd = (async () => {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			text += decoder.decode(value, { stream: true })
		}
		text += decoder.decode()
		return text
	})()
	return {
		readToEnd,
		stopAndRead: () => {
			// A failing cancel cannot change the already-settled result.
			reader.cancel().catch(() => {})
			return text + decoder.decode()
		},
	}
}

type InvocationResult =
	| { readonly kind: 'completed'; readonly exitCode: number | null; readonly stdout: string; readonly stderr: string }
	| { readonly kind: 'timedOut' }
	| { readonly kind: 'failed'; readonly error: unknown }

export function createSubprocessRunner(dependencies: SubprocessRunnerDependencies): SubprocessRunner {
	return async ({ command, cwd, timeoutMs }) => {
		const subprocess = dependencies.spawn(command, cwd)
		const stdoutDrain = drainStream(subprocess.stdout)
		const stderrDrain = drainStream(subprocess.stderr)
		const deadline = dependencies.scheduleDeadline(timeoutMs)
		const completion: Promise<InvocationResult> = Promise.all([
			subprocess.exited,
			stdoutDrain.readToEnd,
			stderrDrain.readToEnd,
		]).then(
			([exitCode, stdout, stderr]) => ({ kind: 'completed', exitCode, stdout, stderr }),
			(error: unknown) => ({ kind: 'failed', error }),
		)
		const timedOutResult: InvocationResult = { kind: 'timedOut' }
		// Completion requires both pipes to reach EOF because a descendant can hold a pipe after the direct child exits.
		const result = await Promise.race([completion, deadline.fired.then(() => timedOutResult)])
		if (result.kind === 'timedOut') {
			subprocess.killTree()
			const stdout = stdoutDrain.stopAndRead()
			const stderr = stderrDrain.stopAndRead()
			deadline.cancel()
			return { exitCode: null, stdout, stderr, timedOut: true }
		}
		if (result.kind === 'failed') {
			subprocess.killTree()
			stdoutDrain.stopAndRead()
			stderrDrain.stopAndRead()
			deadline.cancel()
			throw result.error
		}
		deadline.cancel()
		return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr, timedOut: false }
	}
}
