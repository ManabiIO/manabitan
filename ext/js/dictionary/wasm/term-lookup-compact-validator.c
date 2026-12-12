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
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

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

static int all_u16_equal(const uint16_t *values, unsigned count, uint16_t value) {
#ifdef __wasm_simd128__
    const v128_t target = wasm_u16x8_splat(value);
    while (count >= 8) {
        const v128_t chunk = wasm_v128_load(values);
        if (!wasm_i16x8_all_true(wasm_i16x8_eq(chunk, target))) {
            return 0;
        }
        values += 8;
        count -= 8;
    }
#endif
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

static unsigned count_u16_not_missing(const uint16_t *values, unsigned count) {
    unsigned found = 0;
    unsigned i = 0;
#ifdef __wasm_simd128__
    const v128_t missing = wasm_u16x8_splat(MISSING);
    const v128_t ones = wasm_u16x8_splat(1);
    const v128_t zero = wasm_i32x4_splat(0);
    while (i + 8 <= count) {
        // Accumulate up to 65535 per lane safely in chunks of 4096 vectors (32768 elements)
        unsigned chunk_end = i + 32768;
        if (chunk_end > count) { chunk_end = count; }
        v128_t acc = zero;
        for (; i + 8 <= chunk_end; i += 8) {
            const v128_t chunk = wasm_v128_load(values + i);
            const v128_t ne = wasm_i16x8_ne(chunk, missing);
            acc = wasm_i16x8_add(acc, wasm_v128_and(ne, ones));
        }
        const v128_t sum32 = wasm_i32x4_add(
            wasm_u32x4_extend_low_u16x8(acc),
            wasm_u32x4_extend_high_u16x8(acc)
        );
        found += wasm_u32x4_extract_lane(sum32, 0) +
            wasm_u32x4_extract_lane(sum32, 1) +
            wasm_u32x4_extract_lane(sum32, 2) +
            wasm_u32x4_extract_lane(sum32, 3);
    }
#endif
    for (; i < count; ++i) {
        found += values[i] != MISSING;
    }
    return found;
}

#define U16(field) ((const uint16_t *)(uintptr_t)index->field)

int validateCompactIndex(const CompactIndex *index) {
    uint8_t *key_seen = (uint8_t *)(uintptr_t)index->scratch;
    uint8_t *sequence_seen = key_seen + index->key_count;
    uint8_t *row_seen = sequence_seen + index->sequence_count;
    unsigned scratch_size = index->key_count + index->sequence_count + index->row_count;
    unsigned zi = 0;
#ifdef __wasm_simd128__
    const v128_t zvec = wasm_i32x4_splat(0);
    for (; zi + 64 <= scratch_size; zi += 64) {
        wasm_v128_store(key_seen + zi, zvec);
        wasm_v128_store(key_seen + zi + 16, zvec);
        wasm_v128_store(key_seen + zi + 32, zvec);
        wasm_v128_store(key_seen + zi + 48, zvec);
    }
    for (; zi + 16 <= scratch_size; zi += 16) {
        wasm_v128_store(key_seen + zi, zvec);
    }
#endif
    for (; zi < scratch_size; ++zi) {
        key_seen[zi] = 0;
    }

    const int no_reading_postings = index->reading_rows_count == 0;
    const int omitted_readings = no_reading_postings && index->reading_keys == 0 && index->reading_offsets == 0;
    const int uniform_sequence = index->sequence_slots == 0;
    if (uniform_sequence &&
        (index->sequence_count > 1 ||
            (index->sequence_count == 1 && ((const int32_t *)(uintptr_t)index->sequence_keys)[0] < 0))) {
        return 0;
    }
    if (!validate_key_chains(
            U16(key_heads), index->key_slots, U16(key_next), index->key_count, key_seen) ||
        !validate_postings(
            U16(expression_rows), index->row_count, U16(expression_offsets),
            index->key_count, U16(expression_keys), index->row_count, row_seen, 1, 0) ||
        !(omitted_readings ||
            (no_reading_postings ?
                all_u16_equal(U16(reading_offsets), index->key_count + 1, 0) :
                validate_postings(
                    U16(reading_rows), index->reading_rows_count, U16(reading_offsets),
                    index->key_count, U16(reading_keys), index->row_count, row_seen, 2, 0))) ||
        (!uniform_sequence &&
            (!validate_sequence_chains(
                U16(sequence_heads), index->sequence_slots, U16(sequence_next),
                (const int32_t *)(uintptr_t)index->sequence_keys, index->sequence_count, sequence_seen) ||
            !validate_postings(
                U16(sequence_rows), index->sequence_rows_count, U16(sequence_offsets),
                index->sequence_count, U16(sequence_row_keys), index->row_count, row_seen, 3, 1)))) {
        return 0;
    }

    if (no_reading_postings) {
        // The empty posting table is only valid when every row uses the
        // expression as its reading. Verify the entire column incl. its tail
        // unless format v9 omitted the reading columns altogether.
        if (!omitted_readings && !all_u16_equal(U16(reading_keys), index->row_count, MISSING)) {
            return 0;
        }
        return uniform_sequence || count_u16_not_missing(U16(sequence_row_keys), index->row_count) == index->sequence_rows_count;
    }

    const unsigned has_reading = count_u16_not_missing(U16(reading_keys), index->row_count);
    if (has_reading != index->reading_rows_count) {
        return 0;
    }
    return uniform_sequence || count_u16_not_missing(U16(sequence_row_keys), index->row_count) == index->sequence_rows_count;
}

/* The caller supplies aligned little-endian 16-byte stripes in validator scratch.
 * Preserve four independent XXH32 lanes across bounded transfers. The persisted
 * seed, tail and avalanche are shared with the ordinary JS reader. */
void updateTermKeyHashStripes(uint32_t* lanes, const uint32_t* words, uint32_t count) {
    uint32_t a = lanes[0], b = lanes[1], c = lanes[2], d = lanes[3];
    uint32_t i = 0;
    for (; i + 1 < count; i += 2, words += 8) {
        a = __builtin_rotateleft32(a + words[0] * 2246822519u, 13) * 2654435761u;
        b = __builtin_rotateleft32(b + words[1] * 2246822519u, 13) * 2654435761u;
        c = __builtin_rotateleft32(c + words[2] * 2246822519u, 13) * 2654435761u;
        d = __builtin_rotateleft32(d + words[3] * 2246822519u, 13) * 2654435761u;
        a = __builtin_rotateleft32(a + words[4] * 2246822519u, 13) * 2654435761u;
        b = __builtin_rotateleft32(b + words[5] * 2246822519u, 13) * 2654435761u;
        c = __builtin_rotateleft32(c + words[6] * 2246822519u, 13) * 2654435761u;
        d = __builtin_rotateleft32(d + words[7] * 2246822519u, 13) * 2654435761u;
    }
    if (i < count) {
        a = __builtin_rotateleft32(a + words[0] * 2246822519u, 13) * 2654435761u;
        b = __builtin_rotateleft32(b + words[1] * 2246822519u, 13) * 2654435761u;
        c = __builtin_rotateleft32(c + words[2] * 2246822519u, 13) * 2654435761u;
        d = __builtin_rotateleft32(d + words[3] * 2246822519u, 13) * 2654435761u;
    }
    lanes[0] = a; lanes[1] = b; lanes[2] = c; lanes[3] = d;
}

void bloomClear(uint32_t* words, uint32_t word_count) {
    uint32_t i = 0;
#ifdef __wasm_simd128__
    const v128_t z = wasm_i32x4_splat(0);
    for (; i + 16 <= word_count; i += 16) {
        wasm_v128_store(words + i, z);
        wasm_v128_store(words + i + 4, z);
        wasm_v128_store(words + i + 8, z);
        wasm_v128_store(words + i + 12, z);
    }
    for (; i + 4 <= word_count; i += 4) {
        wasm_v128_store(words + i, z);
    }
#endif
    for (; i < word_count; ++i) {
        words[i] = 0;
    }
}

void bloomProbe(
    const uint32_t* words,
    uint32_t word_count,
    const uint32_t* hash1s,
    const uint32_t* hash2s,
    const uint32_t* lengths,
    uint32_t count,
    double* out_totals
) {
    const uint32_t pair_mask = (word_count - 1u) & ~1u;
    uint64_t raw_bytes = 0;
    uint64_t dup_bytes = 0;
    for (uint32_t i = 0; i < count; ++i) {
        const uint32_t length = lengths[i];
        raw_bytes += length;
        const uint32_t first = hash1s[i] ^ (length * 0x9e3779b1u);
        const uint32_t second = hash2s[i] ^ (length * 0x85ebca6bu);
        const uint32_t word_index = (first >> 5) & pair_mask;
        const uint32_t mask0 = (1u << (first & 31u)) | (1u << (second & 31u));
        if ((words[word_index] & mask0) == mask0) {
            const uint32_t mask1 = (1u << ((second >> 5) & 31u)) | (1u << ((second >> 10) & 31u));
            if ((words[word_index + 1u] & mask1) == mask1) {
                dup_bytes += length;
            }
        }
    }
    out_totals[0] = (double)raw_bytes;
    out_totals[1] = (double)dup_bytes;
}

void bloomInsert(
    uint32_t* words,
    uint32_t word_count,
    const uint32_t* hash1s,
    const uint32_t* hash2s,
    const uint32_t* lengths,
    uint32_t count
) {
    const uint32_t pair_mask = (word_count - 1u) & ~1u;
    for (uint32_t i = 0; i < count; ++i) {
        const uint32_t length = lengths[i];
        const uint32_t first = hash1s[i] ^ (length * 0x9e3779b1u);
        const uint32_t second = hash2s[i] ^ (length * 0x85ebca6bu);
        const uint32_t word_index = (first >> 5) & pair_mask;
        words[word_index] |= (1u << (first & 31u)) | (1u << (second & 31u));
        words[word_index + 1u] |= (1u << ((second >> 5) & 31u)) | (1u << ((second >> 10) & 31u));
    }
}

uint32_t lz4Decompress(const uint8_t* src, uint32_t src_len, uint8_t* dst, uint32_t dst_len) {
    const uint8_t* ip = src;
    const uint8_t* const iend = src + src_len;
    uint8_t* op = dst;
    uint8_t* const oend = dst + dst_len;
    while (ip < iend) {
        const uint32_t token = *ip++;
        uint32_t lit_len = token >> 4u;
        if (lit_len == 15u) {
            uint8_t s;
            do {
                if (ip >= iend) { return 0xffffffffu; }
                s = *ip++;
                lit_len += s;
                if (lit_len > (uint32_t)(oend - op)) { return 0xffffffffu; }
            } while (s == 255u);
        }
        if (lit_len > (uint32_t)(iend - ip) || lit_len > (uint32_t)(oend - op)) { return 0xffffffffu; }
        if (lit_len > 0u) {
            __builtin_memcpy(op, ip, lit_len);
            ip += lit_len;
            op += lit_len;
        }
        if (ip >= iend) { break; }
        if ((uint32_t)(iend - ip) < 2u) { return 0xffffffffu; }
        const uint32_t offset = (uint32_t)ip[0] | ((uint32_t)ip[1] << 8u);
        ip += 2u;
        if (offset == 0u || offset > (uint32_t)(op - dst)) { return 0xffffffffu; }
        uint32_t match_len = (token & 0x0fu) + 4u;
        if ((token & 0x0fu) == 15u) {
            uint8_t s;
            do {
                if (ip >= iend) { return 0xffffffffu; }
                s = *ip++;
                match_len += s;
                if (match_len > (uint32_t)(oend - op)) { return 0xffffffffu; }
            } while (s == 255u);
        }
        if (match_len > (uint32_t)(oend - op)) { return 0xffffffffu; }
        const uint8_t* match = op - offset;
        if (offset >= 8u && (uint32_t)(oend - op) >= match_len + 8u) {
            uint8_t* const end = op + match_len;
            while (op < end) {
                __builtin_memcpy(op, match, 8u);
                op += 8u;
                match += 8u;
            }
            op = end;
        } else if (offset >= match_len) {
            __builtin_memcpy(op, match, match_len);
            op += match_len;
        } else {
            for (uint32_t i = 0u; i < match_len; ++i) {
                op[i] = match[i];
            }
            op += match_len;
        }
    }
    return (uint32_t)(op - dst);
}

static inline uint32_t xxh32_load32(const uint8_t* p) {
    uint32_t v;
    __builtin_memcpy(&v, p, sizeof(v));
    return v;
}

static inline uint32_t hash_term_key_bytes(const uint8_t* bytes, uint32_t length) {
    const uint32_t seed = 0x811c9dc5u;
    const uint32_t p1 = 0x9e3779b1u;
    const uint32_t p2 = 0x85ebca77u;
    const uint32_t p3 = 0xc2b2ae3du;
    const uint32_t p4 = 0x27d4eb2fu;
    const uint32_t p5 = 0x165667b1u;
    const uint8_t* p = bytes;
    const uint8_t* const end = bytes + length;
    uint32_t hash;
    if (length >= 16u) {
        const uint8_t* const limit = end - 16u;
        uint32_t v1 = seed + p1 + p2;
        uint32_t v2 = seed + p2;
        uint32_t v3 = seed;
        uint32_t v4 = seed - p1;
        do {
            v1 = __builtin_rotateleft32(v1 + xxh32_load32(p) * p2, 13) * p1; p += 4;
            v2 = __builtin_rotateleft32(v2 + xxh32_load32(p) * p2, 13) * p1; p += 4;
            v3 = __builtin_rotateleft32(v3 + xxh32_load32(p) * p2, 13) * p1; p += 4;
            v4 = __builtin_rotateleft32(v4 + xxh32_load32(p) * p2, 13) * p1; p += 4;
        } while (p <= limit);
        hash = __builtin_rotateleft32(v1, 1) + __builtin_rotateleft32(v2, 7) +
            __builtin_rotateleft32(v3, 12) + __builtin_rotateleft32(v4, 18);
    } else {
        hash = seed + p5;
    }
    hash += length;
    while (p + 4u <= end) {
        hash = __builtin_rotateleft32(hash + xxh32_load32(p) * p3, 17) * p4;
        p += 4;
    }
    while (p < end) {
        hash = __builtin_rotateleft32(hash + ((uint32_t)(*p)) * p5, 11) * p1;
        ++p;
    }
    hash ^= hash >> 15;
    hash *= p2;
    hash ^= hash >> 13;
    hash *= p3;
    hash ^= hash >> 16;
    return hash;
}

typedef struct {
    uint32_t key_bytes;
    uint32_t key_bytes_len;
    uint32_t key_lengths;
    uint32_t key_count;
    uint32_t use_u8_key_lengths;
    uint32_t expression_keys;
    uint32_t row_count;
    uint32_t reading_keys;
    uint32_t reading_rows_count;
    uint32_t no_readings;
    uint32_t sequence_keys;
    uint32_t sequence_count;
    uint32_t sequence_row_keys;
    uint32_t uniform_sequence;
    uint32_t key_offsets;
    uint32_t key_heads;
    uint32_t key_slots;
    uint32_t key_next;
    uint32_t expression_offsets;
    uint32_t expression_rows;
    uint32_t reading_offsets;
    uint32_t reading_rows;
    uint32_t sequence_heads;
    uint32_t sequence_slots;
    uint32_t sequence_next;
    uint32_t sequence_offsets;
    uint32_t sequence_rows;
} BuildDerivedRequest;

_Static_assert(sizeof(BuildDerivedRequest) == 27 * sizeof(uint32_t), "BuildDerivedRequest ABI");

int32_t buildDerivedFromBase(const BuildDerivedRequest* req) {
    const uint32_t key_count = req->key_count;
    const uint32_t row_count = req->row_count;
    const uint32_t key_bytes_len = req->key_bytes_len;
    const uint32_t key_slots = req->key_slots;
    const uint32_t key_slot_mask = key_slots - 1u;
    const uint8_t* const key_bytes = (const uint8_t*)(uintptr_t)req->key_bytes;
    uint32_t* const key_offsets = (uint32_t*)(uintptr_t)req->key_offsets;
    uint16_t* const key_heads = (uint16_t*)(uintptr_t)req->key_heads;
    uint16_t* const key_next = (uint16_t*)(uintptr_t)req->key_next;

    for (uint32_t s = 0u; s < key_slots; ++s) { key_heads[s] = MISSING; }

    uint32_t byte_off = 0u;
    if (req->use_u8_key_lengths) {
        const uint8_t* const lengths = (const uint8_t*)(uintptr_t)req->key_lengths;
        for (uint32_t k = 0u; k < key_count; ++k) {
            const uint32_t len = lengths[k];
            if (len == 0u || len > key_bytes_len - byte_off) { return -1; }
            key_offsets[k] = byte_off;
            const uint32_t slot = hash_term_key_bytes(key_bytes + byte_off, len) & key_slot_mask;
            key_next[k] = key_heads[slot];
            key_heads[slot] = (uint16_t)k;
            byte_off += len;
        }
    } else {
        const uint16_t* const lengths = (const uint16_t*)(uintptr_t)req->key_lengths;
        for (uint32_t k = 0u; k < key_count; ++k) {
            const uint32_t len = lengths[k];
            if (len == 0u || len > key_bytes_len - byte_off) { return -1; }
            key_offsets[k] = byte_off;
            const uint32_t slot = hash_term_key_bytes(key_bytes + byte_off, len) & key_slot_mask;
            key_next[k] = key_heads[slot];
            key_heads[slot] = (uint16_t)k;
            byte_off += len;
        }
    }
    if (byte_off != key_bytes_len) { return -1; }
    key_offsets[key_count] = byte_off;

    const int no_readings = req->no_readings != 0u;
    const int uniform_sequence = req->uniform_sequence != 0u;
    const uint32_t sequence_count = req->sequence_count;
    const int32_t* const sequence_keys = (const int32_t*)(uintptr_t)req->sequence_keys;
    uint16_t* const expression_offsets = (uint16_t*)(uintptr_t)req->expression_offsets;
    uint16_t* const expression_rows = (uint16_t*)(uintptr_t)req->expression_rows;
    uint16_t* const reading_offsets = no_readings ? (uint16_t*)0 : (uint16_t*)(uintptr_t)req->reading_offsets;
    uint16_t* const reading_rows = no_readings ? (uint16_t*)0 : (uint16_t*)(uintptr_t)req->reading_rows;
    uint16_t* const sequence_heads = uniform_sequence ? (uint16_t*)0 : (uint16_t*)(uintptr_t)req->sequence_heads;
    uint16_t* const sequence_next = uniform_sequence ? (uint16_t*)0 : (uint16_t*)(uintptr_t)req->sequence_next;
    uint16_t* const sequence_offsets = uniform_sequence ? (uint16_t*)0 : (uint16_t*)(uintptr_t)req->sequence_offsets;
    uint16_t* const sequence_rows = uniform_sequence ? (uint16_t*)0 : (uint16_t*)(uintptr_t)req->sequence_rows;

    if (uniform_sequence) {
        if (sequence_count > 1u || (sequence_count == 1u && sequence_keys[0] < 0)) { return -1; }
    } else {
        const uint32_t seq_slots = req->sequence_slots;
        const uint32_t seq_slot_mask = seq_slots - 1u;
        for (uint32_t s = 0u; s < seq_slots; ++s) { sequence_heads[s] = MISSING; }
        for (uint32_t k = 0u; k <= sequence_count; ++k) { sequence_offsets[k] = 0u; }
        for (uint32_t k = 0u; k < sequence_count; ++k) {
            const int32_t value = sequence_keys[k];
            if (value < 0) { return -1; }
            const uint32_t slot = hash_sequence((uint32_t)value) & seq_slot_mask;
            for (uint32_t prev = sequence_heads[slot]; prev != MISSING; prev = sequence_next[prev]) {
                if (sequence_keys[prev] == value) { return -1; }
            }
            sequence_next[k] = sequence_heads[slot];
            sequence_heads[slot] = (uint16_t)k;
        }
    }

    for (uint32_t k = 0u; k <= key_count; ++k) { expression_offsets[k] = 0u; }
    if (!no_readings) {
        for (uint32_t k = 0u; k <= key_count; ++k) { reading_offsets[k] = 0u; }
    }

    const uint16_t* const expression_keys = (const uint16_t*)(uintptr_t)req->expression_keys;
    const uint16_t* const reading_keys = no_readings ? (const uint16_t*)0 : (const uint16_t*)(uintptr_t)req->reading_keys;
    const uint16_t* const sequence_row_keys = uniform_sequence ? (const uint16_t*)0 : (const uint16_t*)(uintptr_t)req->sequence_row_keys;
    uint32_t actual_reading_count = 0u;
    uint32_t actual_seq_count = 0u;

    for (uint32_t row = 0u; row < row_count; ++row) {
        const uint32_t ek = expression_keys[row];
        if (ek >= key_count) { return -1; }
        ++expression_offsets[ek + 1u];
        if (!no_readings) {
            const uint32_t rk = reading_keys[row];
            if (rk != MISSING) {
                if (rk >= key_count) { return -1; }
                ++reading_offsets[rk + 1u];
                ++actual_reading_count;
            }
        }
        if (!uniform_sequence) {
            const uint32_t sk = sequence_row_keys[row];
            if (sk != MISSING) {
                if (sk >= sequence_count) { return -1; }
                ++sequence_offsets[sk + 1u];
                ++actual_seq_count;
            }
        }
    }
    if (actual_reading_count != req->reading_rows_count) { return -1; }

    for (uint32_t k = 1u; k <= key_count; ++k) {
        expression_offsets[k] = (uint16_t)(expression_offsets[k] + expression_offsets[k - 1u]);
    }
    if (!no_readings && actual_reading_count > 0u) {
        for (uint32_t k = 1u; k <= key_count; ++k) {
            reading_offsets[k] = (uint16_t)(reading_offsets[k] + reading_offsets[k - 1u]);
        }
    }
    if (!uniform_sequence) {
        for (uint32_t k = 0u; k < sequence_count; ++k) {
            if (sequence_offsets[k + 1u] == 0u) { return -1; }
        }
        for (uint32_t k = 1u; k <= sequence_count; ++k) {
            sequence_offsets[k] = (uint16_t)(sequence_offsets[k] + sequence_offsets[k - 1u]);
        }
    }

    for (uint32_t row = row_count; row > 0u;) {
        --row;
        const uint32_t ek = expression_keys[row];
        expression_rows[--expression_offsets[ek + 1u]] = (uint16_t)row;
        if (!no_readings) {
            const uint32_t rk = reading_keys[row];
            if (rk != MISSING) {
                reading_rows[--reading_offsets[rk + 1u]] = (uint16_t)row;
            }
        }
        if (!uniform_sequence) {
            const uint32_t sk = sequence_row_keys[row];
            if (sk != MISSING) {
                sequence_rows[sequence_offsets[sk]++] = (uint16_t)row;
            }
        }
    }
    // After the reverse fill, expression/reading offsets[k + 1] hold original offsets[k].
    // Sequence postings are forward-filled in newest-first (descending row) order so
    // sequence_offsets[k] now holds the end of bucket k; shift right by one.
    for (uint32_t k = 0u; k < key_count; ++k) { expression_offsets[k] = expression_offsets[k + 1u]; }
    expression_offsets[key_count] = (uint16_t)row_count;
    if (!no_readings && actual_reading_count > 0u) {
        for (uint32_t k = 0u; k < key_count; ++k) { reading_offsets[k] = reading_offsets[k + 1u]; }
        reading_offsets[key_count] = (uint16_t)actual_reading_count;
    }
    if (!uniform_sequence && actual_seq_count > 0u) {
        for (uint32_t k = sequence_count; k > 0u; --k) { sequence_offsets[k] = sequence_offsets[k - 1u]; }
        sequence_offsets[0] = 0u;
    }
    return (int32_t)actual_seq_count;
}

typedef struct {
    uint32_t stored_key_bytes;
    uint32_t stored_key_bytes_len;
    uint32_t key_bytes_out;
    uint32_t key_bytes_len;
    uint32_t use_lz4;
    uint32_t key_lengths;
    uint32_t key_count;
    uint32_t use_u8_key_lengths;
    uint32_t query_bytes;
    uint32_t query_offsets;
    uint32_t query_count;
    uint32_t expression_keys;
    uint32_t reading_keys;
    uint32_t row_count;
    uint32_t reading_rows_count;
    uint32_t no_readings;
    uint32_t sequence_keys;
    uint32_t sequence_count;
    uint32_t sequence_row_keys;
    uint32_t uniform_sequence;
    uint32_t skip_row_validation;
    uint32_t out_key_offsets;
    uint32_t out_matched_keys;
    uint32_t out_matched_qidx;
    uint32_t out_expr_rows;
    uint32_t out_read_rows;
    uint32_t out_counts;
    uint32_t seq_scratch;
} QueryBaseExactRequest;

_Static_assert(sizeof(QueryBaseExactRequest) == 28 * sizeof(uint32_t), "QueryBaseExactRequest ABI");

static inline int bytes_eq(const uint8_t* a, const uint8_t* b, uint32_t len) {
    uint32_t i = 0u;
    while (i + 4u <= len) {
        if (xxh32_load32(a + i) != xxh32_load32(b + i)) { return 0; }
        i += 4u;
    }
    while (i < len) {
        if (a[i] != b[i]) { return 0; }
        ++i;
    }
    return 1;
}

int32_t queryBaseExact(const QueryBaseExactRequest* req) {
    const uint8_t* key_bytes;
    const uint32_t key_bytes_len = req->key_bytes_len;
    if (req->use_lz4) {
        uint8_t* dst = (uint8_t*)(uintptr_t)req->key_bytes_out;
        const uint32_t written = lz4Decompress(
            (const uint8_t*)(uintptr_t)req->stored_key_bytes,
            req->stored_key_bytes_len,
            dst,
            key_bytes_len
        );
        if (written != key_bytes_len) { return 0; }
        key_bytes = dst;
    } else {
        key_bytes = (const uint8_t*)(uintptr_t)req->stored_key_bytes;
    }

    const uint32_t query_count = req->query_count;
    const uint8_t* const query_bytes = (const uint8_t*)(uintptr_t)req->query_bytes;
    const uint32_t* const query_offsets = (const uint32_t*)(uintptr_t)req->query_offsets;
    uint64_t len_mask = 0u;
    uint32_t has_long = 0u;
    for (uint32_t q = 0u; q < query_count; ++q) {
        const uint32_t qlen = query_offsets[q + 1u] - query_offsets[q];
        if (qlen == 0u) { continue; }
        if (qlen < 64u) {
            len_mask |= UINT64_C(1) << qlen;
        } else {
            has_long = 1u;
        }
    }

    const uint32_t key_count = req->key_count;
    uint32_t* const key_offsets = (uint32_t*)(uintptr_t)req->out_key_offsets;
    uint16_t* const matched_keys = (uint16_t*)(uintptr_t)req->out_matched_keys;
    uint16_t* const matched_qidx = (uint16_t*)(uintptr_t)req->out_matched_qidx;
    uint32_t matched_count = 0u;
    uint32_t byte_off = 0u;

    if (query_count == 1u) {
        const uint32_t q0_start = query_offsets[0];
        const uint32_t q0_len = query_offsets[1] - q0_start;
        const uint8_t* const q0_ptr = query_bytes + q0_start;
        const uint8_t q0_first = q0_len > 0u ? q0_ptr[0] : 0u;
        if (req->use_u8_key_lengths) {
            const uint8_t* const lengths = (const uint8_t*)(uintptr_t)req->key_lengths;
            for (uint32_t k = 0u; k < key_count; ++k) {
                const uint32_t len = lengths[k];
                if (len == 0u || len > key_bytes_len - byte_off) { return 0; }
                key_offsets[k] = byte_off;
                if (len == q0_len && key_bytes[byte_off] == q0_first &&
                    bytes_eq(key_bytes + byte_off, q0_ptr, len)) {
                    if (matched_count >= 64u) { return -2; }
                    matched_keys[matched_count] = (uint16_t)k;
                    matched_qidx[matched_count] = 0u;
                    ++matched_count;
                }
                byte_off += len;
            }
        } else {
            const uint16_t* const lengths = (const uint16_t*)(uintptr_t)req->key_lengths;
            for (uint32_t k = 0u; k < key_count; ++k) {
                const uint32_t len = lengths[k];
                if (len == 0u || len > key_bytes_len - byte_off) { return 0; }
                key_offsets[k] = byte_off;
                if (len == q0_len && key_bytes[byte_off] == q0_first &&
                    bytes_eq(key_bytes + byte_off, q0_ptr, len)) {
                    if (matched_count >= 64u) { return -2; }
                    matched_keys[matched_count] = (uint16_t)k;
                    matched_qidx[matched_count] = 0u;
                    ++matched_count;
                }
                byte_off += len;
            }
        }
    } else if (query_count > 1u) {
        if (req->use_u8_key_lengths) {
            const uint8_t* const lengths = (const uint8_t*)(uintptr_t)req->key_lengths;
            for (uint32_t k = 0u; k < key_count; ++k) {
                const uint32_t len = lengths[k];
                if (len == 0u || len > key_bytes_len - byte_off) { return 0; }
                key_offsets[k] = byte_off;
                if ((len < 64u ? ((len_mask >> len) & 1u) : has_long) != 0u) {
                    const uint8_t first = key_bytes[byte_off];
                    for (uint32_t q = 0u; q < query_count; ++q) {
                        const uint32_t qs = query_offsets[q];
                        const uint32_t qlen = query_offsets[q + 1u] - qs;
                        if (qlen == len && query_bytes[qs] == first &&
                            bytes_eq(key_bytes + byte_off, query_bytes + qs, len)) {
                            if (matched_count >= 64u) { return -2; }
                            matched_keys[matched_count] = (uint16_t)k;
                            matched_qidx[matched_count] = (uint16_t)q;
                            ++matched_count;
                            break;
                        }
                    }
                }
                byte_off += len;
            }
        } else {
            const uint16_t* const lengths = (const uint16_t*)(uintptr_t)req->key_lengths;
            for (uint32_t k = 0u; k < key_count; ++k) {
                const uint32_t len = lengths[k];
                if (len == 0u || len > key_bytes_len - byte_off) { return 0; }
                key_offsets[k] = byte_off;
                if ((len < 64u ? ((len_mask >> len) & 1u) : has_long) != 0u) {
                    const uint8_t first = key_bytes[byte_off];
                    for (uint32_t q = 0u; q < query_count; ++q) {
                        const uint32_t qs = query_offsets[q];
                        const uint32_t qlen = query_offsets[q + 1u] - qs;
                        if (qlen == len && query_bytes[qs] == first &&
                            bytes_eq(key_bytes + byte_off, query_bytes + qs, len)) {
                            if (matched_count >= 64u) { return -2; }
                            matched_keys[matched_count] = (uint16_t)k;
                            matched_qidx[matched_count] = (uint16_t)q;
                            ++matched_count;
                            break;
                        }
                    }
                }
                byte_off += len;
            }
        }
    } else {
        if (req->use_u8_key_lengths) {
            const uint8_t* const lengths = (const uint8_t*)(uintptr_t)req->key_lengths;
            for (uint32_t k = 0u; k < key_count; ++k) {
                const uint32_t len = lengths[k];
                if (len == 0u || len > key_bytes_len - byte_off) { return 0; }
                byte_off += len;
            }
        } else {
            const uint16_t* const lengths = (const uint16_t*)(uintptr_t)req->key_lengths;
            for (uint32_t k = 0u; k < key_count; ++k) {
                const uint32_t len = lengths[k];
                if (len == 0u || len > key_bytes_len - byte_off) { return 0; }
                byte_off += len;
            }
        }
    }
    if (byte_off != key_bytes_len) { return 0; }
    key_offsets[key_count] = byte_off;

    const uint32_t row_count = req->row_count;
    const int no_readings = req->no_readings != 0u;
    const int uniform_sequence = req->uniform_sequence != 0u;
    const int skip_validation = req->skip_row_validation != 0u;
    const uint32_t sequence_count = req->sequence_count;
    const int32_t* const sequence_keys = (const int32_t*)(uintptr_t)req->sequence_keys;
    uint8_t* const seq_used = (!uniform_sequence && !skip_validation && sequence_count > 0u) ?
        (uint8_t*)(uintptr_t)req->seq_scratch : (uint8_t*)0;

    if (!skip_validation) {
        if (uniform_sequence) {
            if (sequence_count > 1u || (sequence_count == 1u && sequence_keys[0] < 0)) { return 0; }
        } else if (sequence_count > 0u) {
            // Check nonnegative and unique sequence keys using hash table in seq_scratch.
            uint32_t seq_slots = 1u;
            while (seq_slots < (sequence_count + 3u) / 4u) { seq_slots <<= 1u; }
            for (uint32_t k = 0u; k < sequence_count; ++k) { seq_used[k] = 0u; }
            const uint32_t heads_off = (sequence_count + 3u) & ~3u;
            uint16_t* const seq_heads = (uint16_t*)(seq_used + heads_off);
            uint16_t* const seq_next = seq_heads + seq_slots;
            const uint32_t seq_mask = seq_slots - 1u;
            for (uint32_t s = 0u; s < seq_slots; ++s) { seq_heads[s] = MISSING; }
            for (uint32_t k = 0u; k < sequence_count; ++k) {
                const int32_t value = sequence_keys[k];
                if (value < 0) { return 0; }
                const uint32_t slot = hash_sequence((uint32_t)value) & seq_mask;
                for (uint32_t prev = seq_heads[slot]; prev != MISSING; prev = seq_next[prev]) {
                    if (sequence_keys[prev] == value) { return 0; }
                }
                seq_next[k] = seq_heads[slot];
                seq_heads[slot] = (uint16_t)k;
            }
        }
    }

    uint32_t* const out_counts = (uint32_t*)(uintptr_t)req->out_counts;
    const uint16_t* const expression_keys = (const uint16_t*)(uintptr_t)req->expression_keys;
    const uint16_t* const reading_keys = no_readings ? (const uint16_t*)0 : (const uint16_t*)(uintptr_t)req->reading_keys;
    const uint16_t* const sequence_row_keys = uniform_sequence ? (const uint16_t*)0 : (const uint16_t*)(uintptr_t)req->sequence_row_keys;

    if (matched_count == 0u) {
        if (!skip_validation) {
            uint32_t actual_reading_count = 0u;
            for (uint32_t row = 0u; row < row_count; ++row) {
                if (expression_keys[row] >= key_count) { return 0; }
                if (!no_readings) {
                    const uint32_t rk = reading_keys[row];
                    if (rk != MISSING) {
                        if (rk >= key_count) { return 0; }
                        ++actual_reading_count;
                    }
                }
                if (seq_used != (uint8_t*)0) {
                    const uint32_t sk = sequence_row_keys[row];
                    if (sk != MISSING) {
                        if (sk >= sequence_count) { return 0; }
                        seq_used[sk] = 1u;
                    }
                } else if (!uniform_sequence) {
                    if (sequence_row_keys[row] != MISSING) { return 0; }
                }
            }
            if (!no_readings && actual_reading_count != req->reading_rows_count) { return 0; }
            if (seq_used != (uint8_t*)0) {
                for (uint32_t k = 0u; k < sequence_count; ++k) {
                    if (seq_used[k] == 0u) { return 0; }
                }
            }
        }
        out_counts[0] = 0u;
        out_counts[1] = 0u;
        out_counts[2] = 0u;
        return 1;
    }

    uint32_t* const out_expr_rows = (uint32_t*)(uintptr_t)req->out_expr_rows;
    uint32_t* const out_read_rows = (uint32_t*)(uintptr_t)req->out_read_rows;
    uint32_t expr_matches = 0u;
    uint32_t read_matches = 0u;
    uint32_t actual_reading_count = 0u;

    if (matched_count == 1u && skip_validation) {
        const uint16_t target = matched_keys[0];
        const uint32_t qtag = ((uint32_t)matched_qidx[0]) << 16u;
        uint32_t row = 0u;
#ifdef __wasm_simd128__
        const v128_t tvec = wasm_u16x8_splat(target);
        for (; row + 8u <= row_count; row += 8u) {
            const uint32_t mask = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(wasm_v128_load(expression_keys + row), tvec));
            if (mask != 0u) {
                uint32_t m = mask;
                while (m != 0u) {
                    const uint32_t bit = (uint32_t)__builtin_ctz(m);
                    out_expr_rows[expr_matches++] = qtag | (row + bit);
                    m &= m - 1u;
                }
            }
        }
#endif
        for (; row < row_count; ++row) {
            if (expression_keys[row] == target) {
                out_expr_rows[expr_matches++] = qtag | row;
            }
        }
        if (!no_readings) {
            row = 0u;
#ifdef __wasm_simd128__
            for (; row + 8u <= row_count; row += 8u) {
                const uint32_t mask = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(wasm_v128_load(reading_keys + row), tvec));
                if (mask != 0u) {
                    uint32_t m = mask;
                    while (m != 0u) {
                        const uint32_t bit = (uint32_t)__builtin_ctz(m);
                        out_read_rows[read_matches++] = qtag | (row + bit);
                        m &= m - 1u;
                    }
                }
            }
#endif
            for (; row < row_count; ++row) {
                if (reading_keys[row] == target) {
                    out_read_rows[read_matches++] = qtag | row;
                }
            }
        }
    } else if (matched_count == 1u) {
        const uint32_t target = matched_keys[0];
        const uint32_t qtag = ((uint32_t)matched_qidx[0]) << 16u;
        for (uint32_t row = 0u; row < row_count; ++row) {
            const uint32_t ek = expression_keys[row];
            if (ek >= key_count) { return 0; }
            if (ek == target) { out_expr_rows[expr_matches++] = qtag | row; }
            if (!no_readings) {
                const uint32_t rk = reading_keys[row];
                if (rk != MISSING) {
                    if (rk >= key_count) { return 0; }
                    ++actual_reading_count;
                    if (rk == target) { out_read_rows[read_matches++] = qtag | row; }
                }
            }
            if (seq_used != (uint8_t*)0) {
                const uint32_t sk = sequence_row_keys[row];
                if (sk != MISSING) {
                    if (sk >= sequence_count) { return 0; }
                    seq_used[sk] = 1u;
                }
            } else if (!uniform_sequence) {
                if (sequence_row_keys[row] != MISSING) { return 0; }
            }
        }
    } else {
        uint32_t min_k = matched_keys[0];
        uint32_t max_k = matched_keys[0];
        for (uint32_t m = 1u; m < matched_count; ++m) {
            const uint32_t mk = matched_keys[m];
            if (mk < min_k) { min_k = mk; }
            if (mk > max_k) { max_k = mk; }
        }
        for (uint32_t row = 0u; row < row_count; ++row) {
            const uint32_t ek = expression_keys[row];
            if (!skip_validation && ek >= key_count) { return 0; }
            if (ek >= min_k && ek <= max_k) {
                for (uint32_t m = 0u; m < matched_count; ++m) {
                    if (matched_keys[m] == ek) {
                        out_expr_rows[expr_matches++] = (((uint32_t)matched_qidx[m]) << 16u) | row;
                        break;
                    }
                }
            }
            if (!no_readings) {
                const uint32_t rk = reading_keys[row];
                if (rk != MISSING) {
                    if (!skip_validation) {
                        if (rk >= key_count) { return 0; }
                        ++actual_reading_count;
                    }
                    if (rk >= min_k && rk <= max_k) {
                        for (uint32_t m = 0u; m < matched_count; ++m) {
                            if (matched_keys[m] == rk) {
                                out_read_rows[read_matches++] = (((uint32_t)matched_qidx[m]) << 16u) | row;
                                break;
                            }
                        }
                    }
                }
            }
            if (!skip_validation) {
                if (seq_used != (uint8_t*)0) {
                    const uint32_t sk = sequence_row_keys[row];
                    if (sk != MISSING) {
                        if (sk >= sequence_count) { return 0; }
                        seq_used[sk] = 1u;
                    }
                } else if (!uniform_sequence) {
                    if (sequence_row_keys[row] != MISSING) { return 0; }
                }
            }
        }
    }

    if (!skip_validation) {
        if (!no_readings && actual_reading_count != req->reading_rows_count) { return 0; }
        if (seq_used != (uint8_t*)0) {
            for (uint32_t k = 0u; k < sequence_count; ++k) {
                if (seq_used[k] == 0u) { return 0; }
            }
        }
    }
    out_counts[0] = matched_count;
    out_counts[1] = expr_matches;
    out_counts[2] = read_matches;
    return 1;
}

