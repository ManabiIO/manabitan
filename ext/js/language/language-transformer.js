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

import {log} from '../core/log.js';

const LITERAL_REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;

/**
 * Returns true only when `regExp` is guaranteed to require at least one
 * literal ASCII space (0x20) in every matching string.
 * @param {RegExp} regExp
 * @returns {boolean}
 */
function regexRequiresAsciiSpace(regExp) {
    if (regExp.flags !== '') { return false; }
    const source = regExp.source;
    let parenDepth = 0;
    let inCharClass = false;
    let hasRequiredTopLevelSpace = false;
    for (let i = 0; i < source.length; ++i) {
        const ch = source[i];
        if (ch === '\\') {
            ++i;
            continue;
        }
        if (inCharClass) {
            if (ch === ']') { inCharClass = false; }
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            continue;
        }
        if (ch === '(') {
            ++parenDepth;
            continue;
        }
        if (ch === ')') {
            if (parenDepth === 0) { return false; }
            --parenDepth;
            continue;
        }
        if (parenDepth === 0) {
            if (ch === '|') { return false; }
            if (ch === ' ') {
                const next = source[i + 1];
                if (next !== '?' && next !== '*' && next !== '{') {
                    hasRequiredTopLevelSpace = true;
                }
            }
        }
    }
    return parenDepth === 0 && !inCharClass && hasRequiredTopLevelSpace;
}

export class LanguageTransformer {
    constructor() {
        /** @type {number} */
        this._nextFlagIndex = 0;
        /** @type {import('language-transformer-internal').Transform[]} */
        this._transforms = [];
        /** @type {boolean} */
        this._allTransformsIndexedByLastChar = true;
        /** @type {Map<number, import('language-transformer-internal').Transform[]>} */
        this._transformsByLastChar = new Map();
        /** @type {Map<string, number>} */
        this._conditionTypeToConditionFlagsMap = new Map();
        /** @type {Map<string, number>} */
        this._partOfSpeechToConditionFlagsMap = new Map();
    }

    /** */
    clear() {
        this._nextFlagIndex = 0;
        this._transforms = [];
        this._allTransformsIndexedByLastChar = true;
        this._transformsByLastChar.clear();
        this._conditionTypeToConditionFlagsMap.clear();
        this._partOfSpeechToConditionFlagsMap.clear();
    }

