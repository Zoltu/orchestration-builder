import { describe, expect, test } from 'bun:test'
import { modelInfoFromConfig } from './static/ts/model-info.js'

describe('modelInfoFromConfig', () => {
	test('reads the model name and provider base URL off a config body', () => {
		expect(modelInfoFromConfig({ model: { name: 'qwen3.6:35b', apiBase: 'http://llama-server:8080/v1', contextWindow: 262144 } })).toEqual({ name: 'qwen3.6:35b', apiBase: 'http://llama-server:8080/v1' })
	})

	test('returns null for absent, malformed, or empty fields', () => {
		expect(modelInfoFromConfig(null)).toBeNull()
		expect(modelInfoFromConfig({})).toBeNull()
		expect(modelInfoFromConfig({ model: null })).toBeNull()
		expect(modelInfoFromConfig({ model: { name: '', apiBase: 'http://x/v1' } })).toBeNull()
		expect(modelInfoFromConfig({ model: { name: 'm', apiBase: '' } })).toBeNull()
		expect(modelInfoFromConfig({ model: { name: 5, apiBase: 'http://x/v1' } })).toBeNull()
	})
})
