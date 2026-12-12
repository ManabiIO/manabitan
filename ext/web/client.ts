/* SPDX-License-Identifier: GPL-3.0-or-later */
import {API_VERSION, WebRuntimeError, record, type DefaultChoice, type LookupResult, type Operation, type Reply, type Status, type SearchResult} from './protocol.js';
import type {Summary} from '../../types/ext/dictionary-importer';

export interface CallOptions { signal?: AbortSignal, onProgress?: (progress: unknown) => void }
interface Pending {
    operation: Operation;
    deletionTitle?: string;
    timeout: number;
    cancellationRequested: boolean;
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
    progress?: (value: unknown) => void;
}

/**
 * Ensure a caller-supplied non-Error AbortSignal reason never escapes through
 * the dictionary API as a string or arbitrary object.
 * @param signal
 */
function cancellationError(signal?: AbortSignal): Error {
    return signal?.reason instanceof Error ? signal.reason : new DOMException('Cancelled', 'AbortError');
}

/** Origin-local, versioned worker adapter. It never contacts a Manabi server. */
export class ManabiTanWebClient extends EventTarget {
    /**
     *
     */
    static readonly apiVersion = API_VERSION;
    /**
     *
     */
    private readonly worker: Worker;
    /**
     *
     */
    private nextId = 1;
    /**
     *
     */
    private readonly pending = new Map<number, Pending>();
    /**
     *
     */
    private watchdogId: number | null = null;
    private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
    private watchdogGeneration = 0;
    private stopped = false;
    /**
     *
     */
    private closing?: Promise<void>;
    /**
     *
     */
    private opening?: {id: number, promise: Promise<Status>};
    private ready = false;
    constructor() {
        super();
        /**
         *
         */
        this.worker = new Worker(new URL('worker.js', import.meta.url), {type: 'module', name: 'ManabiTan local dictionary'});
        this.worker.addEventListener('message', (event: MessageEvent<unknown>) => {
            const data = event.data;
            if (!record(data) || data.version !== API_VERSION || !Number.isSafeInteger(data.id)) {return;}
            const result = data as unknown as Reply;
            const entry = this.pending.get(result.id);
            if (!entry) {return;}
            if ('progress' in result) {
                // Progress from the active FIFO owner proves that the worker is
                // still making forward progress. Give it another operation
                // deadline without extending queued requests.
                // A cancelled owner must settle or hit its original deadline.
                // Progress from a worker ignoring cancellation is not evidence
                // that the request should be allowed to run indefinitely.
                if (!entry.cancellationRequested && this.watchdogId === result.id) {this.updateWatchdog(true);}
                if (!entry.cancellationRequested) {entry.progress?.(result.progress);}
                return;
            }
            this.pending.delete(result.id);
            entry.cleanup();
            this.updateWatchdog();
            // A mutation can commit before its final status/preferences write
            // fails. Invalidate retained scans on terminal replies, not progress.
            if (entry.operation === 'import' || entry.operation === 'delete' || entry.operation === 'enable') {
                this.dispatchEvent(new CustomEvent('dictionaryinvalidate', {detail: {deletionTitle: entry.deletionTitle}}));
            }
            if (result.error) {
                const error = new WebRuntimeError(result.error.code ?? 'operation_failed', result.error.message);
                error.name = result.error.name;
                entry.reject(error);
            } else {entry.resolve(result.result);}
        });
        this.worker.addEventListener('error', () => this.fail(new WebRuntimeError('worker_failed', 'The local dictionary worker stopped. Retry to recover its journal.')));
        this.worker.addEventListener('messageerror', () => this.fail(new WebRuntimeError('protocol_error', 'The local dictionary worker returned unreadable data.')));
    }

    /**
     *
     * @param error
     */
    private fail(error: Error) {
        this.stopped = true;
        this.worker.terminate();
        if (this.watchdogTimer !== null) {
            clearTimeout(this.watchdogTimer);
            this.watchdogTimer = null;
        }
        this.watchdogId = null;
        for (const entry of this.pending.values()) {
            entry.cleanup();
            entry.reject(error);
        }
        this.pending.clear();
    }

    /**
     * The worker dispatches FIFO. Waiting requests do not own execution time.
     * @param refresh Whether progress restarts the active request deadline.
     */
    private updateWatchdog(refresh = false) {
        const next = this.pending.entries().next().value;
        const id = next?.[0] ?? null;
        if (!refresh && id === this.watchdogId) {return;}
        if (this.watchdogTimer !== null) {
            clearTimeout(this.watchdogTimer);
            this.watchdogTimer = null;
        }
        this.watchdogId = id;
        const generation = ++this.watchdogGeneration;
        if (!next) {return;}
        const entry = next[1];
        this.watchdogTimer = setTimeout(() => {
            // A cleared callback may already be queued. It must not terminate
            // either a successor or the same operation after fresh progress.
            if (this.watchdogId !== id || this.watchdogGeneration !== generation) {return;}
            this.fail(new WebRuntimeError('worker_timeout', 'Dictionary operation timed out. Reopen to recover interrupted work.'));
        }, entry.timeout);
    }

