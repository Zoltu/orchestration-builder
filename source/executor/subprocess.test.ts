import { describe, expect, test } from 'bun:test'
import {
	createSubprocessRunner,
	type SpawnedSubprocess,
	type SubprocessDeadline,
	type SubprocessRunner,
} from './subprocess.ts'

interface Deferred<T> {
	readonly promise: Promise<T>
	resolve(value: T): void
	reject(error: unknown): void
}

function createDeferred<T>(): Deferred<T> {
	let resolve: (value: T) => void = () => {}
	let reject: (error: unknown) => void = () => {}
	const promise = new Promise<T>((promiseResolve, promiseReject) => {
		resolve = promiseResolve
		reject = promiseReject
	})
	return { promise, resolve, reject }
}

// Lets pending drain reads consume enqueued chunks and run reader cancellation callbacks.
async function yieldEventLoop(): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

interface FakePipe {
	readonly stream: ReadableStream<Uint8Array>
	push(text: string): void
	end(): void
	fail(error: unknown): void
	isCancelled(): boolean
}

interface FakePipeOptions {
	readonly cancelNeverSettles?: boolean
}

function createFakePipe(options: FakePipeOptions = {}): FakePipe {
	const encoder = new TextEncoder()
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined
	let closed = false
	let cancelled = false
	const stream = new ReadableStream<Uint8Array>({
		start(startController) {
			controller = startController
		},
		cancel() {
			cancelled = true
			closed = true
			if (options.cancelNeverSettles === true) return new Promise<void>(() => {})
			return undefined
		},
	})
	const requireController = (): ReadableStreamDefaultController<Uint8Array> => {
		if (controller === undefined) throw new Error('fake pipe controller is not initialized')
		return controller
	}
	const requireOpen = (): void => {
		if (closed) throw new Error('fake pipe is already closed')
	}
	return {
		stream,
		push(text) {
			requireOpen()
			requireController().enqueue(encoder.encode(text))
		},
		end() {
			requireOpen()
			closed = true
			requireController().close()
		},
		fail(error) {
			requireOpen()
			closed = true
			requireController().error(error)
		},
		isCancelled() {
			return cancelled
		},
	}
}

interface FakeDeadline extends SubprocessDeadline {
	fire(): void
	isCancelled(): boolean
}

function createFakeDeadline(): FakeDeadline {
	const fired = createDeferred<void>()
	let cancelled = false
	return {
		fired: fired.promise,
		cancel() {
			cancelled = true
		},
		fire() {
			if (cancelled) return
			fired.resolve()
		},
		isCancelled() {
			return cancelled
		},
	}
}

interface HarnessOptions {
	readonly spawnError?: Error
	readonly cancelNeverSettles?: boolean
}

interface SpawnCall {
	readonly command: readonly string[]
	readonly cwd: string
}

interface RunnerHarness {
	readonly runner: SubprocessRunner
	readonly stdout: FakePipe
	readonly stderr: FakePipe
	readonly deadline: FakeDeadline
	readonly spawnedCommands: SpawnCall[]
	readonly delays: number[]
	resolveExit(exitCode: number | null): void
	rejectExit(error: unknown): void
	killCount(): number
}

function createHarness(options: HarnessOptions = {}): RunnerHarness {
	const stdout = createFakePipe({ cancelNeverSettles: options.cancelNeverSettles })
	const stderr = createFakePipe({ cancelNeverSettles: options.cancelNeverSettles })
	const exited = createDeferred<number | null>()
	const deadline = createFakeDeadline()
	const spawnedCommands: SpawnCall[] = []
	const delays: number[] = []
	let killCount = 0
	const subprocess: SpawnedSubprocess = {
		exited: exited.promise,
		stdout: stdout.stream,
		stderr: stderr.stream,
		killTree() {
			killCount += 1
		},
	}
	const runner = createSubprocessRunner({
		spawn(command, cwd) {
			spawnedCommands.push({ command, cwd })
			if (options.spawnError !== undefined) throw options.spawnError
			return subprocess
		},
		scheduleDeadline(delayMs) {
			delays.push(delayMs)
			return deadline
		},
	})
	return {
		runner,
		stdout,
		stderr,
		deadline,
		spawnedCommands,
		delays,
		resolveExit(exitCode) {
			exited.resolve(exitCode)
		},
		rejectExit(error) {
			exited.reject(error)
		},
		killCount() {
			return killCount
		},
	}
}

