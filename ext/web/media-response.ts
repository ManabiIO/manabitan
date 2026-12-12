/* SPDX-License-Identifier: GPL-3.0-or-later */
import type {Media} from '../../types/ext/dictionary-database';
import {WebRuntimeError} from './protocol.js';

export const MAX_WEB_IMAGE_BYTES = 32 * 1024 * 1024;

/**
 * Keep worker admission and Reader blob creation on the same image allowlist.
 * @param mediaType
 */
export function isWebImageMediaType(mediaType: string): boolean {
    return /^image\/(?:apng|png|bmp|x-icon|jpeg|webp|gif|avif|svg\+xml)$/.test(mediaType);
}

/**
 * Never structured-clone arbitrary imported media into the Reader page.
 * @param media
 */
export function webMediaResponse(media?: Media): {content: ArrayBuffer, mediaType: string} | null {
    if (!media || !isWebImageMediaType(media.mediaType)) {return null;}
    if (media.content.byteLength > MAX_WEB_IMAGE_BYTES) {
        throw new WebRuntimeError('image_too_large', 'Dictionary image exceeds display size limit');
    }
    if (media.content.byteLength === 0) {return null;}
    return {content: media.content, mediaType: media.mediaType};
}
