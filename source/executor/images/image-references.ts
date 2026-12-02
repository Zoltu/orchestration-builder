import type { ImageDetail, ImageReference, LoggedImageReference } from '../types.js'
import { isImageReference } from './image-reference.js'

export interface ImageReferenceCarrier {
	reference: ImageReference
	detail?: ImageDetail
}

export function uniqueImageReferences(images: readonly ImageReferenceCarrier[]): LoggedImageReference[] {
	const unique = new Map<string, LoggedImageReference>()
	for (const image of images) {
		if (!isImageReference(image.reference)) throw new Error('invalid image reference in log')
		if (unique.has(image.reference.sha256)) continue
		unique.set(image.reference.sha256, {
			reference: {
				sha256: image.reference.sha256,
				mimeType: image.reference.mimeType,
				width: image.reference.width,
				height: image.reference.height,
			},
			...(image.detail !== undefined ? { detail: image.detail } : {}),
		})
	}
	return [...unique.values()]
}