int32_t decodeBaseColumns(
    const uint8_t* src,
    uint32_t src_len,
    uint8_t* dst,
    uint32_t dst_len,
    uint32_t key_lengths_bytes,
    uint32_t row_count,
    uint32_t no_readings,
    uint32_t uniform_sequence
) {
    const uint32_t col_count = 1u + (no_readings == 0u ? 1u : 0u) + (uniform_sequence == 0u ? 1u : 0u);
    if ((key_lengths_bytes & 1u) != 0u || key_lengths_bytes > dst_len ||
        row_count > (dst_len - key_lengths_bytes) / (2u * col_count)) {
        return 0;
    }
    if (src_len != 0u) {
        const uint32_t written = lz4Decompress(src, src_len, dst, dst_len);
        if (written != dst_len) { return 0; }
    }
    uint32_t cur = key_lengths_bytes;
    uint16_t* const expr = (uint16_t*)(dst + cur);
    for (uint32_t i = 1u; i < row_count; ++i) {
        expr[i] = (uint16_t)(expr[i] + expr[i - 1u]);
    }
    cur += row_count * 2u;
    if (!no_readings) {
        uint16_t* const read = (uint16_t*)(dst + cur);
        uint16_t prev = 0u;
        for (uint32_t i = 0u; i < row_count; ++i) {
            const uint32_t v = read[i];
            if (v != MISSING) {
                uint32_t next = (uint32_t)prev + v;
                if (next >= 65535u) { next -= 65535u; }
                prev = (uint16_t)next;
                read[i] = prev;
            }
        }
        cur += row_count * 2u;
    }
    if (!uniform_sequence) {
        uint16_t* const seq = (uint16_t*)(dst + cur);
        for (uint32_t i = 1u; i < row_count; ++i) {
            seq[i] = (uint16_t)(seq[i] + seq[i - 1u]);
        }
    }
    return 1;
}

