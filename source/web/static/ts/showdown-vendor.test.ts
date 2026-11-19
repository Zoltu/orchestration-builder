import { describe, expect, test } from 'bun:test'
import showdown from '../vendor/showdown.js'

describe('vendored showdown patch', () => {
	test('expands more than ten inline elements inside a raw HTML container', () => {
		const converter = new showdown.Converter({ tables: true, strikethrough: true, noHeaderId: true })
		const markdown = `<span class="test">${'_a_, '.repeat(19)}</span>`
		const html = converter.makeHtml(markdown)
		expect(html).not.toContain('¨C')
		expect(html.match(/<em>/g)?.length).toBe(19)
	})

	test('emits a start attribute for an ordered list whose first marker is not 1', () => {
		const converter = new showdown.Converter({ tables: true, strikethrough: true, noHeaderId: true })
		expect(converter.makeHtml('4. Four\n5. Five')).toContain('<ol start="4">')
	})

	test('emits a bare ol for an ordered list starting at 1', () => {
		const converter = new showdown.Converter({ tables: true, strikethrough: true, noHeaderId: true })
		const html = converter.makeHtml('1. One\n2. Two')
		expect(html).toContain('<ol>')
		expect(html).not.toContain('start=')
	})
})
