// The configured model identity the top bar surfaces: the selected model name and the provider base URL it posts to. The payload arrives over `/api/config`, so both fields are runtime-guarded rather than trusted from the type annotation.

import { isObject } from './guards.js'

export interface ModelInfo {
	name: string
	apiBase: string
}

export function modelInfoFromConfig(config: unknown): ModelInfo | null {
	if (!isObject(config)) return null
	const model = config.model
	if (!isObject(model)) return null
	const name = model.name
	const apiBase = model.apiBase
	if (typeof name !== 'string' || name === '') return null
	if (typeof apiBase !== 'string' || apiBase === '') return null
	return { name, apiBase }
}
