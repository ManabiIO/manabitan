/*
 * Copyright (C) 2024-2026  Yomitan Authors
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import {EventDispatcher} from '../core/event-dispatcher.js';
import {toError} from '../core/to-error.js';

const extensionMessageTimeoutMs = 30_000;

/**
 * @augments EventDispatcher<import('web-extension').Events>
 */
export class WebExtension extends EventDispatcher {
    constructor() {
        super();
        /** @type {boolean} */
        this._unloaded = false;
        /** @type {?string} */
        this._extensionBaseUrl = null;
        try {
            this._extensionBaseUrl = this.getUrl('/');
        } catch (e) {
            // NOP
        }
        /** @type {string} */
        this._extensionName = 'Extension';
        try {
            const {name, version} = chrome.runtime.getManifest();
            this._extensionName = `${name} ${version}`;
        } catch (e) {
            // NOP
        }
    }

    /** @type {boolean} */
    get unloaded() {
        return this._unloaded;
    }

    /** @type {string} */
    get extensionName() {
        return this._extensionName;
    }

    /**
     * @param {string} path
     * @returns {string}
     */
    getUrl(path) {
        return chrome.runtime.getURL(path);
    }

    /**
     * @param {unknown} message
     * @param {(response: unknown) => void} responseCallback
     * @throws {Error}
     */
    sendMessage(message, responseCallback) {
        try {
            chrome.runtime.sendMessage(message, responseCallback);
        } catch (error) {
            const normalizedError = toError(error);
            if (this._shouldTriggerUnloadedForError(normalizedError)) {
                this.triggerUnloaded();
            }
            throw normalizedError;
        }
    }

    /**
     * @param {unknown} message
     * @param {number} [timeoutMs]
     * @returns {Promise<unknown>}
     */
    sendMessagePromise(message, timeoutMs = extensionMessageTimeoutMs) {
        if (this._unloaded) {
            return Promise.reject(new Error('Lost connection to the extension runtime. Refresh this page to reconnect.'));
        }
        const effectiveTimeoutMs = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0 ?
            timeoutMs :
            extensionMessageTimeoutMs;
        return new Promise((resolve, reject) => {
            let settled = false;
            /** @type {() => void} */
            const onUnloaded = () => {
                if (settled) { return; }
                settled = true;
                globalThis.clearTimeout(timeoutId);
                this.off('unloaded', onUnloaded);
                reject(new Error('Lost connection to the extension runtime. Refresh this page to reconnect.'));
            };
            const timeoutId = globalThis.setTimeout(() => {
                if (settled) { return; }
                settled = true;
                this.off('unloaded', onUnloaded);
                reject(new Error(`Timed out waiting for extension response after ${String(effectiveTimeoutMs)}ms.`));
            }, effectiveTimeoutMs);
            this.on('unloaded', onUnloaded);
            try {
                this.sendMessage(message, (response) => {
                    if (settled) { return; }
                    settled = true;
                    globalThis.clearTimeout(timeoutId);
                    this.off('unloaded', onUnloaded);
                    const error = this.getLastError();
                    if (error !== null) {
                        reject(error);
                    } else {
                        resolve(response);
                    }
                });
            } catch (error) {
                if (settled) { return; }
                settled = true;
                globalThis.clearTimeout(timeoutId);
                this.off('unloaded', onUnloaded);
                reject(error);
            }
        });
    }

    /**
     * @param {unknown} message
     */
    sendMessageIgnoreResponse(message) {
        this.sendMessage(message, () => {
            // Clear the last error
            this.getLastError();
        });
    }

    /**
     * @returns {?Error}
     */
    getLastError() {
        const {lastError} = chrome.runtime;
        if (lastError) {
            if (lastError instanceof Error) {
                if (this._shouldTriggerUnloadedForError(lastError)) {
                    this.triggerUnloaded();
                }
                return lastError;
            }
            const {message} = lastError;
            const error = new Error(typeof message === 'string' ? message : 'An unknown web extension error occurred');
            if (this._shouldTriggerUnloadedForError(error)) {
                this.triggerUnloaded();
            }
            return error;
        }
        return null;
    }

    /** */
    triggerUnloaded() {
        if (this._unloaded) { return; }
        this._unloaded = true;
        this.trigger('unloaded', {});
    }

    /**
     * @param {Error} error
     * @returns {boolean}
     */
    _shouldTriggerUnloadedForError(error) {
        const {message} = error;
        if (
            message.includes('Extension context invalidated') ||
            message.includes('extension context has been invalidated') ||
            message.includes('Message manager disconnected')
        ) {
            return true;
        }
        if (!(
            message.includes('Receiving end does not exist') ||
            message.includes('Could not establish connection') ||
            message.includes('The message port closed before a response was received')
        )) {
            return false;
        }
        // A live recipient can also close or fail its response channel. Confirm
        // that our own context is gone before poisoning every future request.
        try {
            if (typeof chrome.runtime.id !== 'string' || chrome.runtime.id.length === 0) {
                return true;
            }
            chrome.runtime.getManifest();
            return false;
        } catch (_) {
            return true;
        }
    }

    /**
     * Checks whether or not a URL is an extension URL.
     * @param {string} url The URL to check.
     * @returns {boolean} `true` if the URL is an extension URL, `false` otherwise.
     */
    isExtensionUrl(url) {
        return this._extensionBaseUrl !== null && url.startsWith(this._extensionBaseUrl);
    }
}
