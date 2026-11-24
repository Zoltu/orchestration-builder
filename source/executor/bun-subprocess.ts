import { createSubprocessRunner, type SpawnedSubprocess, type SubprocessDeadline, type SubprocessRunner } from './subprocess.js'

// SIGKILLs the child's whole process group so backgrounded grandchildren die with it instead of holding the pipes.
// The kill races the child's own exit, so failing to find the group is expected, and any group-kill failure falls back to killing only the direct child.
// If both fail, nothing more can be done and the caller still reports its result.
function killProcessTree(subprocess: Bun.Subprocess): void {
	try {
		process.kill(-subprocess.pid, 'SIGKILL')
	} catch {
		try {
			subprocess.kill('SIGKILL')
		} catch {
		}
	}
}

export function createBunSubprocessRunner(): SubprocessRunner {
	return createSubprocessRunner({
		spawn(command, cwd): SpawnedSubprocess {
			// `detached` gives the child its own process group so the timeout path can signal the entire tree.
			const subprocess = Bun.spawn({
				cmd: [...command],
				cwd,
				stdout: 'pipe',
				stderr: 'pipe',
				detached: true,
			})
			return {
				exited: subprocess.exited,
				stdout: subprocess.stdout,
				stderr: subprocess.stderr,
				killTree: () => killProcessTree(subprocess),
			}
		},
		scheduleDeadline(delayMs): SubprocessDeadline {
			let resolveFired: () => void = () => {}
			const fired = new Promise<void>((resolve) => {
				resolveFired = resolve
			})
			const timer = setTimeout(() => {
				resolveFired()
			}, delayMs)
			return {
				fired,
				cancel: () => {
					clearTimeout(timer)
				},
			}
		},
	})
}
