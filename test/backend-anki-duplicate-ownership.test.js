/*
 * Copyright (C) 2026 Manabitan authors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import {afterEach, expect, test, vi} from 'vitest';
import {Backend} from '../ext/js/background/backend.js';
import {AnkiConnect} from '../ext/js/comm/anki-connect.js';
import {INVALID_NOTE_ID} from '../ext/js/data/anki-util.js';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

function createClient() {
    const client = new AnkiConnect();
    client.enabled = true;
    client.server = 'http://localhost:8765';
    return client;
}

function setup(unsupported = false) {
    const client = createClient();
    const backend = /** @type {Backend} */ (Object.assign(Object.create(Backend.prototype), {_anki: client}));
    /** @type {string[]} */
    const actions = [];
    vi.stubGlobal('fetch', vi.fn(async (_url, options) => {
        const {action, params} = /** @type {import('anki').MessageBody} */ (JSON.parse(String(options?.body)));
        actions.push(action);
        let result;
        switch (action) {
            case 'version': result = 6; break;
            case 'canAddNotesWithErrorDetail':
                result = unsupported ? {error: 'unsupported action'} : [{canAdd: false, error: 'cannot create note because it is a duplicate'}];
                break;
            case 'canAddNotes':
            {
                const notes = /** @type {import('anki').Note[]} */ (params.notes);
                result = [notes[0].options.allowDuplicate];
                break;
            }
            case 'modelNamesAndIds': result = {Basic: 11}; break;
            case 'multi': result = [[42]]; break;
            case 'notesInfo': result = [{noteId: 42, modelName: 'Basic', tags: [], fields: {}, cards: [123]}]; break;
            case 'cardsInfo': result = [{cardId: 123, note: 42, flags: 2, queue: 1}]; break;
            case 'guiEditNote': result = {error: 'unsupported action'}; break;
            case 'guiBrowse': result = [123]; break;
            default: throw new Error(`Unexpected Anki action: ${action}`);
        }
        return new Response(JSON.stringify(result));
    }));
    /** @type {import('anki').Note} */
    const note = {
        fields: {Front: '猫'},
        tags: [],
        deckName: 'Japanese',
        modelName: 'Basic',
        options: {allowDuplicate: true, duplicateScope: 'collection', duplicateScopeOptions: {deckName: null, checkChildren: false, checkAllModels: false}},
    };
    const read = () => backend._onApiGetAnkiNoteInfo({notes: [note], fetchAdditionalInfo: true}, {});
    const view = () => backend._onApiViewNotes({noteIds: [42], mode: 'edit', allowFallback: true}, {});
    return {backend, client, actions, read, view};
}

const stale = {data: {code: 'ankiConnectionChanged'}};

// Change the connection after the client's own operation has settled, before
// the backend can issue another request or return IDs to the popup.
test('duplicate classification cannot initiate an ID search on a replacement client', async () => {
    const {backend, actions, read} = setup();
    const partition = backend.partitionAddibleNotes.bind(backend);
    vi.spyOn(backend, 'partitionAddibleNotes').mockImplementationOnce(async (notes) => {
        const result = await partition(notes);
        backend._anki = createClient();
        return result;
    });
    await expect(read()).rejects.toMatchObject(stale);
    expect(actions).toEqual(['version', 'canAddNotesWithErrorDetail']);
    await expect(read()).resolves.toMatchObject([{noteIds: [42], noteInfos: [{cardsInfo: [{cardId: 123}]}]}]);
});

test('duplicate IDs cannot reach notesInfo after changing and restoring the server', async () => {
    const {client, actions, read} = setup();
    const lookup = client.findNoteIds.bind(client);
    vi.spyOn(client, 'findNoteIds').mockImplementationOnce(async (notes) => {
        const result = await lookup(notes);
        client.server = 'http://localhost:8766';
        client.server = 'http://localhost:8765';
        return result;
    });
    await expect(read()).rejects.toMatchObject(stale);
    expect(actions.at(-1)).toBe('multi');
});

test('card IDs from a previous connection cannot be sent with new credentials', async () => {
    const {client, actions, read} = setup();
    const lookup = client.notesInfo.bind(client);
    vi.spyOn(client, 'notesInfo').mockImplementationOnce(async (ids) => {
        const result = await lookup(ids);
        client.apiKey = 'other';
        return result;
    });
    await expect(read()).rejects.toMatchObject(stale);
    expect(actions.at(-1)).toBe('notesInfo');
});

test('metadata cannot be published after the owning connection is disabled', async () => {
    const {client, actions, read} = setup();
    const lookup = client.cardsInfo.bind(client);
    vi.spyOn(client, 'cardsInfo').mockImplementationOnce(async (ids) => {
        const result = await lookup(ids);
        client.enabled = false;
        return result;
    });
    await expect(read()).rejects.toMatchObject(stale);
    expect(actions.at(-1)).toBe('cardsInfo');
});

test('unsupported duplicate and editor actions cannot fall back on another connection', async () => {
    const {client, actions, read, view} = setup(true);
    const classify = client.canAddNotesWithErrorDetail.bind(client);
    vi.spyOn(client, 'canAddNotesWithErrorDetail').mockImplementationOnce(async (notes) => {
        try {
            return await classify(notes);
        } finally {
            client.apiKey = 'changed';
        }
    });
    const edit = client.guiEditNote.bind(client);
    vi.spyOn(client, 'guiEditNote').mockImplementationOnce(async (id) => {
        try {
            await edit(id);
        } finally {
            client.apiKey = 'restored';
        }
    });

    await expect(read()).rejects.toMatchObject(stale);
    await expect(view()).rejects.toMatchObject(stale);
    expect(actions).toEqual(['version', 'canAddNotesWithErrorDetail', 'guiEditNote']);
    await expect(read()).resolves.toMatchObject([{isDuplicate: true, noteIds: [42]}]);
    await expect(view()).resolves.toBe('browse');
});

test('an unresolved duplicate never sends the invalid ID sentinel to Anki', async () => {
    const {client, actions, read} = setup();
    vi.spyOn(client, 'findNoteIds').mockResolvedValue([[]]);
    await expect(read()).resolves.toMatchObject([{isDuplicate: true, noteIds: [INVALID_NOTE_ID], noteInfos: null}]);
    expect(actions).toEqual(['version', 'canAddNotesWithErrorDetail']);
});
