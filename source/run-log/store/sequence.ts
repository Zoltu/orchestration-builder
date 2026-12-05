import * as path from 'node:path'
import { parseLogEventLine } from '../parse.js'
import { RUN_LOG_FILE_NAME } from './layout.js'
import { readFileTailSafely } from './safe-read.js'

const SEQ_TAIL_MAX_BYTES = 8 * 1024 * 1024

function initializeNextSeq(runDir: string): number {
	const result = readFileTailSafely(path.resolve(runDir, RUN_LOG_FILE_NAME), SEQ_TAIL_MAX_BYTES)
	if (!result.ok) return 0
	let maximumSeq = -1
	for (const line of result.text.split('\n')) {
		if (line === '') continue
		const event = parseLogEventLine(line)
		if (event === null || event.seq === undefined) continue
		if (event.seq > maximumSeq) maximumSeq = event.seq
	}
	return maximumSeq >= 0 ? maximumSeq + 1 : 0
}

// This service runs one process per run, so a module-level allocator is the single sequence authority. It initializes once per run from a bounded log tail and then increments synchronously, keeping every appender in the process from reusing a seq.
export function createSeqAllocatorRegistry(initialize: (runDir: string) => number = initializeNextSeq): (runDir: string) => number {
	const nextByRun = new Map<string, number>()
	return (runDir) => {
		let next = nextByRun.get(runDir)
		if (next === undefined) {
			next = initialize(runDir)
			nextByRun.set(runDir, next)
		}
		nextByRun.set(runDir, next + 1)
		return next
	}
}

export const allocateRunSeq = createSeqAllocatorRegistry()
