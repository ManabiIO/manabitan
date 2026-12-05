/*
 * Copyright (C) 2026 Manabitan authors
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

#include <stdint.h>

enum { MISSING = UINT16_MAX };

typedef struct {
    uint32_t key_heads, key_slots, key_next, key_count;
    uint32_t expression_rows, expression_offsets, expression_keys, row_count;
    uint32_t reading_rows, reading_offsets, reading_keys, reading_rows_count;
    uint32_t sequence_heads, sequence_slots, sequence_next, sequence_keys, sequence_count;
    uint32_t sequence_rows, sequence_offsets, sequence_row_keys, sequence_rows_count;
    uint32_t scratch;
} CompactIndex;

_Static_assert(sizeof(CompactIndex) == 22 * sizeof(uint32_t), "CompactIndex ABI");

static uint32_t hash_sequence(uint32_t value) {
    uint32_t hash = 0x811c9dc5;
    for (unsigned shift = 0; shift < 32; shift += 8) {
        hash = (hash ^ ((value >> shift) & 255)) * 0x01000193u;
    }
    return hash;
}

static int validate_key_chains(const uint16_t *heads, unsigned slot_count,
        const uint16_t *next, unsigned key_count, uint8_t *seen) {
    unsigned found = 0;
    for (unsigned slot = 0; slot < slot_count; ++slot) {
        for (unsigned key = heads[slot]; key != MISSING; key = next[key]) {
            if (key >= key_count || seen[key] != 0) {
                return 0;
            }
            seen[key] = 1;
            ++found;
        }
    }
    return found == key_count;
}

static int validate_sequence_chains(const uint16_t *heads, unsigned slot_count,
        const uint16_t *next, const int32_t *keys, unsigned key_count, uint8_t *seen) {
    unsigned found = 0;
    for (unsigned slot = 0; slot < slot_count; ++slot) {
        for (unsigned key = heads[slot]; key != MISSING; key = next[key]) {
            if (key >= key_count || seen[key] != 0) {
                return 0;
            }
            int32_t value = keys[key];
            if (value < 0 || (hash_sequence((uint32_t)value) & (slot_count - 1)) != slot) {
                return 0;
            }
            for (unsigned previous = heads[slot]; previous != key; previous = next[previous]) {
                if (keys[previous] == value) {
                    return 0;
                }
            }
            seen[key] = 1;
            ++found;
        }
    }
    return found == key_count;
}

static int validate_postings(const uint16_t *rows, unsigned postings_count,
        const uint16_t *offsets, unsigned key_count, const uint16_t *row_keys,
        unsigned row_count, uint8_t *seen, uint8_t marker, int require_non_empty) {
    if (offsets[0] != 0 || offsets[key_count] != postings_count) {
        return 0;
    }
    unsigned start = 0;
    for (unsigned key = 0; key < key_count; ++key) {
        unsigned stop = offsets[key + 1];
        if (stop < start || stop > postings_count || (require_non_empty && stop == start)) {
            return 0;
        }
        for (unsigned i = start; i < stop; ++i) {
            unsigned row = rows[i];
            if (row >= row_count || row_keys[row] != key || seen[row] == marker) {
                return 0;
            }
            seen[row] = marker;
        }
        start = stop;
    }
    return 1;
}

// Compare four uint16_t slots at a time without requiring eight-byte alignment.
static int all_u16_equal(const uint16_t *values, unsigned count, uint16_t value) {
    const uint64_t repeated = UINT64_C(0x0001000100010001) * value;
    while (count >= 4) {
        uint64_t word;
        __builtin_memcpy(&word, values, sizeof(word));
        if (word != repeated) {
            return 0;
        }
        values += 4;
        count -= 4;
    }
    for (unsigned i = 0; i < count; ++i) {
        if (values[i] != value) {
            return 0;
        }
    }
    return 1;
}

#define U16(field) ((const uint16_t *)(uintptr_t)index->field)

int validateCompactIndex(const CompactIndex *index) {
    uint8_t *key_seen = (uint8_t *)(uintptr_t)index->scratch;
    uint8_t *sequence_seen = key_seen + index->key_count;
    uint8_t *row_seen = sequence_seen + index->sequence_count;
    unsigned scratch_size = index->key_count + index->sequence_count + index->row_count;
    for (unsigned i = 0; i < scratch_size; ++i) {
        key_seen[i] = 0;
    }

    const int no_reading_postings = index->reading_rows_count == 0;
    if (!validate_key_chains(
            U16(key_heads), index->key_slots, U16(key_next), index->key_count, key_seen) ||
        !validate_postings(
            U16(expression_rows), index->row_count, U16(expression_offsets),
            index->key_count, U16(expression_keys), index->row_count, row_seen, 1, 0) ||
        !(no_reading_postings ?
            all_u16_equal(U16(reading_offsets), index->key_count + 1, 0) :
            validate_postings(
                U16(reading_rows), index->reading_rows_count, U16(reading_offsets),
                index->key_count, U16(reading_keys), index->row_count, row_seen, 2, 0)) ||
        !validate_sequence_chains(
            U16(sequence_heads), index->sequence_slots, U16(sequence_next),
            (const int32_t *)(uintptr_t)index->sequence_keys, index->sequence_count, sequence_seen) ||
        !validate_postings(
            U16(sequence_rows), index->sequence_rows_count, U16(sequence_offsets),
            index->sequence_count, U16(sequence_row_keys), index->row_count, row_seen, 3, 1)) {
        return 0;
    }

    if (no_reading_postings) {
        // The empty posting table is only valid when every row uses the
        // expression as its reading. Verify the entire column incl. its tail.
        if (!all_u16_equal(U16(reading_keys), index->row_count, MISSING)) {
            return 0;
        }
        const uint16_t *sequence_keys = U16(sequence_row_keys);
        unsigned has_sequence = 0;
        for (unsigned row = 0; row < index->row_count; ++row) {
            has_sequence += sequence_keys[row] != MISSING;
        }
        return has_sequence == index->sequence_rows_count;
    }

    unsigned has_reading = 0;
    unsigned has_sequence = 0;
    const uint16_t *reading_keys = U16(reading_keys);
    const uint16_t *sequence_keys = U16(sequence_row_keys);
    for (unsigned row = 0; row < index->row_count; ++row) {
        has_reading += reading_keys[row] != MISSING;
        has_sequence += sequence_keys[row] != MISSING;
    }
    return has_reading == index->reading_rows_count && has_sequence == index->sequence_rows_count;
}

/* The caller supplies aligned little-endian 16-byte stripes in validator scratch.
 * Preserve four independent XXH32 lanes across bounded transfers. The persisted
 * seed, tail and avalanche are shared with the ordinary JS reader. */
void updateTermKeyHashStripes(uint32_t* lanes, const uint32_t* words, uint32_t count) {
    uint32_t a = lanes[0], b = lanes[1], c = lanes[2], d = lanes[3];
    for (uint32_t i = 0; i < count; ++i, words += 4) {
        a = __builtin_rotateleft32(a + words[0] * 2246822519u, 13) * 2654435761u;
        b = __builtin_rotateleft32(b + words[1] * 2246822519u, 13) * 2654435761u;
        c = __builtin_rotateleft32(c + words[2] * 2246822519u, 13) * 2654435761u;
        d = __builtin_rotateleft32(d + words[3] * 2246822519u, 13) * 2654435761u;
    }
    lanes[0] = a; lanes[1] = b; lanes[2] = c; lanes[3] = d;
}