    /**
     *
     * @param operation
     * @param parameters
     * @param options
     * @param waitForCancellation
     */
    private call<T>(operation: Operation, parameters: unknown, options: CallOptions = {}, waitForCancellation = false): Promise<T> {
        if (this.stopped && operation !== 'close') {return Promise.reject(new WebRuntimeError('closed', 'Dictionary runtime is closed'));}
        if (options.signal?.aborted) {return Promise.reject(cancellationError(options.signal));}
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            const onAbort = () => {
                const entry = this.pending.get(id);
                if (entry) {entry.cancellationRequested = true;}
                try {
                    this.worker.postMessage({version: API_VERSION, id, operation: 'cancel'});
                } catch (error) {
                    this.fail(error instanceof Error ? error : new Error(String(error)));
                    return;
                }
                // Import must report whether atomic completion won the race with
                // cancellation; do not promise rollback before its owner settles.
                if (!waitForCancellation) {
                    // Cancelling a caller does not prove the worker has stopped.
                    // Keep its FIFO position and watchdog until its terminal reply.
                    cleanup();
                    reject(cancellationError(options.signal));
                }
            };
            // A failed worker fetch or a stalled decoder must not leave a live
            // storage owner and a permanently pending UI. Termination preserves
            // the journal for the next open and fails every outstanding request.
            let timeout = 30_000;
            switch (operation) {
                case 'import': {
                    timeout = 15 * 60_000;

                    break;
                }
                case 'delete': {
                    timeout = 120_000;

                    break;
                }
                case 'close': {
                    timeout = 60_000;

                    break;
                }
            // No default
            }
            const cleanup = () => {
                options.signal?.removeEventListener('abort', onAbort);
            };
            const deletionTitle = operation === 'delete' && record(parameters) && typeof parameters.title === 'string' ? parameters.title : void 0;
            this.pending.set(id, {operation, deletionTitle, timeout, cancellationRequested: false, resolve: (v) => resolve(v as T), reject, cleanup, progress: options.onProgress});
            this.updateWatchdog();
            options.signal?.addEventListener('abort', onAbort, {once: true});
            try {
                this.worker.postMessage({version: API_VERSION, id, operation, parameters});
            } catch (error) {
                this.pending.delete(id);
                cleanup();
                this.updateWatchdog();
                reject(error);
            }
        });
    }

    /**
     *
     */
    open(): Promise<Status> {
        if (this.stopped) {return Promise.reject(new WebRuntimeError('closed', 'Dictionary runtime is closed'));}
        // Adjacent opens share a request. After any intervening operation
        // queue a fresh snapshot behind it, even during initialization.
        if (this.opening?.id === this.nextId - 1) {return this.opening.promise;}
        const id = this.nextId;
        const initialize = !this.ready && !this.opening;
        const request = initialize ? this.call<Status>('open', {}) : this.status();
        const promise = request.then((status) => {
            this.ready = true;
            return status;
        }, (error: Error) => {
            // A busy worker can retry. During shutdown close owns teardown
            // and must still receive its acknowledgement after an open error.
            if (initialize && !this.stopped && !(error instanceof WebRuntimeError && error.code === 'storage_busy')) {
                this.fail(error);
            }
            throw error;
        }).finally(() => {
            if (this.opening?.id === id) {delete this.opening;}
        });
        this.opening = {id, promise};
        return promise;
    }

    /**
     *
     * @param options
     */
    status(options?: CallOptions) { return this.call<Status>('status', {}, options); }
    /**
     *
     * @param text
     * @param options
     */
    lookup(text: string, options?: CallOptions) { return this.call<LookupResult>('lookup', {text}, options); }
    /**
     * Search-page spelling alternatives; preview payloads never contain full glossaries.
     * @param text
     * @param full
     * @param options
     */
    search(text: string, full = false, options?: CallOptions) { return this.call<SearchResult>('search', {text, full}, options); }
    /**
     *
     * @param archive
     * @param options
     */
    importDictionary(archive: Blob, options?: CallOptions) {
        return this.call<{summary: Summary, warnings: string[], cancelledAfterCommit: boolean, status: Status}>('import', {archive}, options, true);
    }

    /**
     *
     * @param title
     * @param options
     */
    deleteDictionary(title: string, options?: CallOptions) { return this.call<Status>('delete', {title}, options, true); }
    /**
     *
     * @param title
     * @param enabled
     */
    setEnabled(title: string, enabled: boolean) { return this.call<Status>('enable', {title, enabled}); }
    /**
     *
     * @param choice
     * @param title
     */
    setDefault(choice: Exclude<DefaultChoice, 'unasked'>, title?: string) { return this.call<Status>('default', {choice, title}); }
    /**
     *
     * @param dictionary
     * @param path
     * @param options
     */
    media(dictionary: string, path: string, options?: CallOptions) {
        return this.call<{content: ArrayBuffer, mediaType: string} | null>('media', {dictionary, path}, options);
    }

    /** Stops admissions synchronously; drains/recoverably terminates the sole storage owner. */
    close(): Promise<void> {
        if (this.closing) {return this.closing;}
        if (this.stopped) {return Promise.resolve();}
        this.stopped = true;
        this.closing = (async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
                await Promise.race([
                    this.call<null>('close', {}),
                    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new WebRuntimeError('close_timeout', 'Dictionary shutdown timed out; the next open will recover interrupted work.')), 60000); }),
                ]);
            } finally {
                clearTimeout(timer);
                this.fail(new DOMException('Dictionary runtime closed', 'AbortError'));
            }
        })();
        return this.closing;
    }
}

export type {Status, LookupResult, DefaultChoice} from './protocol.js';
