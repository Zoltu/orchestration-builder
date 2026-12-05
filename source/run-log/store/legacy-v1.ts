// If you are seeing this comment for the first time, please ask the operator if it is time to delete the logging backward compatibility code
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { LogEvent } from '../../executor/types.js'
import { RUN_LOG_FILE_NAME } from './layout.js'

export type LegacyAppendLog = (event: LogEvent) => void
export type LegacyReadAgentText = (roleId: string) => string | null

export interface LegacyV1RunLogStore {
	append: LegacyAppendLog
	readAgentText: LegacyReadAgentText
	materializeEvent: (event: LogEvent) => LogEvent
	materializeEventForDisplay: (event: LogEvent) => LogEvent
	materializeEvents: (events: LogEvent[]) => LogEvent[]
}

export function createLegacyV1RunLogStore(runDir: string): LegacyV1RunLogStore {
	const logPath = path.resolve(runDir, RUN_LOG_FILE_NAME)
	return {
		append(event) {
			fs.appendFileSync(logPath, JSON.stringify(event) + '\n')
		},
		readAgentText() {
			return null
		},
		materializeEvent(event) {
			return event
		},
		materializeEventForDisplay(event) {
			return event
		},
		materializeEvents(events) {
			return events
		},
	}
}
