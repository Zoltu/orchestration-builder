import { describe, expect, test } from 'bun:test'
import showdown from '../vendor/showdown.js'
import { createShowdownConverter } from './markdown-render.js'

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

describe('production converter options', () => {
	test('keeps 3-space nested bullets inside one ordered list so numbering does not restart', () => {
		const converter = createShowdownConverter(showdown)
		const rendered = converter.makeHtml('1. one\n   - a\n   - b\n\n2. two\n')
		if (typeof rendered !== 'string') throw new Error('showdown did not return HTML')
		const html = rendered
		expect(html.match(/<ol>/g)?.length).toBe(1)
		expect(html.match(/<\/ol>/g)?.length).toBe(1)
		expect(html.match(/<ul>/g)?.length).toBe(1)
		const olOpen = html.indexOf('<ol>')
		const ulOpen = html.indexOf('<ul>')
		const ulClose = html.indexOf('</ul>')
		const olClose = html.indexOf('</ol>')
		const oneIndex = html.indexOf('one')
		const twoIndex = html.indexOf('two')
		expect(olOpen).toBeLessThan(ulOpen)
		expect(ulOpen).toBeLessThan(ulClose)
		expect(ulClose).toBeLessThan(olClose)
		expect(oneIndex).toBeGreaterThan(olOpen)
		expect(oneIndex).toBeLessThan(ulOpen)
		expect(twoIndex).toBeGreaterThan(ulClose)
		expect(twoIndex).toBeLessThan(olClose)
	})
})