describe('createSubprocessRunner', () => {
	test('settles at the deadline when the child exits but a descendant holds both pipes open', async () => {
		const harness = createHarness()
		const running = harness.runner({ command: ['sh', '-c', 'server & sleep'], cwd: '/work', timeoutMs: 5000 })
		harness.stdout.push('server output')
		harness.stderr.push('server warning')
		harness.resolveExit(0)
		await yieldEventLoop()
		harness.deadline.fire()
		const outcome = await running
		await yieldEventLoop()
		expect(outcome).toEqual({ exitCode: null, stdout: 'server output', stderr: 'server warning', timedOut: true })
		expect(harness.killCount()).toBe(1)
		expect(harness.stdout.isCancelled()).toBe(true)
		expect(harness.stderr.isCancelled()).toBe(true)
		expect(harness.deadline.isCancelled()).toBe(true)
	})

	test('does not complete when the child exits but only one pipe reaches EOF', async () => {
		const harness = createHarness()
		const running = harness.runner({ command: ['sh', '-c', 'cat'], cwd: '/work', timeoutMs: 5000 })
		harness.stdout.push('finished')
		harness.stdout.end()
		harness.stderr.push('still open')
		harness.resolveExit(0)
		await yieldEventLoop()
		harness.deadline.fire()
		const outcome = await running
		await yieldEventLoop()
		expect(outcome.timedOut).toBe(true)
		expect(outcome.exitCode).toBeNull()
		expect(outcome.stdout).toBe('finished')
		expect(harness.killCount()).toBe(1)
		expect(harness.stderr.isCancelled()).toBe(true)
	})

	test('does not complete when both pipes reach EOF but the child is still running', async () => {
		const harness = createHarness()
		const running = harness.runner({ command: ['sleep', '10'], cwd: '/work', timeoutMs: 5000 })
		harness.stdout.push('complete output')
		harness.stderr.push('complete error')
		harness.stdout.end()
		harness.stderr.end()
		await yieldEventLoop()
		harness.deadline.fire()
		const outcome = await running
		await yieldEventLoop()
		expect(outcome).toEqual({ exitCode: null, stdout: 'complete output', stderr: 'complete error', timedOut: true })
		expect(harness.killCount()).toBe(1)
		expect(harness.deadline.isCancelled()).toBe(true)
	})

	test('returns partial output captured before expiry', async () => {
		const harness = createHarness()
		const running = harness.runner({ command: ['slow'], cwd: '/work', timeoutMs: 5000 })
		harness.stdout.push('partial stdout')
		harness.stderr.push('partial stderr')
		await yieldEventLoop()
		harness.deadline.fire()
		const outcome = await running
		expect(outcome).toEqual({ exitCode: null, stdout: 'partial stdout', stderr: 'partial stderr', timedOut: true })
	})

	test('cleans up and rethrows when the child exit rejects', async () => {
		const harness = createHarness()
		const running = harness.runner({ command: ['broken'], cwd: '/work', timeoutMs: 1000 })
		harness.stdout.push('before failure')
		harness.stderr.push('before failure')
		harness.rejectExit(new Error('exit failed'))
		await expect(running).rejects.toThrow('exit failed')
		await yieldEventLoop()
		expect(harness.killCount()).toBe(1)
		expect(harness.stdout.isCancelled()).toBe(true)
		expect(harness.stderr.isCancelled()).toBe(true)
		expect(harness.deadline.isCancelled()).toBe(true)
	})

	test('cleans up and rethrows when a pipe read fails', async () => {
		const harness = createHarness()
		const running = harness.runner({ command: ['broken-pipe'], cwd: '/work', timeoutMs: 1000 })
		harness.stdout.fail(new Error('pipe failed'))
		await expect(running).rejects.toThrow('pipe failed')
		await yieldEventLoop()
		expect(harness.killCount()).toBe(1)
		expect(harness.stderr.isCancelled()).toBe(true)
		expect(harness.deadline.isCancelled()).toBe(true)
	})

	test('rejects and never schedules a deadline when spawning throws', async () => {
		const harness = createHarness({ spawnError: new Error('spawn failed') })
		await expect(harness.runner({ command: ['missing'], cwd: '/work', timeoutMs: 100 })).rejects.toThrow('spawn failed')
		expect(harness.delays).toEqual([])
		expect(harness.spawnedCommands).toEqual([{ command: ['missing'], cwd: '/work' }])
	})

	test('completes only after both pipes reach EOF, forwarding command and cwd', async () => {
		const harness = createHarness()
		const running = harness.runner({ command: ['echo', 'ok'], cwd: '/work', timeoutMs: 1000 })
		harness.stdout.push('out')
		harness.stderr.push('err')
		harness.resolveExit(7)
		harness.stdout.end()
		harness.stderr.end()
		const outcome = await running
		await yieldEventLoop()
		expect(outcome).toEqual({ exitCode: 7, stdout: 'out', stderr: 'err', timedOut: false })
		expect(harness.killCount()).toBe(0)
		expect(harness.deadline.isCancelled()).toBe(true)
		expect(harness.delays).toEqual([1000])
		expect(harness.spawnedCommands).toEqual([{ command: ['echo', 'ok'], cwd: '/work' }])
	})

	test('settles even when reader cancellation never completes', async () => {
		const harness = createHarness({ cancelNeverSettles: true })
		const running = harness.runner({ command: ['sh', '-c', 'stuck'], cwd: '/work', timeoutMs: 5000 })
		harness.stdout.push('partial output')
		harness.stderr.push('partial error')
		harness.resolveExit(0)
		await yieldEventLoop()
		harness.deadline.fire()
		const outcome = await running
		await yieldEventLoop()
		expect(outcome).toEqual({ exitCode: null, stdout: 'partial output', stderr: 'partial error', timedOut: true })
		expect(harness.killCount()).toBe(1)
		expect(harness.stdout.isCancelled()).toBe(true)
		expect(harness.stderr.isCancelled()).toBe(true)
	})
})
