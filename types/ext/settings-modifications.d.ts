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

import type * as Settings from './settings';

export type OptionsScope = {
    scope: OptionsScopeType;
    optionsContext: Settings.OptionsContext | null;
    /** Stable Settings-page owner for profile-scoped reads and writes. */
    profileId?: string | null;
};

export type OptionsScopeType = 'profile' | 'global';

export type Read = {
    path: string;
};

export type ModificationSet = {
    action: 'set';
    path: string;
    value: unknown;
    /** Optional JSON snapshot precondition, checked inside the options mutation queue. */
    expectedValue?: unknown;
};

export type ModificationDelete = {
    action: 'delete';
    path: string;
};

export type ModificationSwap = {
    action: 'swap';
    path1: string;
    path2: string;
};

export type ModificationMoveDictionary = {
    action: 'moveDictionary';
    path: string;
    currentIndex: number;
    targetIndex: number;
    expectedNames: string[];
    expectedEntries: Record<string, unknown>[];
};

export type ModificationSetDictionaryField = {
    action: 'setDictionaryField';
    profileId: string;
    index: number;
    expectedEntry: Record<string, unknown>;
    field: 'alias' | 'enabled' | 'allowSecondarySearches' | 'definitionsCollapsible' | 'partsOfSpeechFilter' | 'useDeinflections';
    value: unknown;
};

export type ModificationSetDefaultProfile = {
    action: 'setDefaultProfile';
    profileId: string;
};

export type ModificationSwapProfiles = {
    action: 'swapProfiles';
    profileId1: string;
    profileId2: string;
};

export type ModificationProfileAction = {
    action: 'setProfileName';
    profileId: string;
    value: string;
} | {
    action: 'copyProfileOptions';
    sourceProfileId: string;
    destinationProfileId: string;
    value: unknown;
} | {
    action: 'resetProfile';
    profileId: string;
    value: unknown;
} | {
    action: 'deleteProfile';
    profileId: string;
} | {
    action: 'duplicateProfile';
    sourceProfileId: string;
    profile: unknown;
};

export type ModificationSetProfileConditionGroups = {
    action: 'setProfileConditionGroups';
    profileId: string;
    expectedConditionGroups: Settings.ProfileConditionGroup[];
    value: Settings.ProfileConditionGroup[];
};

export type ModificationSplice = {
    action: 'splice';
    path: string;
    start: number;
    deleteCount: number;
    items: unknown[];
};

export type ModificationPush = {
    action: 'push';
    path: string;
    items: unknown[];
};

export type ModificationRemoveDictionary = {
    action: 'removeDictionary';
    path: string;
    name: string;
};

export type ModificationEnsureDictionary = {
    action: 'ensureDictionary';
    profileId: string;
    item: Record<string, unknown>;
};

export type ModificationSetDictionaryEnabled = {
    action: 'setDictionaryEnabled';
    profileId: string;
    name: string;
    alias: string;
    value: boolean;
};

/** The exact committed cutover authorizing settings recovery. */
export type DictionaryReplacementGuard = {
    sourceName: string;
    generationId: string;
    updateSessionToken: string;
};

export type ModificationSetDictionarySelector = {
    action: 'setDictionarySelector';
    profileId: string;
    selector: 'mainDictionary' | 'sortFrequencyDictionary' | 'popupBlurByFrequencyDictionary';
    expectedValue: unknown;
    value: unknown;
    requireDictionaryUninstalled?: string;
    replacementGuard?: DictionaryReplacementGuard;
};

export type ModificationRemoveDictionaryByName = {
    action: 'removeDictionaryByName';
    profileId: string;
    name: string;
};

export type ModificationRefreshDictionaryStyles = {
    action: 'refreshDictionaryStyles';
    name: string;
    generationId: string;
    updateSessionToken: string;
    previousStylesDigest: string;
};