    /**
     * @param {import('language-transformer').LanguageTransformDescriptor} descriptor
     * @throws {Error}
     */
    addDescriptor(descriptor) {
        const {conditions, transforms} = descriptor;
        const conditionEntries = Object.entries(conditions);
        const {conditionFlagsMap, nextFlagIndex} = this._getConditionFlagsMap(conditionEntries, this._nextFlagIndex);

        /** @type {import('language-transformer-internal').Transform[]} */
        const transforms2 = [];

        for (const [transformId, transform] of Object.entries(transforms)) {
            const {name, description, rules} = transform;
            /** @type {import('language-transformer-internal').Rule[]} */
            const rules2 = [];
            let allIndexedByLastChar = true;
            let allNonSpaceIndexedByLastChar = true;
            for (let j = 0, jj = rules.length; j < jj; ++j) {
                const {type, isInflected, deinflect, conditionsIn, conditionsOut} = rules[j];
                const conditionFlagsIn = this._getConditionFlagsStrict(conditionFlagsMap, conditionsIn);
                if (conditionFlagsIn === null) { throw new Error(`Invalid conditionsIn for transform ${transformId}.rules[${j}]`); }
                const conditionFlagsOut = this._getConditionFlagsStrict(conditionFlagsMap, conditionsOut);
                if (conditionFlagsOut === null) { throw new Error(`Invalid conditionsOut for transform ${transformId}.rules[${j}]`); }
                /** @type {0|1|2|3} */
                let matchKind = 0;
                let literalText = '';
                if (isInflected.flags === '') {
                    const source = isInflected.source;
                    if (type === 'suffix' && source.length > 1 && source.endsWith('$')) {
                        const body = source.slice(0, -1);
                        if (!LITERAL_REGEX_META_RE.test(body)) {
                            matchKind = 1;
                            literalText = body;
                        }
                    } else if (type === 'wholeWord' && source.length > 2 && source.startsWith('^') && source.endsWith('$')) {
                        const body = source.slice(1, -1);
                        if (!LITERAL_REGEX_META_RE.test(body)) {
                            matchKind = 2;
                            literalText = body;
                        }
                    } else if (type === 'prefix' && source.length > 1 && source.startsWith('^')) {
                        const body = source.slice(1);
                        if (!LITERAL_REGEX_META_RE.test(body)) {
                            matchKind = 3;
                            literalText = body;
                        }
                    }
                }
                if (matchKind !== 1 && matchKind !== 2) {
                    allIndexedByLastChar = false;
                    if (!regexRequiresAsciiSpace(isInflected)) {
                        allNonSpaceIndexedByLastChar = false;
                    }
                }
                rules2.push({
                    type,
                    isInflected,
                    deinflect,
                    conditionsIn: conditionFlagsIn,
                    conditionsOut: conditionFlagsOut,
                    matchKind,
                    literalText,
                });
            }
            /** @type {RegExp|null} */
            let heuristic = null;
            /** @type {Map<number, import('language-transformer-internal').IndexedRule[]>|null} */
            let rulesByLastChar = null;
            const hasSpaceOnlyRules = !allIndexedByLastChar && allNonSpaceIndexedByLastChar;
            if (allIndexedByLastChar || allNonSpaceIndexedByLastChar) {
                rulesByLastChar = new Map();
                for (let j = 0, jj = rules2.length; j < jj; ++j) {
                    const rule = rules2[j];
                    if (rule.matchKind !== 1 && rule.matchKind !== 2) { continue; }
                    const lastChar = rule.literalText.charCodeAt(rule.literalText.length - 1);
                    let bucket = rulesByLastChar.get(lastChar);
                    if (typeof bucket === 'undefined') {
                        bucket = [];
                        rulesByLastChar.set(lastChar, bucket);
                    }
                    bucket.push({ruleIndex: j, rule});
                }
            } else {
                const isInflectedTests = rules.map((rule) => rule.isInflected);
                heuristic = new RegExp(isInflectedTests.map((regExp) => regExp.source).join('|'));
            }
            transforms2.push({id: transformId, name, description, rules: rules2, heuristic, rulesByLastChar, hasSpaceOnlyRules});
        }

        this._nextFlagIndex = nextFlagIndex;
        for (const transform of transforms2) {
            this._transforms.push(transform);
            if (transform.rulesByLastChar === null || transform.hasSpaceOnlyRules) {
                this._allTransformsIndexedByLastChar = false;
            } else if (this._allTransformsIndexedByLastChar) {
                for (const lastChar of transform.rulesByLastChar.keys()) {
                    let bucket = this._transformsByLastChar.get(lastChar);
                    if (typeof bucket === 'undefined') {
                        bucket = [];
                        this._transformsByLastChar.set(lastChar, bucket);
                    }
                    bucket.push(transform);
                }
            }
        }
        if (!this._allTransformsIndexedByLastChar && this._transformsByLastChar.size > 0) {
            this._transformsByLastChar.clear();
        }

        for (const [type, {isDictionaryForm}] of conditionEntries) {
            const flags = conditionFlagsMap.get(type);
            if (typeof flags === 'undefined') { continue; } // This case should never happen
            this._conditionTypeToConditionFlagsMap.set(type, flags);
            if (isDictionaryForm) {
                this._partOfSpeechToConditionFlagsMap.set(type, flags);
            }
        }
    }

    /**
     * @param {string[]} partsOfSpeech
     * @returns {number}
     */
    getConditionFlagsFromPartsOfSpeech(partsOfSpeech) {
        return this._getConditionFlags(this._partOfSpeechToConditionFlagsMap, partsOfSpeech);
    }

    /**
     * @param {string[]} conditionTypes
     * @returns {number}
     */
    getConditionFlagsFromConditionTypes(conditionTypes) {
        return this._getConditionFlags(this._conditionTypeToConditionFlagsMap, conditionTypes);
    }

    /**
     * @param {string} conditionType
     * @returns {number}
     */
    getConditionFlagsFromConditionType(conditionType) {
        return this._getConditionFlags(this._conditionTypeToConditionFlagsMap, [conditionType]);
    }

