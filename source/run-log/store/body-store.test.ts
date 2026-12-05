import { describe, expect, test } from 'bun:test'
import { bodyTextIsValid, bodyTextWithinSizeCap, formatBodyRef, isBodyRef, parseBodyRef, sha256HexOfText } from './body-store.js'

const VALID_HEX = 'a'.repeat(64)

describe('parseBodyRef', () => {
	test('accepts a sha256 prefix with 64 lowercase hex digits', () => {
		expect(parseBodyRef(`sha256:${VALID_HEX}`)).toEqual({ ok: true, hex: VALID_HEX })
		expect(isBodyRef(`sha256:${VALID_HEX}`)).toBe(true)
	})

	test('rejects a missing prefix, wrong prefix, wrong length, uppercase hex, and non-hex characters', () => {
		expect(parseBodyRef(VALID_HEX)).toEqual({ ok: false })
		expect(parseBodyRef(`md5:${VALID_HEX}`)).toEqual({ ok: false })
		expect(parseBodyRef(`sha256:${'a'.repeat(63)}`)).toEqual({ ok: false })
		expect(parseBodyRef(`sha256:${'a'.repeat(65)}`)).toEqual({ ok: false })
		expect(parseBodyRef(`sha256:${'A'.repeat(64)}`)).toEqual({ ok: false })
		expect(parseBodyRef(`sha256:${'g'.repeat(64)}`)).toEqual({ ok: false })
		expect(isBodyRef(42)).toBe(false)
	})
})

describe('formatBodyRef', () => {
	test('formats a valid digest and rejects anything else', () => {
		expect(formatBodyRef(VALID_HEX)).toBe(`sha256:${VALID_HEX}`)
		expect(() => formatBodyRef('not-hex')).toThrow('invalid sha256 hex')
	})
})

describe('sha256HexOfText', () => {
	test('hashes UTF-8 text deterministically', () => {
		expect(sha256HexOfText('hello')).toBe('2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
		expect(sha256HexOfText('héllo')).not.toBe(sha256HexOfText('hello'))
	})
})

describe('body text validation', () => {
	test('accepts JSON whose digest matches and rejects a hash mismatch or invalid JSON', () => {
		const text = JSON.stringify({ hello: 'world' })
		const hex = sha256HexOfText(text)
		expect(bodyTextIsValid(text, hex)).toBe(true)
		expect(bodyTextIsValid(text, 'a'.repeat(64))).toBe(false)
		const invalidJson = 'not json'
		expect(bodyTextIsValid(invalidJson, sha256HexOfText(invalidJson))).toBe(false)
	})

	test('accepts text within the size cap', () => {
		expect(bodyTextWithinSizeCap('{}')).toBe(true)
		expect(bodyTextWithinSizeCap('too large', 3)).toBe(false)
	})
})
