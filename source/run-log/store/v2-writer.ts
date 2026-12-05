import * as fs from 'node:fs'
import * as path from 'node:path'
import type { LogEvent } from '../../executor/types.js'
import { createAgentEventAppender, createRoleIndexAppender } from './agents.js'
import { createRunBodyStore } from './body-store.js'
import { externalizeEvent } from './event-bodies.js'
import { RUN_LOG_FILE_NAME } from './layout.js'
import { allocateRunSeq } from './sequence.js'

export type V2AppendLog = (event: LogEvent) => void

export function createV2AppendLog(runDir: string): V2AppendLog {
	const resolvedRunDir = path.resolve(runDir)
	let initialized = false
	let bodyStore: ReturnType<typeof createRunBodyStore> | undefined
	let appendAgentEvent: ReturnType<typeof createAgentEventAppender> | undefined
	let appendRoleIndex: ReturnType<typeof createRoleIndexAppender> | undefined
	const logPath = path.resolve(resolvedRunDir, RUN_LOG_FILE_NAME)
	return (event) => {
		if (!initialized) {
			fs.mkdirSync(resolvedRunDir, { recursive: true })
			bodyStore = createRunBodyStore(resolvedRunDir)
			appendAgentEvent = createAgentEventAppender(resolvedRunDir)
			appendRoleIndex = createRoleIndexAppender(resolvedRunDir)
			initialized = true
		}
		if (bodyStore === undefined || appendAgentEvent === undefined || appendRoleIndex === undefined) throw new Error('run log writer failed to initialize')
		const sequenced: LogEvent = { ...event, seq: allocateRunSeq(resolvedRunDir) }
		const externalized = externalizeEvent(sequenced, bodyStore.put)
		fs.appendFileSync(logPath, JSON.stringify(externalized.event) + '\n')
		appendAgentEvent(externalized.event)
		appendRoleIndex(externalized.event)
	}
}