    /**
     * @param {string} sourceText
     * @returns {import('language-transformer-internal').TransformedText[]}
     */
    transform(sourceText) {
        const results = [LanguageTransformer.createTransformedText(sourceText, 0, [])];
        if (this._allTransformsIndexedByLastChar) {
            for (let i = 0; i < results.length; ++i) {
                const {text, conditions, trace} = results[i];
                if (text.length === 0) { continue; }
                const lastChar = text.charCodeAt(text.length - 1);
                const candidates = this._transformsByLastChar.get(lastChar);
                if (typeof candidates === 'undefined') { continue; }
                for (let t = 0, tt = candidates.length; t < tt; ++t) {
                    const transform = candidates[t];
                    const indexedRules = transform.rulesByLastChar?.get(lastChar);
                    if (typeof indexedRules === 'undefined') { continue; }
                    const {id} = transform;
                    for (let k = 0, kk = indexedRules.length; k < kk; ++k) {
                        const {ruleIndex: j, rule} = indexedRules[k];
                        if (!LanguageTransformer.conditionsMatch(conditions, rule.conditionsIn)) { continue; }
                        if (rule.matchKind === 1 ? !text.endsWith(rule.literalText) : text !== rule.literalText) { continue; }

                        const isCycle = trace.some((frame) => frame.transform === id && frame.ruleIndex === j && frame.text === text);
                        if (isCycle) {
                            log.warn(new Error(`Cycle detected in transform[${id}] rule[${j}] for text: ${text}\nTrace: ${JSON.stringify(trace)}`));
                            continue;
                        }

                        results.push(LanguageTransformer.createTransformedText(
                            rule.deinflect(text),
                            rule.conditionsOut,
                            this._extendTrace(trace, {transform: id, ruleIndex: j, text}),
                        ));
                    }
                }
            }
            return results;
        }
        for (let i = 0; i < results.length; ++i) {
            const {text, conditions, trace} = results[i];
            const lastChar = text.length > 0 ? text.charCodeAt(text.length - 1) : -1;
            const hasSpace = text.includes(' ');
            for (const transform of this._transforms) {
                if (transform.rulesByLastChar !== null && (!transform.hasSpaceOnlyRules || !hasSpace)) {
                    if (lastChar < 0) { continue; }
                    const indexedRules = transform.rulesByLastChar.get(lastChar);
                    if (typeof indexedRules === 'undefined') { continue; }
                    const {id} = transform;
                    for (let k = 0, kk = indexedRules.length; k < kk; ++k) {
                        const {ruleIndex: j, rule} = indexedRules[k];
                        if (!LanguageTransformer.conditionsMatch(conditions, rule.conditionsIn)) { continue; }
                        if (rule.matchKind === 1 ? !text.endsWith(rule.literalText) : text !== rule.literalText) { continue; }

                        const isCycle = trace.some((frame) => frame.transform === id && frame.ruleIndex === j && frame.text === text);
                        if (isCycle) {
                            log.warn(new Error(`Cycle detected in transform[${id}] rule[${j}] for text: ${text}\nTrace: ${JSON.stringify(trace)}`));
                            continue;
                        }

                        results.push(LanguageTransformer.createTransformedText(
                            rule.deinflect(text),
                            rule.conditionsOut,
                            this._extendTrace(trace, {transform: id, ruleIndex: j, text}),
                        ));
                    }
                    continue;
                }
                if (transform.hasSpaceOnlyRules && transform.heuristic === null) {
                    transform.heuristic = new RegExp(transform.rules.map((rule) => rule.isInflected.source).join('|'));
                }
                if (transform.heuristic !== null && !transform.heuristic.test(text)) { continue; }

                const {id, rules} = transform;
                for (let j = 0, jj = rules.length; j < jj; ++j) {
                    const rule = rules[j];
                    if (!LanguageTransformer.conditionsMatch(conditions, rule.conditionsIn)) { continue; }
                    switch (rule.matchKind) {
                        case 1:
                            if (!text.endsWith(rule.literalText)) { continue; }
                            break;
                        case 2:
                            if (text !== rule.literalText) { continue; }
                            break;
                        case 3:
                            if (!text.startsWith(rule.literalText)) { continue; }
                            break;
                        default:
                            if (!rule.isInflected.test(text)) { continue; }
                            break;
                    }

                    const isCycle = trace.some((frame) => frame.transform === id && frame.ruleIndex === j && frame.text === text);
                    if (isCycle) {
                        log.warn(new Error(`Cycle detected in transform[${id}] rule[${j}] for text: ${text}\nTrace: ${JSON.stringify(trace)}`));
                        continue;
                    }

                    results.push(LanguageTransformer.createTransformedText(
                        rule.deinflect(text),
                        rule.conditionsOut,
                        this._extendTrace(trace, {transform: id, ruleIndex: j, text}),
                    ));
                }
            }
        }
        return results;
    }