typedef struct {
    double content_offset_base;
    uint32_t count;
    uint32_t ref_count;
    uint32_t unique_index_list_ptr;
    uint32_t resolved_offsets_ptr;
    uint32_t resolved_lengths_ptr;
    uint32_t score_list_ptr;
    int32_t uniform_score;
    uint32_t has_uniform_score;
    uint32_t max_packed_cap;
    uint32_t out_ptr;
    uint32_t scratch_ptr;
} EncodePackedOffsetRequest;

_Static_assert(sizeof(EncodePackedOffsetRequest) == 56u, "EncodePackedOffsetRequest ABI");

enum {
    MRF5_MAGIC = 0x3546524du,
    MRF5_HEADER_BYTES = 28u,
    MRF5_FORMAT = 5u,
    MRF5_FLAG_UNIFORM_SCORE_C = 1u,
    MRF5_FLAG_U8_SCORE_KEYS_C = 2u,
    MRF5_FLAG_REF_RUNS_C = 4u,
    MRF5_FLAG_OFFSET_RUNS_C = 8u,
    MRF5_FLAG_U8_LENGTHS_C = 16u,
    MRF5_VALID_FLAGS_C = 31u,
    MRF5_U32_NULL = 0xffffffffu,
    MRF5_MAX_OFFSET_DELTA = 0xfffffffeu,
    MRF5_SCORE_HASH_SIZE = 4096u,
    MRF5_SCORE_HASH_MASK = 4095u,
    MRF5_SCORE_HASH_MAX_LOAD = 2048u,
};

