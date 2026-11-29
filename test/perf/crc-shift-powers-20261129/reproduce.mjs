#!/usr/bin/env node
/* Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
/* eslint @stylistic/semi: ["error", "never"] */

import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {access, mkdir, readFile, writeFile} from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {parseArgs} from 'node:util'

const directory = fileURLToPath(new URL('./', import.meta.url))
const repository = fileURLToPath(new URL('../../../', import.meta.url))
const {values} = parseArgs({options: {
    'baseline-root': {type: 'string'},
    'candidate-root': {type: 'string', default: repository},
    'cache-dir': {type: 'string'},
    'out': {type: 'string'},
    'phase': {type: 'string', default: 'all'},
    'prepare-only': {type: 'boolean', default: false},
}})
assert(values['baseline-root'], 'Provide --baseline-root with the pinned develop checkout')
assert(values['cache-dir'], 'Provide --cache-dir containing the three locked ZIP files')
assert(values.out, 'Provide --out with a new directory')
assert(['all', 'forward', 'reverse', 'ordinary', 'parity', 'pilot'].includes(values.phase))
const baseline = path.resolve(values['baseline-root'])
const candidate = path.resolve(values['candidate-root'])
const cache = path.resolve(values['cache-dir'])
const output = path.resolve(values.out)
const index = JSON.parse(await readFile(path.join(directory, 'evidence-index.json'), 'utf8'))

/**
 * @param {Uint8Array | string} bytes
 * @returns {string}
 */
function sha256(bytes) {
    return createHash('sha256').update(bytes).digest('hex')
}

const archive = path.join(directory, index.archive)
assert.equal(sha256(await readFile(archive)), index.archiveSha256, 'Evidence archive changed')
const summary = JSON.parse(await readFile(path.join(directory, 'summary.json'), 'utf8'))
for (const [label, sourceRoot] of [['baseline', baseline], ['candidate', candidate]]) {
    const manifest = JSON.parse(await readFile(path.join(sourceRoot, 'dev/data/dictionary-wasm/manifest.json'), 'utf8'))
    assert.equal(manifest.sourceDigest, summary[`${label}SourceDigest`], `${label}: native source identity changed`)
    for (const relative of ['dev/data/dictionary-wasm/term-bank-parser.wasm', 'ext/lib/term-bank-parser.wasm']) {
        assert.equal(sha256(await readFile(path.join(sourceRoot, relative))), summary[`${label}WasmSha256`], `${label}: ${relative} changed`)
    }
}
await mkdir(path.dirname(output), {recursive: true})
await mkdir(output) // Refuse to overwrite a previous run or an unrelated directory.
execFileSync('tar', ['-xzf', archive, '-C', output], {stdio: 'inherit'})
for (const [relative, identity] of Object.entries(index.files)) {
    const bytes = await readFile(path.join(output, relative))
    assert.equal(bytes.length, identity.bytes, relative)
    assert.equal(sha256(bytes), identity.sha256, relative)
}

const modifications = []
/**
 * Replace only one complete path-configuration line. Measured originals remain
 * unchanged inside the archive; record the generated runner identities below.
 * @param {string} relative
 * @param {string} prefix
 * @param {string} value
 */
async function configure(relative, prefix, value) {
    const filename = path.join(output, relative)
    const before = await readFile(filename, 'utf8')
    const matches = before.split('\n').filter((line) => line.startsWith(prefix))
    assert.equal(matches.length, 1, `${relative}: expected one ${prefix} declaration`)
    const after = before.replace(matches[0], () => `${prefix}${JSON.stringify(value)}`)
    await writeFile(filename, after)
    modifications.push({relative, prefix, beforeSha256: sha256(before), afterSha256: sha256(after)})
}

for (const relative of [
    'crc/compressed-audit/common.mjs',
    'crc/compressed-audit/common-measured-crc-replay.mjs',
    'parity/compressed-audit/common.mjs',
]) {
    await configure(relative, 'export const cache = ', cache)
}
await configure('parity/compressed-audit/parser-parity.mjs', 'const baselineRoot = ', baseline)
await configure('parity/compressed-audit/parser-parity.mjs', 'const candidateRoot = ', candidate)
await writeFile(path.join(output, 'portable-provenance.json'), `${JSON.stringify({
    archiveSha256: index.archiveSha256,
    baseline,
    candidate,
    cache,
    configurationOnlyChanges: modifications,
}, null, 2)}\n`)

const results = path.join(output, 'results')
await mkdir(results)
/**
 * @param {string} relative
 * @param {string[]} args
 */
function run(relative, args) {
    execFileSync(process.execPath, [path.join(output, relative), ...args], {
        env: {...process.env, SOURCE_ROOT: baseline}, stdio: 'inherit',
    })
}

if (!values['prepare-only']) {
    const phases = values.phase === 'all' ? ['forward', 'reverse', 'ordinary', 'parity'] : [values.phase]
    for (const phase of phases) {
        switch (phase) {
            case 'forward':
            case 'reverse': {
                run('crc/native-evidence/replay-crc-full.mjs', [
                    '--candidate', candidate, '--out', path.join(results, `${phase}.json`), '--order', phase,
                ])

                break
            }
            case 'ordinary': {
                const generated = path.join(results, 'forward.json')
                const reference = await access(generated).then(() => generated, () => path.join(output, 'reports/forward.json'))
                run('crc/native-evidence/ordinary-crc-control.mjs', [
                    '--candidate', candidate, '--reference', reference, '--out', path.join(results, 'ordinary.json'),
                ])

                break
            }
            case 'parity': {
                run('parity/compressed-audit/parser-parity.mjs', [path.join(results, 'parity')])

                break
            }
            default: {
                const captures = path.join(results, 'pilot-captures')
                run('crc/compressed-audit/capture-verifier.mjs', [captures])
                const expected = JSON.parse(await readFile(path.join(output, 'reports/pilot-capture-manifest.json'), 'utf8'))
                const actual = JSON.parse(await readFile(path.join(captures, 'manifest.json'), 'utf8'))
                assert.deepEqual(
                    actual.groups.map(({index: group, sha256: hash}) => [group, hash]),
                    expected.groups.map(({index: group, sha256: hash}) => [group, hash]),
                )
                run('crc/native-evidence/replay-crc.mjs', [
                    '--baseline',
                    baseline,
                    '--candidate',
                    candidate,
                    '--captures',
                    captures,
                    '--out',
                    path.join(results, 'pilot.json'),
                ])
            }
        }
    }
}
console.log(`Evidence ${values['prepare-only'] ? 'prepared' : 'replayed'} in ${output}`)
