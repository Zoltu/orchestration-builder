import * as fs from 'node:fs'
import * as path from 'node:path'

// A run subdirectory must be a real directory under the run directory: a symlinked component could redirect bodies or agent projections outside the run, so reject any symlink at the final directory and verify the resolved path stays nested.
export function ensureRunSubdirectory(runDir: string, directoryName: string): string {
	const targetPath = path.resolve(runDir, directoryName)
	fs.mkdirSync(targetPath, { recursive: true })
	const targetStat = fs.lstatSync(targetPath)
	if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) throw new Error(`run log: ${directoryName} must be a real directory`)
	const resolvedRunDir = fs.realpathSync(runDir)
	const resolvedTarget = fs.realpathSync(targetPath)
	if (resolvedTarget !== path.join(resolvedRunDir, directoryName)) throw new Error(`run log: ${directoryName} resolves outside the run directory`)
	return resolvedTarget
}

export function resolveExistingRunSubdirectory(runDir: string, directoryName: string): string | null {
	const targetPath = path.resolve(runDir, directoryName)
	if (!fs.existsSync(targetPath)) return null
	const targetStat = fs.lstatSync(targetPath)
	if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return null
	const resolvedRunDir = fs.realpathSync(runDir)
	const resolvedTarget = fs.realpathSync(targetPath)
	if (resolvedTarget !== path.join(resolvedRunDir, directoryName)) return null
	return resolvedTarget
}