static int32_t mrf5_score_hash_keys[MRF5_SCORE_HASH_SIZE];
static uint16_t mrf5_score_hash_vals[MRF5_SCORE_HASH_SIZE];
static uint16_t mrf5_score_hash_used[MRF5_SCORE_HASH_MAX_LOAD];
static int32_t mrf5_scores_buf[MRF5_SCORE_HASH_MAX_LOAD + 1u];

static inline uint32_t mrf5_align4(uint32_t n) {
    return (n + 3u) & ~3u;
}

static int mrf5_zero_padded(const uint8_t* bytes, uint32_t start, uint32_t end) {
    for (uint32_t i = start; i < end; ++i) {
        if (bytes[i] != 0u) { return 0; }
    }
    return 1;
}

/* Encodes MRF5 offset-run packed record fields bit-identically to JS
 * encodePackedOffsetRecordFieldsFromReferences.
 * Returns: >0 byteLength on success, 0 to fall back to JS, -1 on RangeError. */
int32_t encodePackedOffsetRecordFields(const EncodePackedOffsetRequest* req) {
    const uint32_t count = req->count;
    const uint32_t ref_count = req->ref_count;
    if (count < 512u || ref_count == 0u) { return 0; }
    const double base = req->content_offset_base;
    if (!(base >= 0.0)) { return 0; }

    const uint32_t* const unique_index_list = (const uint32_t*)(uintptr_t)req->unique_index_list_ptr;
    const double* const resolved_offsets = (const double*)(uintptr_t)req->resolved_offsets_ptr;
    const uint32_t* const resolved_lengths = (const uint32_t*)(uintptr_t)req->resolved_lengths_ptr;
    uint8_t* const out = (uint8_t*)(uintptr_t)req->out_ptr;
    uint32_t* const delta_offsets = (uint32_t*)(uintptr_t)req->scratch_ptr;
    uint16_t* const score_keys = (uint16_t*)(delta_offsets + ref_count);

    uint32_t max_len = 0u;
    for (uint32_t u = 0u; u < ref_count; ++u) {
        const uint32_t len = resolved_lengths[u];
        if (len >= 0xffffu) { return 0; }
        if (len > max_len) { max_len = len; }
        const double raw = resolved_offsets[u];
        if (raw < 0.0) {
            delta_offsets[u] = MRF5_U32_NULL;
        } else {
            const double diff = raw - base;
            if (!(diff >= 0.0 && diff <= 4294967294.0)) { return 0; }
            const uint32_t d = (uint32_t)diff;
            if ((double)d != diff) { return 0; }
            delta_offsets[u] = d;
        }
    }

    uint32_t score_count = 1u;
    if (req->has_uniform_score != 0u) {
        mrf5_scores_buf[0] = req->uniform_score;
    } else {
        const int32_t* const score_list = (const int32_t*)(uintptr_t)req->score_list_ptr;
        const int32_t first_score = score_list[0];
        mrf5_scores_buf[0] = first_score;
        uint32_t first_diff = 1u;
        while (first_diff < count && score_list[first_diff] == first_score) { ++first_diff; }
        if (first_diff < count) {
            for (uint32_t i = 0u; i < first_diff; ++i) { score_keys[i] = 0u; }
            uint32_t used_count = 1u;
            const uint32_t first_slot = (((uint32_t)first_score * 0x9e3779b1u) >> 20u) & MRF5_SCORE_HASH_MASK;
            mrf5_score_hash_keys[first_slot] = first_score;
            mrf5_score_hash_vals[first_slot] = 1u;
            mrf5_score_hash_used[0] = (uint16_t)first_slot;
            int32_t last_score = first_score;
            uint16_t last_key = 0u;
            int overflow = 0;
            for (uint32_t i = first_diff; i < count; ++i) {
                const int32_t score = score_list[i];
                if (score == last_score) {
                    score_keys[i] = last_key;
                    continue;
                }
                uint32_t slot = (((uint32_t)score * 0x9e3779b1u) >> 20u) & MRF5_SCORE_HASH_MASK;
                uint16_t key = 0u;
                for (;;) {
                    const uint16_t stored = mrf5_score_hash_vals[slot];
                    if (stored == 0u) {
                        if (used_count >= MRF5_SCORE_HASH_MAX_LOAD) {
                            overflow = 1;
                            break;
                        }
                        key = (uint16_t)score_count;
                        mrf5_scores_buf[score_count++] = score;
                        mrf5_score_hash_keys[slot] = score;
                        mrf5_score_hash_vals[slot] = (uint16_t)(key + 1u);
                        mrf5_score_hash_used[used_count++] = (uint16_t)slot;
                        break;
                    }
                    if (mrf5_score_hash_keys[slot] == score) {
                        key = (uint16_t)(stored - 1u);
                        break;
                    }
                    slot = (slot + 1u) & MRF5_SCORE_HASH_MASK;
                }
                if (overflow) { break; }
                last_score = score;
                last_key = key;
                score_keys[i] = key;
            }
            for (uint32_t u = 0u; u < used_count; ++u) {
                mrf5_score_hash_vals[mrf5_score_hash_used[u]] = 0u;
            }
            if (overflow) { return 0; }
        }
    }

    const uint32_t compact_byte_length = 16u + score_count * 4u + count * 6u;
    if (compact_byte_length >= count * 12u) { return 0; }
    for (uint32_t i = 0u; i < count; ++i) {
        if (unique_index_list[i] >= ref_count) { return -1; }
    }

    const uint32_t max_byte_length = compact_byte_length < req->max_packed_cap ? compact_byte_length : req->max_packed_cap;
    const uint32_t use_u8_lengths = max_len <= 255u ? 1u : 0u;
    const uint32_t uniform_score_flag = score_count == 1u ? 1u : 0u;
    const uint32_t u8_scores = (!uniform_score_flag && score_count <= 256u) ? 1u : 0u;
    const uint32_t lengths_bytes = mrf5_align4(use_u8_lengths ? count : count * 2u);
    const uint32_t score_key_bytes = uniform_score_flag ? 0u : mrf5_align4(u8_scores ? count : count * 2u);
    const uint32_t base_bytes = MRF5_HEADER_BYTES + score_count * 4u + lengths_bytes + score_key_bytes;
    if (max_byte_length <= base_bytes + 1u) { return 0; }
    const uint32_t max_runs = (max_byte_length - 1u - base_bytes) / 8u;
    if (max_runs == 0u) { return 0; }

    uint32_t* const runs_out = (uint32_t*)(out + MRF5_HEADER_BYTES + score_count * 4u);
    uint32_t run_count = 0u;
    uint32_t i = 0u;
    while (i < count) {
        if (run_count >= max_runs) { return 0; }
        const uint32_t start_delta = delta_offsets[unique_index_list[i]];
        uint32_t j = i + 1u;
        uint32_t mode = 0u;
        if (j < count) {
            const uint32_t d1 = delta_offsets[unique_index_list[j]];
            if (d1 == start_delta) {
                ++j;
                while (j < count && delta_offsets[unique_index_list[j]] == start_delta) { ++j; }
            } else if (start_delta != MRF5_U32_NULL && d1 == start_delta + 4u && start_delta <= MRF5_MAX_OFFSET_DELTA - 4u) {
                mode = 1u;
                uint32_t expected = start_delta + 8u;
                ++j;
                while (j < count && expected <= MRF5_MAX_OFFSET_DELTA && delta_offsets[unique_index_list[j]] == expected) {
                    if (expected > MRF5_MAX_OFFSET_DELTA - 4u) { ++j; break; }
                    expected += 4u;
                    ++j;
                }
            }
        }
        const uint32_t run_len = j - i;
        runs_out[run_count * 2u] = start_delta;
        runs_out[run_count * 2u + 1u] = (mode << 31u) | (run_len - 1u);
        ++run_count;
        i = j;
    }

    const uint32_t byte_length = base_bytes + run_count * 8u;
    if (byte_length >= max_byte_length) { return 0; }

    const uint32_t flags =
        MRF5_FLAG_OFFSET_RUNS_C |
        (use_u8_lengths ? MRF5_FLAG_U8_LENGTHS_C : 0u) |
        (uniform_score_flag ? MRF5_FLAG_UNIFORM_SCORE_C : (u8_scores ? MRF5_FLAG_U8_SCORE_KEYS_C : 0u));

    uint32_t* const header = (uint32_t*)out;
    header[0] = MRF5_MAGIC;
    header[1] = count;
    header[2] = score_count;
    header[3] = MRF5_FORMAT;
    header[4] = flags;
    header[5] = 0u;
    header[6] = run_count;

    int32_t* const out_scores = (int32_t*)(out + MRF5_HEADER_BYTES);
    for (uint32_t s = 0u; s < score_count; ++s) { out_scores[s] = mrf5_scores_buf[s]; }

    uint32_t cursor = MRF5_HEADER_BYTES + score_count * 4u + run_count * 8u;
    if (use_u8_lengths) {
        uint8_t* const dst_len = out + cursor;
        for (uint32_t r = 0u; r < count; ++r) {
            dst_len[r] = (uint8_t)resolved_lengths[unique_index_list[r]];
        }
        for (uint32_t p = count; p < lengths_bytes; ++p) { dst_len[p] = 0u; }
    } else {
        uint16_t* const dst_len = (uint16_t*)(out + cursor);
        for (uint32_t r = 0u; r < count; ++r) {
            dst_len[r] = (uint16_t)resolved_lengths[unique_index_list[r]];
        }
        for (uint32_t p = count * 2u; p < lengths_bytes; ++p) { out[cursor + p] = 0u; }
    }
    cursor += lengths_bytes;

    if (!uniform_score_flag) {
        if (u8_scores) {
            uint8_t* const dst_sk = out + cursor;
            for (uint32_t r = 0u; r < count; ++r) { dst_sk[r] = (uint8_t)score_keys[r]; }
            for (uint32_t p = count; p < score_key_bytes; ++p) { dst_sk[p] = 0u; }
        } else {
            uint16_t* const dst_sk = (uint16_t*)(out + cursor);
            for (uint32_t r = 0u; r < count; ++r) { dst_sk[r] = score_keys[r]; }
            for (uint32_t p = count * 2u; p < score_key_bytes; ++p) { out[cursor + p] = 0u; }
        }
    }
    return (int32_t)byte_length;
}

