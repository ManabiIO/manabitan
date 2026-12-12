/* SPDX-License-Identifier: GPL-3.0-or-later */
import {isValidText, record, type Preferences} from './protocol.js';

export const MAX_PREFERENCE_BYTES = 1024 * 1024;

/**
 * Use the same title and count limits on both sides of the OPFS write.
 * @param value
 */
export function validatePreferences(value: unknown): asserts value is Preferences {
    if (!record(value) || value.version !== 1 || !Array.isArray(value.disabled) || value.disabled.length > 4096 ||
        !value.disabled.every((name) => isValidText(name)) ||
        typeof value.defaultChoice !== 'string' || !['unasked', 'declined', 'installed', 'deleted'].includes(value.defaultChoice) ||
        !(value.defaultTitle === null || isValidText(value.defaultTitle))) {
        throw new Error('Invalid dictionary settings. Restore or reset them explicitly.');
    }
}

/**
 * Check the actual encoded size, including JSON escapes, before opening a writer.
 * @param preferences
 */
export function encodePreferences(preferences: Preferences) {
    validatePreferences(preferences);
    const bytes = new TextEncoder().encode(JSON.stringify(preferences));
    if (bytes.byteLength > MAX_PREFERENCE_BYTES) {throw new Error('Dictionary settings are too large');}
    return bytes;
}

/**
 * A failed deletion must never change preferences. Call only after it commits.
 * @param current
 * @param title
 */
export function preferencesAfterDeletion(current: Preferences, title: string): Preferences {
    const disabled = current.disabled.filter((name) => name !== title);
    const defaultChoice = title === current.defaultTitle && current.defaultChoice === 'installed' ? 'deleted' : current.defaultChoice;
    if (disabled.length === current.disabled.length && defaultChoice === current.defaultChoice) {return current;}
    return {...current, disabled, defaultChoice};
}

/**
 * Reconcile an interrupted delete before disabled names can affect a reinstall.
 * @param current
 * @param installed
 */
export function reconcilePreferences(current: Preferences, installed: ReadonlySet<string>): Preferences {
    const disabled = current.disabled.filter((name) => installed.has(name));
    const defaultDeleted = current.defaultChoice === 'installed' &&
        current.defaultTitle !== null && !installed.has(current.defaultTitle);
    if (!defaultDeleted && disabled.length === current.disabled.length) {return current;}
    return {...current, disabled, defaultChoice: defaultDeleted ? 'deleted' : current.defaultChoice};
}