    /**
     * @param {string[]} inflectionRules
     * @returns {import('dictionary').InflectionRuleChain}
     */
    getUserFacingInflectionRules(inflectionRules) {
        return inflectionRules.map((rule) => {
            const fullRule = this._transforms.find((transform) => transform.id === rule);
            if (typeof fullRule === 'undefined') { return {name: rule}; }
            const {name, description} = fullRule;
            return description ? {name, description} : {name};
        });
    }

    /**
     * @param {string} text
     * @param {number} conditions
     * @param {import('language-transformer-internal').Trace} trace
     * @returns {import('language-transformer-internal').TransformedText}
     */
    static createTransformedText(text, conditions, trace) {
        return {text, conditions, trace};
    }

    /**
     * If `currentConditions` is `0`, then `nextConditions` is ignored and `true` is returned.
     * Otherwise, there must be at least one shared condition between `currentConditions` and `nextConditions`.
     * @param {number} currentConditions
     * @param {number} nextConditions
     * @returns {boolean}
     */
    static conditionsMatch(currentConditions, nextConditions) {
        return currentConditions === 0 || (currentConditions & nextConditions) !== 0;
    }

    /**
     * @param {import('language-transformer').ConditionMapEntries} conditions
     * @param {number} nextFlagIndex
     * @returns {{conditionFlagsMap: Map<string, number>, nextFlagIndex: number}}
     * @throws {Error}
     */
    _getConditionFlagsMap(conditions, nextFlagIndex) {
        /** @type {Map<string, number>} */
        const conditionFlagsMap = new Map();
        /** @type {import('language-transformer').ConditionMapEntries} */
        let targets = conditions;
        while (targets.length > 0) {
            const nextTargets = [];
            for (const target of targets) {
                const [type, condition] = target;
                const {subConditions} = condition;
                let flags = 0;
                if (typeof subConditions === 'undefined') {
                    if (nextFlagIndex >= 32) {
                        // Flags greater than or equal to 32 don't work because JavaScript only supports up to 32-bit integer operations
                        throw new Error('Maximum number of conditions was exceeded');
                    }
                    flags = 1 << nextFlagIndex;
                    ++nextFlagIndex;
                } else {
                    const multiFlags = this._getConditionFlagsStrict(conditionFlagsMap, subConditions);
                    if (multiFlags === null) {
                        nextTargets.push(target);
                        continue;
                    } else {
                        flags = multiFlags;
                    }
                }
                conditionFlagsMap.set(type, flags);
            }
            if (nextTargets.length === targets.length) {
                // Cycle in subRule declaration
                throw new Error('Maximum number of conditions was exceeded');
            }
            targets = nextTargets;
        }
        return {conditionFlagsMap, nextFlagIndex};
    }

    /**
     * @param {Map<string, number>} conditionFlagsMap
     * @param {string[]} conditionTypes
     * @returns {?number}
     */
    _getConditionFlagsStrict(conditionFlagsMap, conditionTypes) {
        let flags = 0;
        for (const conditionType of conditionTypes) {
            const flags2 = conditionFlagsMap.get(conditionType);
            if (typeof flags2 === 'undefined') {
                return null;
            }
            flags |= flags2;
        }
        return flags;
    }

    /**
     * @param {Map<string, number>} conditionFlagsMap
     * @param {string[]} conditionTypes
     * @returns {number}
     */
    _getConditionFlags(conditionFlagsMap, conditionTypes) {
        let flags = 0;
        for (const conditionType of conditionTypes) {
            let flags2 = conditionFlagsMap.get(conditionType);
            if (typeof flags2 === 'undefined') {
                flags2 = 0;
            }
            flags |= flags2;
        }
        return flags;
    }

    /**
     * @param {import('language-transformer-internal').Trace} trace
     * @param {import('language-transformer-internal').TraceFrame} newFrame
     * @returns {import('language-transformer-internal').Trace}
     */
    _extendTrace(trace, newFrame) {
        const newTrace = [newFrame];
        for (const {transform, ruleIndex, text} of trace) {
            newTrace.push({transform, ruleIndex, text});
        }
        return newTrace;
    }
}
