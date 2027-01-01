/*
 * Copyright (C) 2023-2026  Yomitan Authors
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

import type {DictionaryController} from '../../ext/js/pages/settings/dictionary-controller';
import type {ScanInputsController} from '../../ext/js/pages/settings/scan-inputs-controller';
import type {ScanInputsSimpleController} from '../../ext/js/pages/settings/scan-inputs-simple-controller';
import type * as Core from './core';
import type * as DictionaryImporter from './dictionary-importer';
import type * as Settings from './settings';
import type * as SettingsModifications from './settings-modifications';
import type {EventNames, EventArgument as BaseEventArgument} from './core';
import type {Modification} from './settings-modifications';

export type PageExitPrevention = {
    end: () => void;
};

export type ProfileDictionarySettings = Settings.DictionaryOptions & {index: number};

export type ProfilesDictionarySettings = {[profileId: string]: ProfileDictionarySettings[]} | null;

export type ImportDictionaryDoneResult = {
    ok: boolean;
    errors: Error[];
    errorMessages?: string[];
    importedTitles: string[];
};

export type ImportDictionaryDoneCallback = ((result: ImportDictionaryDoneResult) => void | Promise<void>) | null;

export type ScanInputsMutation = {
    optionsContext: Settings.OptionsContext;
    expectedInputs: Settings.ScanningInput[];
    inputs: Settings.ScanningInput[];
    previousIndices: (number | null)[];
};

export type Events = {
    optionsChanged: {
        options: Settings.ProfileOptions;
        optionsContext: Settings.OptionsContext;
    };
    optionsContextChanged: Record<string, never>;
    permissionsChanged: {
        permissions: chrome.permissions.Permissions;
    };
    dictionarySettingsReordered: {
        source: DictionaryController;
    };
    importDictionaryFromUrl: {
        url: string;
        profilesDictionarySettings: ProfilesDictionarySettings;
        onImportDone: ImportDictionaryDoneCallback;
        importDetailsOverrides?: Partial<DictionaryImporter.ImportDetails> | null;
    };
    importDictionaryFromFile: {
        files: File[];
        profilesDictionarySettings: ProfilesDictionarySettings;
        onImportDone: ImportDictionaryDoneCallback;
        importDetailsOverrides?: Partial<DictionaryImporter.ImportDetails> | null;
    };
    downloadDictionaryFromUrl: {
        url: string;
        onDownloadDone: ((file: File | null) => void) | null;
    };
    dictionaryEnabled: Record<string, never>;
    scanInputsChanged: {
        source: ScanInputsController | ScanInputsSimpleController;
        mutation?: ScanInputsMutation;
    };
};

export type EventArgument<TName extends EventNames<Events>> = BaseEventArgument<Events, TName>;

export type SettingsRead<THasScope extends boolean> = THasScope extends true ? SettingsModifications.ScopedRead : SettingsModifications.Read;

export type SettingsModification<THasScope extends boolean> = THasScope extends true ? SettingsModifications.ScopedModification : SettingsModifications.Modification;

export type SettingsExtraFields<THasScope extends boolean> = THasScope extends true ? null : SettingsModifications.OptionsScope;

export type ModifyResult = Core.Response<SettingsModifications.ModificationResult>;

export type RecommendedSetting = {
    modification: Modification;
    description: string;
};

export type RecommendedSettingsByLanguage = {
    [key: string]: RecommendedSetting[];
};
