/*
 * Copyright (C) 2023-2026  Yomitan Authors
 * Copyright (C) 2020-2022  Yomichan Authors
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

import {convertElementValueToNumber} from '../../dom/document-util.js';
import {querySelectorNotNull} from '../../dom/query-selector.js';
import {log} from '../../core/log.js';
import {ExtensionError} from '../../core/extension-error.js';
import {deepEqual} from '../../core/utilities.js';

export class NestedPopupsController {
    /**
     * @param {import('./settings-controller.js').SettingsController} settingsController
     */
    constructor(settingsController) {
        /** @type {import('./settings-controller.js').SettingsController} */
        this._settingsController = settingsController;
        /** @type {number} */
        this._popupNestingMaxDepth = 0;
        /** @type {{context: import('settings').OptionsContext, savedDepth: number, request: number} | null} */
        this._view = null;
        /** @type {Promise<void>} */
        this._saveTail = Promise.resolve();
        /** @type {number} */
        this._generation = 0;
        /** @type {HTMLInputElement} */
        this._nestedPopupsEnabled = querySelectorNotNull(document, '#nested-popups-enabled');
        /** @type {HTMLInputElement} */
        this._nestedPopupsCount = querySelectorNotNull(document, '#nested-popups-count');
        /** @type {HTMLElement} */
        this._nestedPopupsEnabledMoreOptions = querySelectorNotNull(document, '#nested-popups-enabled-more-options');
    }

    /** */
    async prepare() {
        this._nestedPopupsEnabled.addEventListener('change', this._onNestedPopupsEnabledChange.bind(this), false);
        this._nestedPopupsCount.addEventListener('change', this._onNestedPopupsCountChange.bind(this), false);
        this._settingsController.on('optionsChanged', this._onOptionsChanged.bind(this));

        this._settingsController.on('optionsContextChanged', this._invalidateView.bind(this));
        this._invalidateView();
        const generation = this._generation;
        const optionsContext = this._settingsController.getOptionsContext();
        const options = await this._settingsController.getOptions();
        if (this._generation === generation) { this._onOptionsChanged({options, optionsContext}); }
    }

    // Private

    /**
     * @param {import('settings-controller').EventArgument<'optionsChanged'>} details
     */
    _onOptionsChanged({options, optionsContext}) {
        if (!deepEqual(optionsContext, this._settingsController.getOptionsContext())) { return; }
        ++this._generation;
        const savedDepth = options.scanning.popupNestingMaxDepth;
        this._view = {context: optionsContext, savedDepth, request: 0};
        this._nestedPopupsEnabled.disabled = false;
        this._nestedPopupsCount.disabled = false;
        this._updatePopupNestingMaxDepth(savedDepth);
    }

    /** */
    _invalidateView() {
        ++this._generation;
        this._view = null;
        this._nestedPopupsEnabled.disabled = true;
        this._nestedPopupsCount.disabled = true;
    }

    /**
     * @param {Event} e
     */
    _onNestedPopupsEnabledChange(e) {
        const node = /** @type {HTMLInputElement} */ (e.currentTarget);
        const value = node.checked;
        if (value && this._popupNestingMaxDepth > 0) { return; }
        void this._setPopupNestingMaxDepth(value ? 1 : 0).catch((error) => {
            log.error(error);
        });
    }

    /**
     * @param {Event} e
     */
    _onNestedPopupsCountChange(e) {
        const node = /** @type {HTMLInputElement} */ (e.currentTarget);
        const value = Math.max(1, convertElementValueToNumber(node.value, node));
        void this._setPopupNestingMaxDepth(value).catch((error) => {
            log.error(error);
        });
    }

    /**
     * @param {number} value
     */
    _updatePopupNestingMaxDepth(value) {
        const enabled = (value > 0);
        this._popupNestingMaxDepth = value;
        /** @type {HTMLInputElement} */ (this._nestedPopupsEnabled).checked = enabled;
        /** @type {HTMLInputElement} */ (this._nestedPopupsCount).value = `${value}`;
        /** @type {HTMLElement} */ (this._nestedPopupsEnabledMoreOptions).hidden = !enabled;
    }

    /**
     * @param {number} value
     */
    async _setPopupNestingMaxDepth(value) {
        const view = this._view;
        if (view === null) { return; }
        const current = () => this._view === view && deepEqual(view.context, this._settingsController.getOptionsContext());
        if (!current()) { return; }
        const request = ++view.request;
        this._updatePopupNestingMaxDepth(value);
        const save = this._saveTail.then(async () => {
            if (!current()) { return; }
            try {
                const [result] = await this._settingsController.setProfileSetting('scanning.popupNestingMaxDepth', value);
                if (!result) { throw new Error('Missing popup depth save result'); }
                if (result.error) { throw ExtensionError.deserialize(result.error); }
                view.savedDepth = value;
            } catch (error) {
                if (current() && view.request === request) { this._updatePopupNestingMaxDepth(view.savedDepth); }
                throw error;
            }
        });
        this._saveTail = save.catch(() => {});
        await save;
    }
}