/* Validates an MRF5 packed record-fields buffer and populates run_ends_out[0..run_count-1].
 * Returns 1 on success, 0 on any structural or bounds error. */
int32_t validatePackedRecordFields(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint32_t count,
    uint32_t* run_ends_out
) {
    if (byte_len < MRF5_HEADER_BYTES || count == 0u) { return 0; }
    const uint32_t* const header = (const uint32_t*)bytes;
    const uint32_t magic = header[0];
    const uint32_t h_count = header[1];
    const uint32_t score_count = header[2];
    const uint32_t format = header[3];
    const uint32_t flags = header[4];
    const uint32_t table_count = header[5];
    const uint32_t run_count = header[6];
    if (
        magic != MRF5_MAGIC || h_count != count ||
        score_count == 0u || score_count >= 0xffffu ||
        format != MRF5_FORMAT || (flags & ~MRF5_VALID_FLAGS_C) != 0u
    ) { return 0; }
    const uint32_t uniform_score = (flags & MRF5_FLAG_UNIFORM_SCORE_C) != 0u;
    const uint32_t u8_scores = (flags & MRF5_FLAG_U8_SCORE_KEYS_C) != 0u;
    const uint32_t ref_runs = (flags & MRF5_FLAG_REF_RUNS_C) != 0u;
    const uint32_t offset_runs = (flags & MRF5_FLAG_OFFSET_RUNS_C) != 0u;
    const uint32_t u8_lengths = (flags & MRF5_FLAG_U8_LENGTHS_C) != 0u;
    if (
        (uniform_score && u8_scores) ||
        (uniform_score && score_count != 1u) ||
        (u8_scores && score_count > 256u) ||
        ref_runs == offset_runs ||
        (u8_lengths && !offset_runs) ||
        (ref_runs && (table_count == 0u || table_count >= 0xffffu)) ||
        (!ref_runs && table_count != 0u) ||
        run_count == 0u || run_count > count
    ) { return 0; }

    const uint64_t body_bytes = ref_runs ?
        ((uint64_t)table_count * 4ull + (uint64_t)mrf5_align4(table_count * 2u) + (uint64_t)run_count * 4ull) :
        ((uint64_t)run_count * 8ull + (uint64_t)mrf5_align4(u8_lengths ? count : count * 2u));
    const uint64_t score_key_bytes = uniform_score ? 0ull : (uint64_t)mrf5_align4(u8_scores ? count : count * 2u);
    const uint64_t expected_len = (uint64_t)MRF5_HEADER_BYTES + (uint64_t)score_count * 4ull + body_bytes + score_key_bytes;
    if (expected_len != (uint64_t)byte_len) { return 0; }

    uint32_t cursor = MRF5_HEADER_BYTES + score_count * 4u;
    uint32_t row_cursor = 0u;
    if (ref_runs) {
        cursor += table_count * 4u;
        const uint32_t padded_lengths = mrf5_align4(table_count * 2u);
        if (!mrf5_zero_padded(bytes, cursor + table_count * 2u, cursor + padded_lengths)) { return 0; }
        cursor += padded_lengths;
        const uint32_t* const runs = (const uint32_t*)(bytes + cursor);
        cursor += run_count * 4u;
        for (uint32_t r = 0u; r < run_count; ++r) {
            const uint32_t packed = runs[r];
            const uint32_t start_ref = packed & 0xffffu;
            const uint32_t mode = (packed >> 16u) & 1u;
            const uint32_t run_len = (packed >> 17u) + 1u;
            if (start_ref >= table_count || (mode != 0u && start_ref + run_len - 1u >= table_count)) { return 0; }
            row_cursor += run_len;
            if (row_cursor > count) { return 0; }
            run_ends_out[r] = row_cursor;
        }
    } else {
        const uint32_t* const runs = (const uint32_t*)(bytes + cursor);
        cursor += run_count * 8u;
        for (uint32_t r = 0u; r < run_count; ++r) {
            const uint32_t start_delta = runs[r * 2u];
            const uint32_t meta = runs[r * 2u + 1u];
            const uint32_t mode = (meta >> 31u) & 1u;
            const uint32_t run_len = (meta & 0x7fffffffu) + 1u;
            if (mode != 0u && (start_delta == MRF5_U32_NULL || run_len - 1u > (MRF5_MAX_OFFSET_DELTA - start_delta) / 4u)) { return 0; }
            if (run_len > count - row_cursor) { return 0; }
            row_cursor += run_len;
            run_ends_out[r] = row_cursor;
        }
        const uint32_t raw_len_bytes = u8_lengths ? count : count * 2u;
        const uint32_t padded_len_bytes = mrf5_align4(raw_len_bytes);
        if (!mrf5_zero_padded(bytes, cursor + raw_len_bytes, cursor + padded_len_bytes)) { return 0; }
        cursor += padded_len_bytes;
    }
    if (row_cursor != count) { return 0; }

    if (!uniform_score) {
        if (u8_scores) {
            const uint8_t* const sk = bytes + cursor;
            const uint32_t padded = mrf5_align4(count);
            if (!mrf5_zero_padded(bytes, cursor + count, cursor + padded)) { return 0; }
            if (score_count < 256u) {
                for (uint32_t i = 0u; i < count; ++i) {
                    if (sk[i] >= score_count) { return 0; }
                }
            }
        } else {
            const uint16_t* const sk = (const uint16_t*)(bytes + cursor);
            const uint32_t padded = mrf5_align4(count * 2u);
            if (!mrf5_zero_padded(bytes, cursor + count * 2u, cursor + padded)) { return 0; }
            for (uint32_t i = 0u; i < count; ++i) {
                if (sk[i] >= score_count) { return 0; }
            }
        }
    }
    return 1;
}
