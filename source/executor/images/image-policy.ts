import { CHARS_PER_IMAGE_TOKEN, IMAGE_TOKEN_PATCH_SIZE } from './image-estimate.js'
import { MAX_IMAGE_DIMENSION } from './image-reference.js'

export const MAX_IMAGE_INPUT_BYTES = 20 * 1024 * 1024
export const MAX_IMAGE_DECODE_PIXELS = 40_000_000
export const MAX_IMAGE_EDGE = MAX_IMAGE_DIMENSION

const MIN_IMAGE_EDGE = 64

// The tool-output character budget is the run's single context-cost knob, so the image's token budget derives from it rather than from a second deployment setting.
export function imageTokenBudget(maxToolOutputChars: number): number {
	return Math.max(1, Math.floor(maxToolOutputChars / CHARS_PER_IMAGE_TOKEN))
}

// A token budget maps to a square patch grid whose edge stays within the budget; the 28-pixel patch matches the image estimation used elsewhere.
export function maxEdgeForTokenBudget(budget: number): number {
	const tokensPerSide = Math.max(1, Math.floor(Math.sqrt(budget)))
	return Math.min(MAX_IMAGE_EDGE, Math.max(MIN_IMAGE_EDGE, tokensPerSide * IMAGE_TOKEN_PATCH_SIZE))
}
