export const IMAGE_TOKEN_PATCH_SIZE = 28
export const CHARS_PER_IMAGE_TOKEN = 4

export function estimateImageTokens(width: number, height: number): number {
	return Math.ceil(width / IMAGE_TOKEN_PATCH_SIZE) * Math.ceil(height / IMAGE_TOKEN_PATCH_SIZE)
}

export function imageCharEquivalent(width: number, height: number): number {
	return estimateImageTokens(width, height) * CHARS_PER_IMAGE_TOKEN
}
