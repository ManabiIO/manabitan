/* SPDX-License-Identifier: GPL-3.0-or-later */
/* eslint @stylistic/semi: ["error", "never"] */
/* global Worker */
// Six balanced ABC blocks. A/C use the same baseline, B uses the candidate.
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {mkdir, readFile, readdir, writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {extname, join, resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {chromium} from 'playwright'

const smoke = process.argv[6] === '--smoke'
assert.equal(process.argv.length, smoke ? 7 : 6, 'Usage: node replay.mjs BASELINE_CHECKOUT CANDIDATE_CHECKOUT JMDICT_MBTI OUTPUT_DIRECTORY [--smoke]')
const [baseline, candidate, fixture, output] = process.argv.slice(2, 6).map((path) => resolve(path))
const roots = {baseline, candidate}
const workerPath = fileURLToPath(new URL('worker.mjs', import.meta.url))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fixtureBytes = await readFile(fixture)
const workerBytes = await readFile(workerPath)
const replayPath = fileURLToPath(import.meta.url)
const harnessBefore = {workerSha256: sha256(workerBytes), replaySha256: sha256(await readFile(replayPath))}
await mkdir(output)

async function fingerprint(root) {
    const files = []
    async function walk(path) {
        for (const entry of await readdir(join(root, path), {withFileTypes: true})) {
            const name = `${path}/${entry.name}`
            if (entry.isDirectory()) {
                await walk(name)
            } else if (entry.isFile()) {
                files.push(name)
            }
        }
    }
    await walk('ext/js')
    await walk('ext/lib')
    const hash = createHash('sha256')
    for (const name of files.sort()) { hash.update(name + '\0' + sha256(await readFile(join(root, name))) + '\n') }
    return {files: files.length, sha256: hash.digest('hex'), storeSha256: sha256(await readFile(join(root, 'ext/js/dictionary/term-record-opfs-store.js')))}
}
const before = {baseline: await fingerprint(baseline), candidate: await fingerprint(candidate)}
const server = createServer((request, response) => {
    try {
        const pathname = new URL(request.url, 'http://localhost').pathname
        const parts = pathname.split('/')
        let filename
        if (pathname === '/') {
            response.writeHead(200, {'Content-Type': 'text/html', 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp'})
            response.end('<!doctype html><meta charset="utf-8"><title>Route component</title>')
            return
        } else if (pathname === '/fixture' || pathname === '/runner-worker.js') {
            response.writeHead(200, {'Content-Type': pathname === '/fixture' ? 'application/octet-stream' : 'text/javascript',
                'Cache-Control': 'no-store',
                'Cross-Origin-Embedder-Policy': 'require-corp'})
            response.end(pathname === '/fixture' ? fixtureBytes : workerBytes)
            return
        } else if (Object.hasOwn(roots, parts[1])) {
            const root = roots[parts[1]]
            filename = resolve(root, parts.slice(2).join('/'))
            if (!filename.startsWith(root + '/ext/')) { throw new Error('Invalid path') }
        } else { throw new Error('Unknown path') }
        const extension = extname(filename)
        const type = ['.js', '.mjs'].includes(extension) ? 'text/javascript' : (extension === '.wasm' ? 'application/wasm' : 'application/octet-stream')
        response.writeHead(200, {'Content-Type': type, 'Cache-Control': 'no-store', 'Cross-Origin-Embedder-Policy': 'require-corp'})
        const stream = createReadStream(filename)
        stream.on('error', () => response.destroy())
        stream.pipe(response)
    } catch (error) { response.writeHead(404); response.end(String(error)) }
})
await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve) })
const base = `http://127.0.0.1:${server.address().port}`
const observations = []
let browser
try {
    browser = await chromium.launch({headless: true})
    const orders = smoke ? ['ABC'] : ['ABC', 'BCA', 'CAB', 'CBA', 'ACB', 'BAC']
    for (let block = 0; block < orders.length; ++block) {
        for (const arm of orders[block]) {
            const context = await browser.newContext()
            try {
                const page = await context.newPage()
                await page.goto(base)
                const result = await page.evaluate((arm) => new Promise((resolve, reject) => {
                    const worker = new Worker(`/runner-worker.js?arm=${arm}`, {type: 'module'})
                    worker.onmessage = ({data}) => {
                        worker.terminate()
                        resolve(data)
                    }
                    worker.onerror = (error) => {
                        worker.terminate()
                        reject(new Error(error.message))
                    }
                }), arm)
                assert.equal(result.ok, true, result.stack)
                assert.equal(result.crossOriginIsolated, true)
                assert.equal(result.adoptedBytes > 0, arm === 'B')
                const observation = {block, ...result}
                observations.push(observation)
                await writeFile(join(output, `${block}-${arm}.json`), JSON.stringify(observation, null, 2) + '\n')
                console.log(JSON.stringify({block, arm, ms: result.elapsedMs, copiedBytes: result.copiedBytes, adoptedBytes: result.adoptedBytes}))
            } finally { await context.close() }
        }
    }
    const after = {baseline: await fingerprint(baseline), candidate: await fingerprint(candidate)}
    assert.deepEqual(after, before, 'Runtime inputs changed during the cohort')
    const harnessAfter = {workerSha256: sha256(await readFile(workerPath)), replaySha256: sha256(await readFile(replayPath))}
    assert.deepEqual(harnessAfter, harnessBefore, 'Harness inputs changed during the cohort')
    const matchedSavingsMs = orders.flatMap((_, block) => {
        const values = Object.fromEntries(observations.filter((r) => r.block === block).map((r) => [r.arm, r.elapsedMs]))
        return [{block, control: 'A', savingsMs: values.A - values.B}, {block, control: 'C', savingsMs: values.C - values.B}]
    })
    await writeFile(join(output, 'summary.json'), JSON.stringify({
        purpose: smoke ? 'Functional smoke; timings are not qualification evidence' : 'Fixed component cohort',
        node: process.version,
        browser: browser.version(),
        orders,
        fixtureSha256: sha256(fixtureBytes),
        fixtureBodySha256: sha256(fixtureBytes.subarray(40)),
        harnessBefore,
        harnessAfter,
        before,
        after,
        observations,
        matchedSavingsMs,
    }, null, 2) + '\n')
} finally {
    await browser?.close()
    await new Promise((resolve) => { server.close(resolve) })
}