export type ModificationReplaceDictionaryName = {
    action: 'replaceDictionaryName';
    profileId: string;
    sourceName: string;
    name: string;
    styles: string;
    fallbackSettings?: {
        index: number;
        item: Record<string, unknown>;
    }[];
    replacementGuard?: DictionaryReplacementGuard;
};

export type Modification = (
    ModificationSet |
    ModificationDelete |
    ModificationSwap |
    ModificationMoveDictionary |
    ModificationSetDictionaryField |
    ModificationSetDefaultProfile |
    ModificationSwapProfiles |
    ModificationProfileAction |
    ModificationSetProfileConditionGroups |
    ModificationSplice |
    ModificationPush |
    ModificationRemoveDictionary |
    ModificationEnsureDictionary |
    ModificationSetDictionaryEnabled |
    ModificationSetDictionarySelector |
    ModificationRemoveDictionaryByName |
    ModificationRefreshDictionaryStyles |
    ModificationReplaceDictionaryName
);

export type ScopedRead = Read & OptionsScope;

export type ScopedModificationSet = ModificationSet & OptionsScope;

export type ScopedModificationDelete = ModificationDelete & OptionsScope;

export type ScopedModificationSwap = ModificationSwap & OptionsScope;

export type ScopedModificationMoveDictionary = ModificationMoveDictionary & OptionsScope;

export type ScopedModificationSetDictionaryField = ModificationSetDictionaryField & OptionsScope;

export type ScopedModificationSetDefaultProfile = ModificationSetDefaultProfile & OptionsScope;

export type ScopedModificationSwapProfiles = ModificationSwapProfiles & OptionsScope;

export type ScopedModificationProfileAction = ModificationProfileAction & OptionsScope;

export type ScopedModificationSetProfileConditionGroups = ModificationSetProfileConditionGroups & OptionsScope;

export type ScopedModificationSplice = ModificationSplice & OptionsScope;

export type ScopedModificationPush = ModificationPush & OptionsScope;

export type ScopedModificationRemoveDictionary = ModificationRemoveDictionary & OptionsScope;

export type ScopedModificationEnsureDictionary = ModificationEnsureDictionary & OptionsScope;

export type ScopedModificationSetDictionaryEnabled = ModificationSetDictionaryEnabled & OptionsScope;

export type ScopedModificationSetDictionarySelector = ModificationSetDictionarySelector & OptionsScope;

export type ScopedModificationRemoveDictionaryByName = ModificationRemoveDictionaryByName & OptionsScope;

export type ScopedModificationRefreshDictionaryStyles = ModificationRefreshDictionaryStyles & OptionsScope;

export type ScopedModificationReplaceDictionaryName = ModificationReplaceDictionaryName & OptionsScope;

export type ScopedModification = (
    ScopedModificationSet |
    ScopedModificationDelete |
    ScopedModificationSwap |
    ScopedModificationMoveDictionary |
    ScopedModificationSetDictionaryField |
    ScopedModificationSetDefaultProfile |
    ScopedModificationSwapProfiles |
    ScopedModificationProfileAction |
    ScopedModificationSetProfileConditionGroups |
    ScopedModificationSplice |
    ScopedModificationPush |
    ScopedModificationRemoveDictionary |
    ScopedModificationEnsureDictionary |
    ScopedModificationSetDictionaryEnabled |
    ScopedModificationSetDictionarySelector |
    ScopedModificationRemoveDictionaryByName |
    ScopedModificationRefreshDictionaryStyles |
    ScopedModificationReplaceDictionaryName
);

export type ModificationSetResult = unknown;

export type ModificationDeleteResult = true;

export type ModificationSwapResult = true;

export type ModificationSpliceResult = unknown[];

export type ModificationPushResult = number;

// There is some redundancy with this type currently due to the `unknown`s used in it.
// For now, this is fine, but the types could be improved in the future.
export type ModificationResult = (
    // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents
    ModificationSetResult |
    ModificationDeleteResult |
    // eslint-disable-next-line @typescript-eslint/no-duplicate-type-constituents
    ModificationSwapResult |
    ModificationSpliceResult |
    ModificationPushResult
);
