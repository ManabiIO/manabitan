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
        const uint32_t ip_rem = (uint32_t)(iend - ip);
        const uint32_t op_rem = (uint32_t)(oend - op);
        if (lit_len > ip_rem || lit_len > op_rem) { return 0xffffffffu; }
        if (lit_len > 0u) {
            if (lit_len <= 8u && ip_rem >= 8u && op_rem >= 8u) {
                uint64_t v;
                __builtin_memcpy(&v, ip, 8u);
                __builtin_memcpy(op, &v, 8u);
            } else if (lit_len <= 16u && ip_rem >= 16u && op_rem >= 16u) {
#ifdef __wasm_simd128__
                wasm_v128_store(op, wasm_v128_load(ip));
#else
                uint64_t v0, v1;
                __builtin_memcpy(&v0, ip, 8u);
                __builtin_memcpy(&v1, ip + 8u, 8u);
                __builtin_memcpy(op, &v0, 8u);
                __builtin_memcpy(op + 8u, &v1, 8u);
#endif
            } else {
                __builtin_memcpy(op, ip, lit_len);
            }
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
        const uint32_t out_avail = (uint32_t)(oend - op);
        if (match_len > out_avail) { return 0xffffffffu; }
        const uint8_t* match = op - offset;
#ifdef __wasm_simd128__
        if (offset >= 16u && out_avail - match_len >= 16u) {
            uint8_t* const end = op + match_len;
            do {
                wasm_v128_store(op, wasm_v128_load(match));
                op += 16u;
                match += 16u;
            } while (op < end);
            op = end;
        } else
#endif
        if (offset >= 8u && out_avail - match_len >= 8u) {
            uint8_t* const end = op + match_len;
            do {
                uint64_t v;
                __builtin_memcpy(&v, match, 8u);
                __builtin_memcpy(op, &v, 8u);
                op += 8u;
                match += 8u;
            } while (op < end);
            op = end;
        } else if (offset == 1u && out_avail - match_len >= 16u) {
            uint8_t* const end = op + match_len;
#ifdef __wasm_simd128__
            const v128_t fill = wasm_i8x16_splat((int8_t)match[0]);
            do {
                wasm_v128_store(op, fill);
                op += 16u;
            } while (op < end);
#else
            const uint64_t fill = (uint64_t)match[0] * UINT64_C(0x0101010101010101);
            do {
                __builtin_memcpy(op, &fill, 8u);
                op += 8u;
            } while (op < end);
#endif
            op = end;
        } else if (offset == 2u && out_avail - match_len >= 16u) {
            uint8_t* const end = op + match_len;
            uint16_t p;
            __builtin_memcpy(&p, match, 2u);
#ifdef __wasm_simd128__
            const v128_t fill = wasm_i16x8_splat((int16_t)p);
            do {
                wasm_v128_store(op, fill);
                op += 16u;
            } while (op < end);
#else
            const uint64_t fill = (uint64_t)p | ((uint64_t)p << 16u) | ((uint64_t)p << 32u) | ((uint64_t)p << 48u);
            do {
                __builtin_memcpy(op, &fill, 8u);
                op += 8u;
            } while (op < end);
#endif
            op = end;
        } else if (offset == 4u && out_avail - match_len >= 16u) {
            uint8_t* const end = op + match_len;
            uint32_t p;
            __builtin_memcpy(&p, match, 4u);
#ifdef __wasm_simd128__
            const v128_t fill = wasm_i32x4_splat((int32_t)p);
            do {
                wasm_v128_store(op, fill);
                op += 16u;
            } while (op < end);
#else
            const uint64_t fill = (uint64_t)p | ((uint64_t)p << 32u);
            do {
                __builtin_memcpy(op, &fill, 8u);
                op += 8u;
            } while (op < end);
#endif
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
    const int uniform_sequence = (req->uniform_sequence & 1u) != 0u;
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
    uint32_t comp_cols_src;
    uint32_t comp_cols_len;
    uint32_t decoded_cols_out;
    uint32_t decoded_cols_len;
    uint32_t key_lengths_bytes;
} QueryBaseExactRequest;

_Static_assert(sizeof(QueryBaseExactRequest) == 33 * sizeof(uint32_t), "QueryBaseExactRequest ABI");

static inline void prefix_sum_u16(uint16_t* data, uint32_t count);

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

static inline int bytes_present_in_haystack(
    const uint8_t* const haystack,
    const uint32_t haystack_len,
    const uint8_t* const needle,
    const uint32_t needle_len
) {
    if (needle_len == 0u || needle_len > haystack_len) { return 0; }
    const uint8_t first = needle[0];
    const uint32_t last_off = needle_len - 1u;
    const uint8_t last = needle[last_off];
    const uint32_t limit = haystack_len - needle_len + 1u;
    uint32_t pos = 0u;
#ifdef __wasm_simd128__
    const v128_t vfirst = wasm_i8x16_splat((int8_t)first);
    if (needle_len == 1u) {
        for (; pos + 16u <= limit; pos += 16u) {
            if (wasm_i8x16_bitmask(wasm_i8x16_eq(wasm_v128_load(haystack + pos), vfirst)) != 0) {
                return 1;
            }
        }
        for (; pos < limit; ++pos) {
            if (haystack[pos] == first) { return 1; }
        }
        return 0;
    }
    const v128_t vlast = wasm_i8x16_splat((int8_t)last);
    for (; pos + 16u <= limit; pos += 16u) {
        const v128_t eq0 = wasm_i8x16_eq(wasm_v128_load(haystack + pos), vfirst);
        const v128_t eq1 = wasm_i8x16_eq(wasm_v128_load(haystack + pos + last_off), vlast);
        uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_v128_and(eq0, eq1));
        while (mask != 0u) {
            const uint32_t bit = (uint32_t)__builtin_ctz(mask);
            if (needle_len <= 2u || bytes_eq(haystack + pos + bit + 1u, needle + 1u, needle_len - 2u)) {
                return 1;
            }
            mask &= mask - 1u;
        }
    }
#endif
    for (; pos < limit; ++pos) {
        if (haystack[pos] == first && haystack[pos + last_off] == last &&
            (needle_len <= 2u || bytes_eq(haystack + pos + 1u, needle + 1u, needle_len - 2u))) {
            return 1;
        }
    }
    return 0;
}

enum {
    BASE_SEQ_FLAG_UNIFORM = 1u,
    BASE_SEQ_FLAG_DELTA_KEYS = 2u,
};

// The caller stages the Zstd result in a separate, equally sized source
// span. Write canonical deltas straight to the existing query/decode buffer.
int32_t restoreDeltaPlanes(
    const uint8_t* restrict src, uint8_t* restrict dst,
    uint32_t len, uint32_t start, uint32_t row_words
) {
    if ((len & 3u) || (start & 1u) || start > len || row_words > (len - start) / 2u) { return 0; }
    const uint32_t end = start + row_words * 2u;
    const uint32_t seq_start = (end + 3u) & ~3u;
    __builtin_memcpy(dst, src, start);
    uint16_t* rows = (uint16_t*)(dst + start);
    const uint8_t* low = src + start;
    const uint8_t* high = low + row_words;
    for (uint32_t i = 0; i < row_words; ++i) {
        const uint32_t v = low[i] | ((uint32_t)high[i] << 8);
        rows[i] = (uint16_t)((v >> 1) ^ (0u - (v & 1u)));
    }
    if (seq_start != end) { rows[row_words] = 0; }
    const uint32_t count = (len - seq_start) / 4u;
    const uint8_t* p = src + seq_start;
    uint32_t* sequences = (uint32_t*)(dst + seq_start);
    for (uint32_t i = 0; i < count; ++i) {
        const uint32_t v = p[i] | ((uint32_t)p[i + count] << 8) |
            ((uint32_t)p[i + 2u * count] << 16) | ((uint32_t)p[i + 3u * count] << 24);
        sequences[i] = (v >> 1) ^ (0u - (v & 1u));
    }
    return 1;
}

#ifdef __wasm_simd128__
// End-around carry implements addition modulo 65535. Both 0 and 0xffff
// represent zero, so a missing reading advances no subsequent key.
static inline v128_t add_reading_deltas(v128_t a, v128_t b) {
    const v128_t sum = wasm_i16x8_add(a, b);
    return wasm_i16x8_sub(sum, wasm_u16x8_lt(sum, a));
}
#endif

static inline void restore_reading_keys(uint16_t* read, uint32_t count) {
    uint32_t i = 0u;
    uint32_t prev = 0u;
#ifdef __wasm_simd128__
    const v128_t zero = wasm_i16x8_splat(0);
    const v128_t missing = wasm_u16x8_splat(MISSING);
    v128_t carry = zero;
    for (; i + 8u <= count; i += 8u) {
        const v128_t deltas = wasm_v128_load(read + i);
        v128_t v = add_reading_deltas(deltas, wasm_i16x8_shuffle(zero, deltas, 0, 8, 9, 10, 11, 12, 13, 14));
        v = add_reading_deltas(v, wasm_i16x8_shuffle(zero, v, 0, 1, 8, 9, 10, 11, 12, 13));
        v = add_reading_deltas(v, wasm_i16x8_shuffle(zero, v, 0, 1, 2, 3, 8, 9, 10, 11));
        v = add_reading_deltas(v, carry);
        // Normalize zero before broadcasting the last key. Restore the
        // sentinel only in the output, never in the running sum.
        v = wasm_v128_andnot(v, wasm_i16x8_eq(v, missing));
        carry = wasm_i16x8_shuffle(v, v, 7, 7, 7, 7, 7, 7, 7, 7);
        wasm_v128_store(read + i, wasm_v128_or(v, wasm_i16x8_eq(deltas, missing)));
    }
    prev = wasm_u16x8_extract_lane(carry, 0);
#endif
    for (; i < count; ++i) {
        const uint32_t v = read[i];
        if (v == MISSING) { continue; }
        prev += v;
        if (prev >= MISSING) { prev -= MISSING; }
        read[i] = (uint16_t)prev;
    }
}

static inline int decode_base_column_deltas(
    uint8_t* const dst,
    const uint32_t dst_len,
    const uint32_t key_lengths_bytes,
    const uint32_t row_count,
    const int no_readings,
    const uint32_t uniform_sequence_flags
) {
    const int uniform_sequence = (uniform_sequence_flags & BASE_SEQ_FLAG_UNIFORM) != 0u;
    const int delta_sequence_keys = (uniform_sequence_flags & BASE_SEQ_FLAG_DELTA_KEYS) != 0u;
    uint32_t cur = key_lengths_bytes;
    uint16_t* const expr = (uint16_t*)(dst + cur);
    prefix_sum_u16(expr, row_count);
    cur += row_count * 2u;
    if (!no_readings) {
        uint16_t* const read = (uint16_t*)(dst + cur);
        restore_reading_keys(read, row_count);
        cur += row_count * 2u;
    }
    if (!uniform_sequence) {
        uint16_t* const seq = (uint16_t*)(dst + cur);
        prefix_sum_u16(seq, row_count);
        cur += row_count * 2u;
        if (delta_sequence_keys) {
            const uint32_t pad = (4u - (cur & 3u)) & 3u;
            if (cur > dst_len || pad > dst_len - cur) { return 0; }
            const uint32_t aligned_cur = cur + pad;
            if (aligned_cur < dst_len) {
                if (((dst_len - aligned_cur) & 3u) != 0u) { return 0; }
                int32_t* const seq_keys = (int32_t*)(dst + aligned_cur);
                const uint32_t seq_count = (dst_len - aligned_cur) >> 2u;
                int32_t acc = 0;
                for (uint32_t k = 0u; k < seq_count; ++k) {
                    acc = (int32_t)((uint32_t)acc + (uint32_t)seq_keys[k]);
                    seq_keys[k] = acc;
                }
            }
        }
    }
    return 1;
}

static inline uint32_t query_bucket_hash(uint8_t first, uint8_t last, uint32_t len) {
    return (((uint32_t)first * 31u) ^ ((uint32_t)last * 17u) ^ len) & 127u;
}

static inline int32_t find_multi_query_match(
    const uint8_t* const key_ptr,
    const uint32_t len,
    const uint8_t first,
    const uint8_t* const query_bytes,
    const uint32_t* const query_offsets,
    const uint32_t query_count,
    const int use_buckets,
    const int16_t* const bucket_head,
    const int16_t* const q_next
) {
    if (use_buckets) {
        const uint32_t h = query_bucket_hash(first, key_ptr[len - 1u], len);
        for (int32_t q = bucket_head[h]; q >= 0; q = q_next[q]) {
            const uint32_t qs = query_offsets[(uint32_t)q];
            const uint32_t qlen = query_offsets[(uint32_t)q + 1u] - qs;
            if (qlen == len && query_bytes[qs] == first && bytes_eq(key_ptr, query_bytes + qs, len)) {
                return q;
            }
        }
        return -1;
    }
    for (uint32_t q = 0u; q < query_count; ++q) {
        const uint32_t qs = query_offsets[q];
        const uint32_t qlen = query_offsets[q + 1u] - qs;
        if (qlen == len && query_bytes[qs] == first && bytes_eq(key_ptr, query_bytes + qs, len)) {
            return (int32_t)q;
        }
    }
    return -1;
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
    const uint32_t row_count = req->row_count;
    const int no_readings = req->no_readings != 0u;
    const uint32_t uniform_sequence_flags = req->uniform_sequence;
    const int uniform_sequence = (uniform_sequence_flags & BASE_SEQ_FLAG_UNIFORM) != 0u;
    const int skip_validation = req->skip_row_validation != 0u;
    const int lazy_base_cols = req->comp_cols_src != 0u;
    uint32_t* const out_counts = (uint32_t*)(uintptr_t)req->out_counts;

    if (lazy_base_cols) {
        const uint32_t col_count = 1u + (no_readings ? 0u : 1u) + (uniform_sequence ? 0u : 1u);
        if ((req->key_lengths_bytes & 1u) != 0u || req->key_lengths_bytes > req->decoded_cols_len ||
            row_count > (req->decoded_cols_len - req->key_lengths_bytes) / (2u * col_count)) {
            return 0;
        }
        const uint32_t used_cols_bytes = req->key_lengths_bytes + (row_count * (2u * col_count));
        const uint32_t seq_pad = (4u - (used_cols_bytes & 3u)) & 3u;
        if (seq_pad > req->decoded_cols_len - used_cols_bytes) {
            return 0;
        }
        const uint32_t seq_off = used_cols_bytes + seq_pad;
        const uint32_t seq_tail = req->decoded_cols_len - seq_off;
        if (req->sequence_count > (seq_tail >> 2u)) {
            return 0;
        }
        if ((uniform_sequence_flags & BASE_SEQ_FLAG_DELTA_KEYS) != 0u && !uniform_sequence &&
            ((seq_tail & 3u) != 0u || (seq_tail >> 2u) != req->sequence_count)) {
            return 0;
        }
        // When native writer proof is present, reject Bloom false-positive chunks before
        // LZ4-decompressing base columns or scanning key lengths if no query byte sequence
        // appears anywhere inside the contiguous key byte buffer.
        if (skip_validation && query_count > 0u && query_count <= 64u) {
            int any_present = 0;
            for (uint32_t q = 0u; q < query_count; ++q) {
                const uint32_t qs = query_offsets[q];
                const uint32_t qlen = query_offsets[q + 1u] - qs;
                if (bytes_present_in_haystack(key_bytes, key_bytes_len, query_bytes + qs, qlen)) {
                    any_present = 1;
                    break;
                }
            }
            if (!any_present) {
                out_counts[0] = 0u;
                out_counts[1] = 0u;
                out_counts[2] = 0u;
                return 1;
            }
        }
        if (req->comp_cols_len != 0u) {
            const uint32_t written = lz4Decompress(
                (const uint8_t*)(uintptr_t)req->comp_cols_src,
                req->comp_cols_len,
                (uint8_t*)(uintptr_t)req->decoded_cols_out,
                req->decoded_cols_len
            );
            if (written != req->decoded_cols_len) { return 0; }
        } else if (req->comp_cols_src != req->decoded_cols_out) {
            return 0;
        }
    }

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
    } else if (query_count == 2u) {
        const uint32_t q0_start = query_offsets[0];
        const uint32_t q0_len = query_offsets[1] - q0_start;
        const uint8_t* const q0_ptr = query_bytes + q0_start;
        const uint8_t q0_first = q0_len > 0u ? q0_ptr[0] : 0u;
        const uint32_t q1_start = query_offsets[1];
        const uint32_t q1_len = query_offsets[2] - q1_start;
        const uint8_t* const q1_ptr = query_bytes + q1_start;
        const uint8_t q1_first = q1_len > 0u ? q1_ptr[0] : 0u;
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
                } else if (len == q1_len && key_bytes[byte_off] == q1_first &&
                    bytes_eq(key_bytes + byte_off, q1_ptr, len)) {
                    if (matched_count >= 64u) { return -2; }
                    matched_keys[matched_count] = (uint16_t)k;
                    matched_qidx[matched_count] = 1u;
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
                } else if (len == q1_len && key_bytes[byte_off] == q1_first &&
                    bytes_eq(key_bytes + byte_off, q1_ptr, len)) {
                    if (matched_count >= 64u) { return -2; }
                    matched_keys[matched_count] = (uint16_t)k;
                    matched_qidx[matched_count] = 1u;
                    ++matched_count;
                }
                byte_off += len;
            }
        }
    } else if (query_count > 2u) {
        uint64_t first_mask[4] = {0u, 0u, 0u, 0u};
        int16_t bucket_head[128];
        int16_t q_next[256];
        const int use_buckets = query_count <= 256u;
        if (use_buckets) {
            for (uint32_t b = 0u; b < 128u; ++b) { bucket_head[b] = -1; }
        }
        for (uint32_t q = query_count; q > 0u; --q) {
            const uint32_t qi = q - 1u;
            const uint32_t qs = query_offsets[qi];
            const uint32_t qlen = query_offsets[qi + 1u] - qs;
            if (qlen == 0u) { continue; }
            const uint8_t fb = query_bytes[qs];
            first_mask[fb >> 6u] |= UINT64_C(1) << (fb & 63u);
            if (use_buckets) {
                const uint32_t h = query_bucket_hash(fb, query_bytes[qs + qlen - 1u], qlen);
                q_next[qi] = bucket_head[h];
                bucket_head[h] = (int16_t)qi;
            }
        }
        if (req->use_u8_key_lengths) {
            const uint8_t* const lengths = (const uint8_t*)(uintptr_t)req->key_lengths;
            for (uint32_t k = 0u; k < key_count; ++k) {
                const uint32_t len = lengths[k];
                if (len == 0u || len > key_bytes_len - byte_off) { return 0; }
                key_offsets[k] = byte_off;
                if ((len < 64u ? ((len_mask >> len) & 1u) : has_long) != 0u) {
                    const uint8_t first = key_bytes[byte_off];
                    if (((first_mask[first >> 6u] >> (first & 63u)) & 1u) != 0u) {
                        const int32_t q = find_multi_query_match(
                            key_bytes + byte_off, len, first, query_bytes, query_offsets,
                            query_count, use_buckets, bucket_head, q_next
                        );
                        if (q >= 0) {
                            if (matched_count >= 64u) { return -2; }
                            matched_keys[matched_count] = (uint16_t)k;
                            matched_qidx[matched_count] = (uint16_t)q;
                            ++matched_count;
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
                    if (((first_mask[first >> 6u] >> (first & 63u)) & 1u) != 0u) {
                        const int32_t q = find_multi_query_match(
                            key_bytes + byte_off, len, first, query_bytes, query_offsets,
                            query_count, use_buckets, bucket_head, q_next
                        );
                        if (q >= 0) {
                            if (matched_count >= 64u) { return -2; }
                            matched_keys[matched_count] = (uint16_t)k;
                            matched_qidx[matched_count] = (uint16_t)q;
                            ++matched_count;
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

    if (matched_count == 0u && skip_validation) {
        out_counts[0] = 0u;
        out_counts[1] = 0u;
        out_counts[2] = 0u;
        return 1;
    }

    if (lazy_base_cols) {
        if (!decode_base_column_deltas(
            (uint8_t*)(uintptr_t)req->decoded_cols_out,
            req->decoded_cols_len,
            req->key_lengths_bytes,
            row_count,
            no_readings,
            uniform_sequence_flags
        )) {
            return 0;
        }
    }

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
    } else if (matched_count == 2u && skip_validation) {
        const uint16_t t0 = matched_keys[0];
        const uint16_t t1 = matched_keys[1];
        const uint32_t qtag0 = ((uint32_t)matched_qidx[0]) << 16u;
        const uint32_t qtag1 = ((uint32_t)matched_qidx[1]) << 16u;
        uint32_t row = 0u;
#ifdef __wasm_simd128__
        const v128_t tvec0 = wasm_u16x8_splat(t0);
        const v128_t tvec1 = wasm_u16x8_splat(t1);
        for (; row + 8u <= row_count; row += 8u) {
            const v128_t v = wasm_v128_load(expression_keys + row);
            const uint32_t m0 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec0));
            const uint32_t m1 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec1));
            uint32_t m = m0 | m1;
            while (m != 0u) {
                const uint32_t bit = (uint32_t)__builtin_ctz(m);
                const uint32_t bit_mask = 1u << bit;
                out_expr_rows[expr_matches++] = ((m0 & bit_mask) != 0u ? qtag0 : qtag1) | (row + bit);
                m &= m - 1u;
            }
        }
#endif
        for (; row < row_count; ++row) {
            const uint16_t ek = expression_keys[row];
            if (ek == t0) {
                out_expr_rows[expr_matches++] = qtag0 | row;
            } else if (ek == t1) {
                out_expr_rows[expr_matches++] = qtag1 | row;
            }
        }
        if (!no_readings) {
            row = 0u;
#ifdef __wasm_simd128__
            for (; row + 8u <= row_count; row += 8u) {
                const v128_t v = wasm_v128_load(reading_keys + row);
                const uint32_t m0 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec0));
                const uint32_t m1 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec1));
                uint32_t m = m0 | m1;
                while (m != 0u) {
                    const uint32_t bit = (uint32_t)__builtin_ctz(m);
                    const uint32_t bit_mask = 1u << bit;
                    out_read_rows[read_matches++] = ((m0 & bit_mask) != 0u ? qtag0 : qtag1) | (row + bit);
                    m &= m - 1u;
                }
            }
#endif
            for (; row < row_count; ++row) {
                const uint16_t rk = reading_keys[row];
                if (rk == t0) {
                    out_read_rows[read_matches++] = qtag0 | row;
                } else if (rk == t1) {
                    out_read_rows[read_matches++] = qtag1 | row;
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

static inline void prefix_sum_u16(uint16_t* data, uint32_t count) {
    if (count <= 1u) { return; }
    uint32_t i = 0u;
#ifdef __wasm_simd128__
    const v128_t zero = wasm_i16x8_splat(0);
    v128_t carry = zero;
    for (; i + 8u <= count; i += 8u) {
        v128_t v = wasm_v128_load(data + i);
        v = wasm_i16x8_add(v, wasm_i8x16_shuffle(zero, v, 0, 1, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29));
        v = wasm_i16x8_add(v, wasm_i8x16_shuffle(zero, v, 0, 1, 2, 3, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27));
        v = wasm_i16x8_add(v, wasm_i8x16_shuffle(zero, v, 0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23));
        v = wasm_i16x8_add(v, carry);
        wasm_v128_store(data + i, v);
        carry = wasm_i16x8_shuffle(v, v, 7, 7, 7, 7, 7, 7, 7, 7);
    }
    if (i == 0u) { i = 1u; }
#else
    i = 1u;
#endif
    for (; i < count; ++i) {
        data[i] = (uint16_t)(data[i] + data[i - 1u]);
    }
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
    const uint32_t is_uniform = uniform_sequence & BASE_SEQ_FLAG_UNIFORM;
    const uint32_t col_count = 1u + (no_readings == 0u ? 1u : 0u) + (is_uniform == 0u ? 1u : 0u);
    if ((key_lengths_bytes & 1u) != 0u || key_lengths_bytes > dst_len ||
        row_count > (dst_len - key_lengths_bytes) / (2u * col_count)) {
        return 0;
    }
    if (src_len != 0u) {
        const uint32_t written = lz4Decompress(src, src_len, dst, dst_len);
        if (written != dst_len) { return 0; }
    }
    if (!decode_base_column_deltas(dst, dst_len, key_lengths_bytes, row_count, no_readings != 0u, uniform_sequence)) {
        return 0;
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
    MRF5_FLAG_INLINE_BLOCK_RUNS_C = 32u,
    MRF5_FLAG_UNIT_LENGTHS_C = 64u,
    MRF5_VALID_FLAGS_C = 127u,
    MRF5_INLINE_BLOCK_RUN_MAX_LEN_C = 256u,
    MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN_C = 65536u,
    MRF5_INLINE_BLOCK_OFFSET_MASK_C = 0xfffffu,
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

static inline uint64_t mrf5_align4_u64(uint64_t n) {
    return (n + 3ull) & ~3ull;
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

    uint32_t min_len = 0xffffffffu;
    uint32_t max_len = 0u;
    for (uint32_t u = 0u; u < ref_count; ++u) {
        const uint32_t len = resolved_lengths[u];
        if (len >= 0xffffu) { return 0; }
        if (len < min_len) { min_len = len; }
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

    const uint32_t compact_byte_length = 16u + score_count * 4u + count * 8u;
    if (compact_byte_length >= count * 12u) { return 0; }
    for (uint32_t i = 0u; i < count; ++i) {
        if (unique_index_list[i] >= ref_count) { return -1; }
    }

    const uint32_t max_byte_length = compact_byte_length < req->max_packed_cap ? compact_byte_length : req->max_packed_cap;
    const uint32_t use_unit_lengths = (min_len == 1u && max_len == 1u) ? 1u : 0u;
    const uint32_t use_u8_lengths = (use_unit_lengths == 0u && max_len <= 255u) ? 1u : 0u;
    const uint32_t uniform_score_flag = score_count == 1u ? 1u : 0u;
    const uint32_t u8_scores = (!uniform_score_flag && score_count <= 256u) ? 1u : 0u;
    const uint32_t lengths_bytes = use_unit_lengths != 0u ? 0u : mrf5_align4(use_u8_lengths ? count : count * 2u);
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
                uint64_t expected = (uint64_t)start_delta + 8ull;
                ++j;
                while (j < count && expected <= (uint64_t)MRF5_MAX_OFFSET_DELTA && (uint64_t)delta_offsets[unique_index_list[j]] == expected) {
                    expected += 4ull;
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
        (use_unit_lengths != 0u ? MRF5_FLAG_UNIT_LENGTHS_C : (use_u8_lengths ? MRF5_FLAG_U8_LENGTHS_C : 0u)) |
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
    if (use_unit_lengths == 0u) {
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
    }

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

/* The caller stages exactly 8*n source bytes and a disjoint 2*n word
 * destination. Rebuild the canonical run words before ordinary validation. */
void restorePackedRuns(const uint8_t* planes, uint32_t* runs, uint32_t n) {
    uint64_t next = 0;
    for (uint32_t i = 0; i < n; ++i) {
        const uint32_t distance = planes[i] | (planes[i + n] << 8u) |
            (planes[i + 2u * n] << 16u) | ((uint32_t)planes[i + 3u * n] << 24u);
        const uint32_t mode = planes[i + 4u * n] | (planes[i + 5u * n] << 8u) |
            (planes[i + 6u * n] << 16u) | ((uint32_t)planes[i + 7u * n] << 24u);
        const uint32_t offset = (uint32_t)next - distance;
        runs[2u * i] = offset;
        runs[2u * i + 1u] = (mode >> 1u) | (mode << 31u);
        /* Like the JS decoder, wrap the offset only, never its high-water mark. */
        const uint64_t end = (uint64_t)offset + ((mode & 1u) ? (mode >> 1u) : 0u) + 1u;
        if (end > next) { next = end; }
    }
}

/* Validates an MRF5 packed record-fields buffer and populates run_ends_out[0..run_count-1].
 * Returns 1 on success, 0 on any structural or bounds error. */
int32_t validatePackedRecordFields(
    const uint8_t* bytes,
    uint32_t byte_len,
    uint32_t count,
    uint32_t* run_ends_out,
    uint32_t run_ends_cap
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
    const uint32_t inline_block_runs = (flags & MRF5_FLAG_INLINE_BLOCK_RUNS_C) != 0u;
    const uint32_t unit_lengths = (flags & MRF5_FLAG_UNIT_LENGTHS_C) != 0u;
    if (
        (uniform_score && u8_scores) ||
        (uniform_score && score_count != 1u) ||
        (u8_scores && score_count > 256u) ||
        ref_runs == offset_runs ||
        (u8_lengths && !offset_runs) ||
        (unit_lengths && (!offset_runs || u8_lengths)) ||
        (inline_block_runs && !offset_runs) ||
        (ref_runs && (table_count == 0u || table_count >= 0xffffu)) ||
        (!ref_runs && table_count != 0u) ||
        run_count == 0u || run_count > count || run_count > run_ends_cap
    ) { return 0; }

    const uint64_t count_u64 = (uint64_t)count;
    const uint64_t offset_lengths_bytes = unit_lengths ? 0ull : mrf5_align4_u64(u8_lengths ? count_u64 : count_u64 * 2ull);
    const uint64_t body_bytes = ref_runs ?
        ((uint64_t)table_count * 4ull + mrf5_align4_u64((uint64_t)table_count * 2ull) + (uint64_t)run_count * 4ull) :
        ((uint64_t)run_count * 8ull + offset_lengths_bytes);
    const uint64_t score_key_bytes = uniform_score ? 0ull : mrf5_align4_u64(u8_scores ? count_u64 : count_u64 * 2ull);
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
            if (run_len > count - row_cursor) { return 0; }
            row_cursor += run_len;
            run_ends_out[r] = row_cursor;
        }
    } else {
        const uint32_t* const runs = (const uint32_t*)(bytes + cursor);
        cursor += run_count * 8u;
        const uint8_t* const len_u8 = (!unit_lengths && u8_lengths) ? (bytes + cursor) : (const uint8_t*)0;
        const uint16_t* const len_u16 = (!unit_lengths && !u8_lengths) ? (const uint16_t*)(bytes + cursor) : (const uint16_t*)0;
        for (uint32_t r = 0u; r < run_count; ++r) {
            const uint32_t start_delta = runs[r * 2u];
            const uint32_t meta = runs[r * 2u + 1u];
            const uint32_t mode = (meta >> 31u) & 1u;
            const uint32_t run_len = (meta & 0x7fffffffu) + 1u;
            if (run_len > count - row_cursor) { return 0; }
            if (mode != 0u) {
                if (inline_block_runs != 0u) {
                    if (unit_lengths != 0u) {
                        if (
                            start_delta == MRF5_U32_NULL ||
                            run_len > MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN_C ||
                            (uint64_t)(start_delta & MRF5_INLINE_BLOCK_OFFSET_MASK_C) + (uint64_t)(run_len - 1u) > (uint64_t)MRF5_INLINE_BLOCK_OFFSET_MASK_C ||
                            (uint64_t)start_delta + (uint64_t)(run_len - 1u) > (uint64_t)MRF5_MAX_OFFSET_DELTA
                        ) { return 0; }
                    } else {
                        if (start_delta == MRF5_U32_NULL || run_len > MRF5_INLINE_BLOCK_RUN_MAX_LEN_C) { return 0; }
                        uint64_t sum = 0ull;
                        const uint32_t last_idx = row_cursor + run_len - 1u;
                        if (u8_lengths != 0u) {
                            for (uint32_t k = row_cursor; k < last_idx; ++k) { sum += (uint64_t)len_u8[k]; }
                        } else {
                            for (uint32_t k = row_cursor; k < last_idx; ++k) { sum += (uint64_t)len_u16[k]; }
                        }
                        if (
                            (uint64_t)(start_delta & MRF5_INLINE_BLOCK_OFFSET_MASK_C) + sum > (uint64_t)MRF5_INLINE_BLOCK_OFFSET_MASK_C ||
                            (uint64_t)start_delta + sum > (uint64_t)MRF5_MAX_OFFSET_DELTA
                        ) { return 0; }
                    }
                } else if (start_delta == MRF5_U32_NULL || run_len - 1u > (MRF5_MAX_OFFSET_DELTA - start_delta) / 4u) {
                    return 0;
                }
            }
            row_cursor += run_len;
            run_ends_out[r] = row_cursor;
        }
        if (unit_lengths == 0u) {
            const uint32_t raw_len_bytes = u8_lengths ? count : count * 2u;
            const uint32_t padded_len_bytes = mrf5_align4(raw_len_bytes);
            if (!mrf5_zero_padded(bytes, cursor + raw_len_bytes, cursor + padded_len_bytes)) { return 0; }
            cursor += padded_len_bytes;
        }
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

/* Fused XXH32 checksum + SIMD128 LZ4 decompress + MRF5 validation for MRF7
 * packed record fields. Returns run_count (>= 1) on success, 0 on format
 * invalid, or -1 on checksum mismatch. */
int32_t validatePackedLz4RecordFields(
    const uint8_t* src,
    uint32_t src_len,
    uint32_t expected_hash,
    uint32_t fuse_hash,
    uint32_t count,
    uint8_t* out_mrf5,
    uint32_t out_mrf5_cap,
    uint32_t* out_run_ends,
    uint32_t out_run_ends_cap
) {
    enum {
        MRF7_MAGIC_C = 0x3746524du,
        MRF7_HEADER_C = 20u,
        MRF7_FORMAT_C = 7u,
    };
    if (src_len < MRF7_HEADER_C || count == 0u) { return 0; }
    if (fuse_hash != 0u) {
        if (hash_term_key_bytes(src, src_len) != expected_hash) { return -1; }
    }
    const uint32_t* const hdr = (const uint32_t*)src;
    const uint32_t magic = hdr[0];
    const uint32_t h_count = hdr[1];
    const uint32_t raw_len = hdr[2];
    const uint32_t format = hdr[3];
    const uint32_t comp_len = hdr[4];
    if (
        magic != MRF7_MAGIC_C || h_count != count || format != MRF7_FORMAT_C ||
        raw_len <= MRF5_HEADER_BYTES || raw_len > out_mrf5_cap ||
        (uint64_t)raw_len >= (uint64_t)count * 12ull ||
        comp_len == 0u || comp_len >= raw_len ||
        (uint64_t)MRF7_HEADER_C + mrf5_align4_u64((uint64_t)comp_len) != (uint64_t)src_len
    ) {
        return 0;
    }
    if (!mrf5_zero_padded(src, MRF7_HEADER_C + comp_len, src_len)) { return 0; }
    const uint32_t written = lz4Decompress(src + MRF7_HEADER_C, comp_len, out_mrf5, raw_len);
    if (written != raw_len) { return 0; }
    if (validatePackedRecordFields(out_mrf5, raw_len, count, out_run_ends, out_run_ends_cap) != 1) { return 0; }
    return (int32_t)((const uint32_t*)out_mrf5)[6];
}

/* Fuses delta-run restoration (MRF5 flag 128) and full MRF5 structural
 * validation inside a single WASM copy. On success, `bytes` contains the
 * restored canonical MRF5 payload (flag 128 cleared) and `run_ends_out` holds
 * run_count ending row indexes. Returns 1 on success, 0 on any error. */
int32_t restoreAndValidatePackedRecordFields(
    uint8_t* bytes,
    uint32_t byte_len,
    uint32_t count,
    uint32_t* run_ends_out,
    uint32_t run_ends_cap,
    uint32_t* scratch_runs
) {
    if (byte_len < MRF5_HEADER_BYTES || count == 0u || (byte_len & 3u) != 0u) { return 0; }
    uint32_t* const hdr = (uint32_t*)bytes;
    if (hdr[0] != MRF5_MAGIC || hdr[1] != count || hdr[3] != MRF5_FORMAT) { return 0; }
    const uint32_t flags = hdr[4];
    if ((flags & 128u) != 0u) {
        // Match MAX_PACKED_RECORD_FIELDS_BYTES in restorePackedRecordFieldDeltas.
        if (byte_len > 512u * 1024u) { return 0; }
        const uint32_t delta_layout = MRF5_FLAG_OFFSET_RUNS_C | MRF5_FLAG_INLINE_BLOCK_RUNS_C | MRF5_FLAG_UNIT_LENGTHS_C;
        const uint32_t n = hdr[6];
        const uint64_t start64 = (uint64_t)(MRF5_HEADER_BYTES / 4u) + (uint64_t)hdr[2];
        if (
            (flags & delta_layout) != delta_layout ||
            n == 0u || n > count || n > run_ends_cap ||
            start64 + (uint64_t)n * 2ull > (uint64_t)(byte_len >> 2u)
        ) {
            return 0;
        }
        const uint32_t start = (uint32_t)start64;
        restorePackedRuns(bytes + start * 4u, scratch_runs, n);
        for (uint32_t i = 0u; i < n * 2u; ++i) {
            hdr[start + i] = scratch_runs[i];
        }
        hdr[4] = flags & ~128u;
    }
    return validatePackedRecordFields(bytes, byte_len, count, run_ends_out, run_ends_cap);
}

static inline void fc_copy_bytes(uint8_t* dst, const uint8_t* src, uint32_t len) {
    uint32_t i = 0u;
    while (i + 8u <= len) {
        uint64_t word;
        __builtin_memcpy(&word, src + i, sizeof(word));
        __builtin_memcpy(dst + i, &word, sizeof(word));
        i += 8u;
    }
    if (i + 4u <= len) {
        uint32_t word;
        __builtin_memcpy(&word, src + i, sizeof(word));
        __builtin_memcpy(dst + i, &word, sizeof(word));
        i += 4u;
    }
    if (i + 2u <= len) {
        uint16_t word;
        __builtin_memcpy(&word, src + i, sizeof(word));
        __builtin_memcpy(dst + i, &word, sizeof(word));
        i += 2u;
    }
    if (i < len) {
        dst[i] = src[i];
    }
}

// Only the current key length is live in the scratch buffer. Future keys
// can reuse at most that prefix. A fixed copy avoids per-byte branches on
// short suffixes, provided both the input and scratch have a full vector.
static inline void fc_copy_key_suffix(
    uint8_t* dst, uint32_t dst_remaining,
    const uint8_t* src, uint32_t src_remaining, uint32_t length
) {
    if (length <= 16u && src_remaining >= 16u && dst_remaining >= 16u) {
        __builtin_memcpy(dst, src, 16u);
    } else {
        fc_copy_bytes(dst, src, length);
    }
}

static inline int fc_compare_bytes(
    const uint8_t* a,
    uint32_t a_len,
    const uint8_t* b,
    uint32_t b_len
) {
    const uint32_t common = a_len < b_len ? a_len : b_len;
    uint32_t i = 0u;
    while (i + 8u <= common) {
        uint64_t wa;
        uint64_t wb;
        __builtin_memcpy(&wa, a + i, sizeof(wa));
        __builtin_memcpy(&wb, b + i, sizeof(wb));
        if (wa != wb) {
            const uint64_t diff = wa ^ wb;
            const uint32_t byte_idx = (uint32_t)(__builtin_ctzll(diff) >> 3u);
            return (int)a[i + byte_idx] - (int)b[i + byte_idx];
        }
        i += 8u;
    }
    while (i < common) {
        if (a[i] != b[i]) {
            return (int)a[i] - (int)b[i];
        }
        ++i;
    }
    return a_len < b_len ? -1 : (a_len > b_len ? 1 : 0);
}

/* Decodes and strictly validates one front-coded sorted key bucket.
 * Returns total decoded byte length (>= 0) on success, -2 if out_keys_cap is
 * insufficient (caller may grow and retry), or -1 on any malformed input. */
int32_t decodeSortedFcBucket(
    const uint8_t* fc,
    uint32_t fc_len,
    uint32_t bucket_key_count,
    uint32_t max_key_len,
    const uint8_t* expected_first_key,
    uint32_t expected_first_key_len,
    const uint8_t* next_first_key,
    uint32_t next_first_key_len,
    uint32_t has_next_bucket,
    uint8_t* out_keys,
    uint32_t out_keys_cap,
    uint32_t* out_offsets
) {
    uint32_t out_pos = 0u;
    uint32_t fc_pos = 0u;
    uint32_t prev_start = 0u;
    uint32_t prev_len = 0u;
    for (uint32_t i = 0u; i < bucket_key_count; ++i) {
        if (fc_pos >= fc_len) { return -1; }
        const uint32_t shared = fc[fc_pos++];
        if (i == 0u ? shared != 0u : shared > prev_len) { return -1; }
        if (fc_pos >= fc_len) { return -1; }
        uint32_t suffix_len = fc[fc_pos++];
        if (__builtin_expect(suffix_len >= 0x80u, 0)) {
            suffix_len &= 0x7fu;
            uint32_t shift = 7u;
            for (;;) {
                if (fc_pos >= fc_len || shift > 21u) { return -1; }
                const uint32_t byte = fc[fc_pos++];
                suffix_len |= (byte & 0x7fu) << shift;
                if ((byte & 0x80u) == 0u) { break; }
                shift += 7u;
            }
        }
        const uint32_t key_len = shared + suffix_len;
        if (key_len < shared || key_len == 0u || key_len > max_key_len || suffix_len > fc_len - fc_pos) {
            return -1;
        }
        if (key_len > out_keys_cap - out_pos) {
            return -2;
        }
        out_offsets[i] = out_pos;
        if (shared > 0u) {
            fc_copy_bytes(out_keys + out_pos, out_keys + prev_start, shared);
        }
        if (suffix_len > 0u) {
            fc_copy_bytes(out_keys + out_pos + shared, fc + fc_pos, suffix_len);
            fc_pos += suffix_len;
        }
        if (i == 0u) {
            if (
                key_len != expected_first_key_len ||
                fc_compare_bytes(out_keys + out_pos, key_len, expected_first_key, expected_first_key_len) != 0
            ) {
                return -1;
            }
        } else {
            int strictly_greater;
            if (shared == 255u) {
                strictly_greater = fc_compare_bytes(out_keys + prev_start, prev_len, out_keys + out_pos, key_len) < 0;
            } else if (shared == prev_len) {
                strictly_greater = suffix_len > 0u;
            } else {
                strictly_greater = suffix_len > 0u && out_keys[out_pos + shared] > out_keys[prev_start + shared];
            }
            if (!strictly_greater) { return -1; }
        }
        prev_start = out_pos;
        prev_len = key_len;
        out_pos += key_len;
    }
    if (fc_pos != fc_len) { return -1; }
    if (has_next_bucket != 0u) {
        if (fc_compare_bytes(out_keys + prev_start, prev_len, next_first_key, next_first_key_len) >= 0) {
            return -1;
        }
    }
    out_offsets[bucket_key_count] = out_pos;
    return (int32_t)out_pos;
}

/* Strictly decodes Compact UTF-8 Kana back into canonical UTF-8.
 * Returns 1 on exact match (including expected_dst_len), 0 on malformed input. */
int32_t decodeCompactKana(
    const uint8_t* src,
    uint32_t src_len,
    uint8_t* dst,
    uint32_t expected_dst_len
) {
    uint32_t i = 0u;
    uint32_t out = 0u;
    while (i < src_len) {
        const uint8_t b0 = src[i];
        if (b0 < 0x80u) {
#if defined(__wasm_simd128__)
            while (i + 16u <= src_len && out + 16u <= expected_dst_len) {
                const v128_t v = wasm_v128_load(src + i);
                if (wasm_i8x16_bitmask(v) != 0) { break; }
                wasm_v128_store(dst + out, v);
                i += 16u;
                out += 16u;
            }
#endif
            while (i + 8u <= src_len && out + 8u <= expected_dst_len) {
                uint64_t w;
                __builtin_memcpy(&w, src + i, 8u);
                if ((w & UINT64_C(0x8080808080808080)) != 0ull) { break; }
                __builtin_memcpy(dst + out, &w, 8u);
                i += 8u;
                out += 8u;
            }
            while (i < src_len && src[i] < 0x80u) {
                if (out >= expected_dst_len) { return 0; }
                dst[out++] = src[i++];
            }
            continue;
        }
        if (b0 < 0xc0u) {
            while (i + 4u <= src_len && expected_dst_len - out >= 12u) {
                uint32_t w;
                __builtin_memcpy(&w, src + i, 4u);
                if ((w & 0xc0c0c0c0u) != 0x80808080u) { break; }
                const uint64_t lo = UINT64_C(0x81e30081e30081e3) |
                    ((uint64_t)(w & 0xffu) << 16u) |
                    ((uint64_t)((w >> 8u) & 0xffu) << 40u);
                const uint32_t hi = UINT32_C(0x0081e300) |
                    ((w >> 16u) & 0xffu) |
                    ((w >> 24u) << 24u);
                __builtin_memcpy(dst + out, &lo, 8u);
                __builtin_memcpy(dst + out + 8u, &hi, 4u);
                i += 4u;
                out += 12u;
            }
            while (i < src_len) {
                const uint8_t h = src[i];
                if (h < 0x80u || h >= 0xc0u) { break; }
                if (expected_dst_len - out < 3u) { return 0; }
                dst[out++] = 0xe3u;
                dst[out++] = 0x81u;
                dst[out++] = h;
                ++i;
            }
            continue;
        }
        if (b0 == 0xc0u || b0 == 0xc1u) {
            while (i + 4u <= src_len && expected_dst_len - out >= 6u) {
                uint32_t w;
                __builtin_memcpy(&w, src + i, 4u);
                if ((w & 0xc0fec0feu) != 0x80c080c0u) { break; }
                dst[out] = 0xe3u;
                dst[out + 1u] = (uint8_t)(0x82u | (w & 1u));
                dst[out + 2u] = (uint8_t)(w >> 8u);
                dst[out + 3u] = 0xe3u;
                dst[out + 4u] = (uint8_t)(0x82u | ((w >> 16u) & 1u));
                dst[out + 5u] = (uint8_t)(w >> 24u);
                i += 4u;
                out += 6u;
            }
            while (i < src_len) {
                const uint8_t k0 = src[i];
                if (k0 != 0xc0u && k0 != 0xc1u) { break; }
                if (src_len - i < 2u || expected_dst_len - out < 3u) { return 0; }
                const uint8_t b1 = src[i + 1u];
                if ((b1 & 0xc0u) != 0x80u) { return 0; }
                dst[out++] = 0xe3u;
                dst[out++] = k0 == 0xc0u ? 0x82u : 0x83u;
                dst[out++] = b1;
                i += 2u;
            }
            continue;
        }
        if (b0 >= 0xe1u && b0 <= 0xefu && b0 != 0xedu) {
            while (src_len - i >= 6u && expected_dst_len - out >= 6u) {
                const uint8_t c0 = src[i];
                const uint8_t c3 = src[i + 3u];
                if (
                    c0 < 0xe1u || c0 > 0xefu || c0 == 0xedu ||
                    c3 < 0xe1u || c3 > 0xefu || c3 == 0xedu
                ) {
                    break;
                }
                const uint8_t c1 = src[i + 1u];
                const uint8_t c2 = src[i + 2u];
                const uint8_t c4 = src[i + 4u];
                const uint8_t c5 = src[i + 5u];
                if (
                    (((c1 & 0xc0u) ^ 0x80u) | ((c2 & 0xc0u) ^ 0x80u) |
                     ((c4 & 0xc0u) ^ 0x80u) | ((c5 & 0xc0u) ^ 0x80u)) != 0u
                ) {
                    return 0;
                }
                dst[out] = c0;
                dst[out + 1u] = c1;
                dst[out + 2u] = c2;
                dst[out + 3u] = c3;
                dst[out + 4u] = c4;
                dst[out + 5u] = c5;
                i += 6u;
                out += 6u;
            }
            while (i < src_len) {
                const uint8_t c0 = src[i];
                if (c0 < 0xe1u || c0 > 0xefu || c0 == 0xedu) { break; }
                if (src_len - i < 3u || expected_dst_len - out < 3u) { return 0; }
                const uint8_t c1 = src[i + 1u];
                const uint8_t c2 = src[i + 2u];
                if ((((c1 & 0xc0u) ^ 0x80u) | ((c2 & 0xc0u) ^ 0x80u)) != 0u) { return 0; }
                dst[out++] = c0;
                dst[out++] = c1;
                dst[out++] = c2;
                i += 3u;
            }
            continue;
        }
        if (b0 >= 0xc2u && b0 <= 0xdfu) {
            if (src_len - i < 2u || expected_dst_len - out < 2u) { return 0; }
            const uint8_t b1 = src[i + 1u];
            if ((b1 & 0xc0u) != 0x80u) { return 0; }
            dst[out++] = b0;
            dst[out++] = b1;
            i += 2u;
            continue;
        }
        if (b0 >= 0xe0u && b0 <= 0xefu) {
            if (src_len - i < 3u || expected_dst_len - out < 3u) { return 0; }
            const uint8_t b1 = src[i + 1u];
            const uint8_t b2 = src[i + 2u];
            if ((b1 & 0xc0u) != 0x80u || (b2 & 0xc0u) != 0x80u ||
                (b0 == 0xe0u && b1 < 0xa0u) ||
                (b0 == 0xedu && b1 > 0x9fu)) { return 0; }
            dst[out++] = b0;
            dst[out++] = b1;
            dst[out++] = b2;
            i += 3u;
            continue;
        }
        if (b0 >= 0xf0u && b0 <= 0xf4u) {
            if (src_len - i < 4u || expected_dst_len - out < 4u) { return 0; }
            const uint8_t b1 = src[i + 1u];
            const uint8_t b2 = src[i + 2u];
            const uint8_t b3 = src[i + 3u];
            if ((b1 & 0xc0u) != 0x80u || (b2 & 0xc0u) != 0x80u || (b3 & 0xc0u) != 0x80u ||
                (b0 == 0xf0u && b1 < 0x90u) || (b0 == 0xf4u && b1 > 0x8fu)) { return 0; }
            dst[out++] = b0;
            dst[out++] = b1;
            dst[out++] = b2;
            dst[out++] = b3;
            i += 4u;
            continue;
        }
        return 0;
    }
    return out == expected_dst_len ? 1 : 0;
}

typedef struct {
    uint32_t fc;
    uint32_t fc_len;
    uint32_t bucket_key_count;
    uint32_t max_key_len;
    uint32_t expected_first_key;
    uint32_t expected_first_key_len;
    uint32_t next_first_key;
    uint32_t next_first_key_len;
    uint32_t has_next_bucket;
    uint32_t query_bytes;
    uint32_t query_offsets;
    uint32_t query_count;
    uint32_t out_local_ids;
    uint32_t prev_key_buf;
    uint32_t prev_key_cap;
    uint32_t skip_validation;
} QuerySortedFcBucketExactRequest;

_Static_assert(sizeof(QuerySortedFcBucketExactRequest) == 16 * sizeof(uint32_t), "QuerySortedFcBucketExactRequest ABI");

/* Streaming exact lookup inside one front-coded sorted key bucket using only a
 * single prev_key buffer (zero full-bucket allocation, zero -2 retry).
 * query_count queries MUST be strictly ascending unsigned byte order.
 * out_local_ids[q] receives local index [0..bucket_key_count-1] or 0xffffffffu.
 * Returns number of matched queries (>= 0), or -1 on malformed bucket input. */
int32_t querySortedFcBucketExact(const QuerySortedFcBucketExactRequest* req) {
    const uint8_t* const fc = (const uint8_t*)(uintptr_t)req->fc;
    const uint32_t fc_len = req->fc_len;
    const uint32_t bucket_key_count = req->bucket_key_count;
    const uint32_t max_key_len = req->max_key_len;
    const uint8_t* const expected_first_key = (const uint8_t*)(uintptr_t)req->expected_first_key;
    const uint32_t expected_first_key_len = req->expected_first_key_len;
    const uint8_t* const next_first_key = (const uint8_t*)(uintptr_t)req->next_first_key;
    const uint32_t next_first_key_len = req->next_first_key_len;
    const uint32_t has_next_bucket = req->has_next_bucket;
    const uint8_t* const query_bytes = (const uint8_t*)(uintptr_t)req->query_bytes;
    const uint32_t* const query_offsets = (const uint32_t*)(uintptr_t)req->query_offsets;
    const uint32_t query_count = req->query_count;
    uint32_t* const out_local_ids = (uint32_t*)(uintptr_t)req->out_local_ids;
    uint8_t* const prev_key = (uint8_t*)(uintptr_t)req->prev_key_buf;
    const uint32_t prev_key_cap = req->prev_key_cap;
    const int skip_validation = req->skip_validation != 0u;

    if (bucket_key_count == 0u || max_key_len == 0u || query_count == 0u || max_key_len > prev_key_cap) {
        return -1;
    }
    for (uint32_t q = 0u; q < query_count; ++q) {
        out_local_ids[q] = 0xffffffffu;
    }

    uint32_t q_idx = 0u;
    const uint8_t* cur_q = query_bytes + query_offsets[0];
    uint32_t cur_q_len = query_offsets[1] - query_offsets[0];
    int32_t matched = 0;

    uint32_t fc_pos = 0u;
    uint32_t prev_len = 0u;
    uint32_t cur_lcp = 0u;
    for (uint32_t i = 0u; i < bucket_key_count; ++i) {
        if (fc_pos >= fc_len) { return -1; }
        const uint32_t shared = fc[fc_pos++];
        if (i == 0u ? shared != 0u : shared > prev_len) { return -1; }
        if (fc_pos >= fc_len) { return -1; }
        uint32_t suffix_len = fc[fc_pos++];
        if (__builtin_expect(suffix_len >= 0x80u, 0)) {
            suffix_len &= 0x7fu;
            uint32_t shift = 7u;
            for (;;) {
                if (fc_pos >= fc_len || shift > 21u) { return -1; }
                const uint32_t byte = fc[fc_pos++];
                suffix_len |= (byte & 0x7fu) << shift;
                if ((byte & 0x80u) == 0u) { break; }
                shift += 7u;
            }
        }
        const uint32_t key_len = shared + suffix_len;
        if (key_len < shared || key_len == 0u || key_len > max_key_len || suffix_len > fc_len - fc_pos) {
            return -1;
        }
        if (i == 0u) {
            if (suffix_len > 0u) {
                fc_copy_bytes(prev_key, fc + fc_pos, suffix_len);
                fc_pos += suffix_len;
            }
            if (
                key_len != expected_first_key_len ||
                fc_compare_bytes(prev_key, key_len, expected_first_key, expected_first_key_len) != 0
            ) {
                return -1;
            }
            prev_len = key_len;
            uint32_t lcp = 0u;
            while (q_idx < query_count) {
                const uint32_t min_l = prev_len < cur_q_len ? prev_len : cur_q_len;
                while (lcp < min_l && prev_key[lcp] == cur_q[lcp]) { ++lcp; }
                if (lcp == prev_len && lcp == cur_q_len) {
                    out_local_ids[q_idx++] = 0u;
                    ++matched;
                    if (q_idx >= query_count) {
                        if (skip_validation) { return matched; }
                        break;
                    }
                    cur_q = query_bytes + query_offsets[q_idx];
                    cur_q_len = query_offsets[q_idx + 1u] - query_offsets[q_idx];
                    lcp = 0u;
                    continue;
                }
                const int key_gt_q = (lcp == min_l) ? (prev_len > cur_q_len) : (prev_key[lcp] > cur_q[lcp]);
                if (key_gt_q) {
                    ++q_idx;
                    if (q_idx >= query_count) {
                        if (skip_validation) { return matched; }
                        break;
                    }
                    cur_q = query_bytes + query_offsets[q_idx];
                    cur_q_len = query_offsets[q_idx + 1u] - query_offsets[q_idx];
                    lcp = 0u;
                    continue;
                }
                cur_lcp = lcp;
                break;
            }
            continue;
        }
        if (!skip_validation) {
            const uint8_t prev_at_shared = prev_key[shared];
            if (suffix_len == 0u) {
                return -1;
            }
            if (shared != 255u && shared != prev_len && fc[fc_pos] <= prev_at_shared) {
                return -1;
            }
        }
        if (q_idx >= query_count) {
            if (shared == 255u && !skip_validation) {
                const uint32_t cmp_len = prev_len < key_len ? prev_len : key_len;
                uint32_t d = 255u;
                int ok = 0;
                while (d < cmp_len) {
                    const uint8_t nb = fc[fc_pos + (d - 255u)];
                    if (nb != prev_key[d]) {
                        ok = nb > prev_key[d];
                        break;
                    }
                    ++d;
                }
                if (d == cmp_len) { ok = key_len > prev_len; }
                if (!ok) { return -1; }
            }
            if (suffix_len > 0u) {
                fc_copy_key_suffix(prev_key + shared, prev_key_cap - shared, fc + fc_pos, fc_len - fc_pos, suffix_len);
                fc_pos += suffix_len;
            }
            prev_len = key_len;
            continue;
        }
        if (shared == 255u && !skip_validation) {
            const uint32_t cmp_len = prev_len < key_len ? prev_len : key_len;
            uint32_t d = 255u;
            int ok = 0;
            while (d < cmp_len) {
                const uint8_t nb = fc[fc_pos + (d - 255u)];
                if (nb != prev_key[d]) {
                    ok = nb > prev_key[d];
                    break;
                }
                ++d;
            }
            if (d == cmp_len) { ok = key_len > prev_len; }
            if (!ok) { return -1; }
        }
        if (suffix_len > 0u) {
            fc_copy_key_suffix(prev_key + shared, prev_key_cap - shared, fc + fc_pos, fc_len - fc_pos, suffix_len);
            fc_pos += suffix_len;
        }
        prev_len = key_len;

        if (shared > cur_lcp) {
            continue;
        }
        uint32_t lcp = shared < cur_lcp ? shared : cur_lcp;
        while (q_idx < query_count) {
            const uint32_t min_l = prev_len < cur_q_len ? prev_len : cur_q_len;
            while (lcp < min_l && prev_key[lcp] == cur_q[lcp]) { ++lcp; }
            if (lcp == prev_len && lcp == cur_q_len) {
                out_local_ids[q_idx++] = i;
                ++matched;
                if (q_idx >= query_count) {
                    if (skip_validation) { return matched; }
                    break;
                }
                cur_q = query_bytes + query_offsets[q_idx];
                cur_q_len = query_offsets[q_idx + 1u] - query_offsets[q_idx];
                lcp = 0u;
                continue;
            }
            const int key_gt_q = (lcp == min_l) ? (prev_len > cur_q_len) : (prev_key[lcp] > cur_q[lcp]);
            if (key_gt_q) {
                ++q_idx;
                if (q_idx >= query_count) {
                    if (skip_validation) { return matched; }
                    break;
                }
                cur_q = query_bytes + query_offsets[q_idx];
                cur_q_len = query_offsets[q_idx + 1u] - query_offsets[q_idx];
                lcp = 0u;
                continue;
            }
            cur_lcp = lcp;
            break;
        }
    }
    if (fc_pos != fc_len) { return -1; }
    if (has_next_bucket != 0u) {
        if (fc_compare_bytes(prev_key, prev_len, next_first_key, next_first_key_len) >= 0) {
            return -1;
        }
    }
    return matched;
}

typedef struct {
    uint32_t fc;
    uint32_t fc_len;
    uint32_t bucket_key_count;
    uint32_t max_key_len;
    uint32_t expected_first_key;
    uint32_t expected_first_key_len;
    uint32_t next_first_key;
    uint32_t next_first_key_len;
    uint32_t has_next_bucket;
    uint32_t target_local_ids;
    uint32_t target_count;
    uint32_t out_bytes;
    uint32_t out_bytes_cap;
    uint32_t out_offsets;
    uint32_t prev_key_buf;
    uint32_t prev_key_cap;
    uint32_t skip_validation;
} ExtractSortedFcKeysRequest;

_Static_assert(sizeof(ExtractSortedFcKeysRequest) == 17 * sizeof(uint32_t), "ExtractSortedFcKeysRequest ABI");

/* Streaming extraction of specific keys by strictly ascending local IDs inside
 * one front-coded sorted key bucket using only a single prev_key buffer.
 * Returns total bytes written (>= 0), -2 if out_bytes_cap is exceeded, or -1 on
 * malformed input. */
int32_t extractSortedFcKeysByLocalIds(const ExtractSortedFcKeysRequest* req) {
    const uint8_t* const fc = (const uint8_t*)(uintptr_t)req->fc;
    const uint32_t fc_len = req->fc_len;
    const uint32_t bucket_key_count = req->bucket_key_count;
    const uint32_t max_key_len = req->max_key_len;
    const uint8_t* const expected_first_key = (const uint8_t*)(uintptr_t)req->expected_first_key;
    const uint32_t expected_first_key_len = req->expected_first_key_len;
    const uint8_t* const next_first_key = (const uint8_t*)(uintptr_t)req->next_first_key;
    const uint32_t next_first_key_len = req->next_first_key_len;
    const uint32_t has_next_bucket = req->has_next_bucket;
    const uint32_t* const target_local_ids = (const uint32_t*)(uintptr_t)req->target_local_ids;
    const uint32_t target_count = req->target_count;
    uint8_t* const out_bytes = (uint8_t*)(uintptr_t)req->out_bytes;
    const uint32_t out_bytes_cap = req->out_bytes_cap;
    uint32_t* const out_offsets = (uint32_t*)(uintptr_t)req->out_offsets;
    uint8_t* const prev_key = (uint8_t*)(uintptr_t)req->prev_key_buf;
    const uint32_t prev_key_cap = req->prev_key_cap;
    const int skip_validation = req->skip_validation != 0u;

    if (bucket_key_count == 0u || max_key_len == 0u || target_count == 0u || max_key_len > prev_key_cap) {
        return -1;
    }
    for (uint32_t t = 0u; t < target_count; ++t) {
        if (target_local_ids[t] >= bucket_key_count) { return -1; }
        if (t > 0u && target_local_ids[t] <= target_local_ids[t - 1u]) { return -1; }
    }

    uint32_t t_idx = 0u;
    uint32_t out_pos = 0u;
    uint32_t fc_pos = 0u;
    uint32_t prev_len = 0u;
    for (uint32_t i = 0u; i < bucket_key_count; ++i) {
        if (fc_pos >= fc_len) { return -1; }
        const uint32_t shared = fc[fc_pos++];
        if (i == 0u ? shared != 0u : shared > prev_len) { return -1; }
        if (fc_pos >= fc_len) { return -1; }
        uint32_t suffix_len = fc[fc_pos++];
        if (__builtin_expect(suffix_len >= 0x80u, 0)) {
            suffix_len &= 0x7fu;
            uint32_t shift = 7u;
            for (;;) {
                if (fc_pos >= fc_len || shift > 21u) { return -1; }
                const uint32_t byte = fc[fc_pos++];
                suffix_len |= (byte & 0x7fu) << shift;
                if ((byte & 0x80u) == 0u) { break; }
                shift += 7u;
            }
        }
        const uint32_t key_len = shared + suffix_len;
        if (key_len < shared || key_len == 0u || key_len > max_key_len || suffix_len > fc_len - fc_pos) {
            return -1;
        }
        if (i == 0u) {
            if (suffix_len > 0u) {
                fc_copy_bytes(prev_key, fc + fc_pos, suffix_len);
                fc_pos += suffix_len;
            }
            if (
                key_len != expected_first_key_len ||
                fc_compare_bytes(prev_key, key_len, expected_first_key, expected_first_key_len) != 0
            ) {
                return -1;
            }
            prev_len = key_len;
        } else {
            if (!skip_validation) {
                if (suffix_len == 0u) { return -1; }
                if (shared == 255u) {
                    const uint32_t cmp_len = prev_len < key_len ? prev_len : key_len;
                    uint32_t d = 255u;
                    int ok = 0;
                    while (d < cmp_len) {
                        const uint8_t nb = fc[fc_pos + (d - 255u)];
                        if (nb != prev_key[d]) {
                            ok = nb > prev_key[d];
                            break;
                        }
                        ++d;
                    }
                    if (d == cmp_len) { ok = key_len > prev_len; }
                    if (!ok) { return -1; }
                } else if (shared != prev_len && fc[fc_pos] <= prev_key[shared]) {
                    return -1;
                }
            }
            if (suffix_len > 0u) {
                fc_copy_key_suffix(prev_key + shared, prev_key_cap - shared, fc + fc_pos, fc_len - fc_pos, suffix_len);
                fc_pos += suffix_len;
            }
            prev_len = key_len;
        }
        if (t_idx < target_count && i == target_local_ids[t_idx]) {
            if (out_pos > out_bytes_cap || key_len > out_bytes_cap - out_pos) { return -2; }
            out_offsets[t_idx] = out_pos;
            fc_copy_bytes(out_bytes + out_pos, prev_key, key_len);
            out_pos += key_len;
            ++t_idx;
            if (t_idx == target_count && skip_validation) {
                if (out_pos > 0x7fffffffu) { return -2; }
                out_offsets[target_count] = out_pos;
                return (int32_t)out_pos;
            }
        }
    }
    if (fc_pos != fc_len) { return -1; }
    if (has_next_bucket != 0u) {
        if (fc_compare_bytes(prev_key, prev_len, next_first_key, next_first_key_len) >= 0) {
            return -1;
        }
    }
    if (t_idx != target_count || out_pos > 0x7fffffffu) { return -1; }
    out_offsets[target_count] = out_pos;
    return (int32_t)out_pos;
}

typedef struct {
    uint32_t cols_buf;
    uint32_t cols_len;
    uint32_t row_count;
    uint32_t key_count;
    uint32_t reading_rows_count;
    uint32_t no_readings;
    uint32_t sequence_count;
    uint32_t uniform_sequence;
    uint32_t skip_row_validation;
    uint32_t matched_keys;
    uint32_t matched_qidx;
    uint32_t matched_count;
    uint32_t out_expr_rows;
    uint32_t out_read_rows;
    uint32_t out_counts;
    uint32_t seq_scratch;
} QuerySortedFcColumnsRequest;

_Static_assert(sizeof(QuerySortedFcColumnsRequest) == 16 * sizeof(uint32_t), "QuerySortedFcColumnsRequest ABI");

/* Decodes delta-encoded SORTED_FC base columns in place (key_lengths_bytes = 0),
 * optionally validates every row and sequence invariant, and matches pre-resolved
 * unique keyIds using SIMD128 scans. Returns 1 on success, 0 on invalid input. */
int32_t querySortedFcColumns(const QuerySortedFcColumnsRequest* req) {
    uint8_t* const cols_buf = (uint8_t*)(uintptr_t)req->cols_buf;
    const uint32_t cols_len = req->cols_len;
    const uint32_t row_count = req->row_count;
    const uint32_t key_count = req->key_count;
    const int no_readings = req->no_readings != 0u;
    const uint32_t uniform_sequence_flags = req->uniform_sequence;
    const int uniform_sequence = (uniform_sequence_flags & BASE_SEQ_FLAG_UNIFORM) != 0u;
    const int delta_sequence_keys = (uniform_sequence_flags & BASE_SEQ_FLAG_DELTA_KEYS) != 0u;
    const int skip_validation = req->skip_row_validation != 0u;
    const uint32_t sequence_count = req->sequence_count;
    const uint32_t matched_count = req->matched_count;
    uint32_t* const out_counts = (uint32_t*)(uintptr_t)req->out_counts;

    const uint32_t col_count = 1u + (no_readings ? 0u : 1u) + (uniform_sequence ? 0u : 1u);
    if (row_count == 0u || row_count >= MISSING || key_count == 0u || key_count >= MISSING) {
        return 0;
    }
    if (row_count > cols_len / (2u * col_count)) {
        return 0;
    }
    const uint32_t used_cols_bytes = row_count * (2u * col_count);
    const uint32_t seq_pad = (4u - (used_cols_bytes & 3u)) & 3u;
    if (seq_pad > cols_len - used_cols_bytes) {
        return 0;
    }
    const uint32_t seq_off = used_cols_bytes + seq_pad;
    const uint32_t seq_tail = cols_len - seq_off;
    if (sequence_count > (seq_tail >> 2u)) {
        return 0;
    }
    if (delta_sequence_keys && !uniform_sequence &&
        ((seq_tail & 3u) != 0u || (seq_tail >> 2u) != sequence_count)) {
        return 0;
    }

    if (matched_count == 0u && skip_validation) {
        out_counts[0] = 0u;
        out_counts[1] = 0u;
        out_counts[2] = 0u;
        return 1;
    }

    if (!decode_base_column_deltas(cols_buf, cols_len, 0u, row_count, no_readings, uniform_sequence_flags)) {
        return 0;
    }

    const uint16_t* const expression_keys = (const uint16_t*)cols_buf;
    const uint16_t* const reading_keys = no_readings ? (const uint16_t*)0 : (expression_keys + row_count);
    const uint16_t* const sequence_row_keys = uniform_sequence ?
        (const uint16_t*)0 :
        (expression_keys + (no_readings ? row_count : row_count * 2u));
    const int32_t* const sequence_keys = (const int32_t*)(cols_buf + seq_off);

    uint8_t* const seq_used = (!uniform_sequence && !skip_validation && sequence_count > 0u) ?
        (uint8_t*)(uintptr_t)req->seq_scratch : (uint8_t*)0;

    if (!skip_validation) {
        if (uniform_sequence) {
            if (sequence_count > 1u || (sequence_count == 1u && sequence_keys[0] < 0)) { return 0; }
        } else if (sequence_count > 0u) {
            int strictly_increasing = delta_sequence_keys && sequence_keys[0] >= 0;
            if (strictly_increasing) {
                for (uint32_t k = 1u; k < sequence_count; ++k) {
                    if (sequence_keys[k] <= sequence_keys[k - 1u]) {
                        strictly_increasing = 0;
                        break;
                    }
                }
            }
            if (!strictly_increasing) {
                uint32_t seq_slots = 1u;
                while (seq_slots < (sequence_count + 3u) / 4u) { seq_slots <<= 1u; }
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
            for (uint32_t k = 0u; k < sequence_count; ++k) { seq_used[k] = 0u; }
        }
    }

    if (matched_count == 0u) {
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
        out_counts[0] = 0u;
        out_counts[1] = 0u;
        out_counts[2] = 0u;
        return 1;
    }

    const uint16_t* const matched_keys = (const uint16_t*)(uintptr_t)req->matched_keys;
    const uint16_t* const matched_qidx = (const uint16_t*)(uintptr_t)req->matched_qidx;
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
            uint32_t m = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(wasm_v128_load(expression_keys + row), tvec));
            while (m != 0u) {
                const uint32_t bit = (uint32_t)__builtin_ctz(m);
                out_expr_rows[expr_matches++] = qtag | (row + bit);
                m &= m - 1u;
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
                uint32_t m = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(wasm_v128_load(reading_keys + row), tvec));
                while (m != 0u) {
                    const uint32_t bit = (uint32_t)__builtin_ctz(m);
                    out_read_rows[read_matches++] = qtag | (row + bit);
                    m &= m - 1u;
                }
            }
#endif
            for (; row < row_count; ++row) {
                if (reading_keys[row] == target) {
                    out_read_rows[read_matches++] = qtag | row;
                }
            }
        }
    } else if (matched_count == 2u && skip_validation) {
        const uint16_t t0 = matched_keys[0];
        const uint16_t t1 = matched_keys[1];
        const uint32_t qtag0 = ((uint32_t)matched_qidx[0]) << 16u;
        const uint32_t qtag1 = ((uint32_t)matched_qidx[1]) << 16u;
        uint32_t row = 0u;
#ifdef __wasm_simd128__
        const v128_t tvec0 = wasm_u16x8_splat(t0);
        const v128_t tvec1 = wasm_u16x8_splat(t1);
        for (; row + 8u <= row_count; row += 8u) {
            const v128_t v = wasm_v128_load(expression_keys + row);
            const uint32_t m0 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec0));
            const uint32_t m1 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec1));
            uint32_t m = m0 | m1;
            while (m != 0u) {
                const uint32_t bit = (uint32_t)__builtin_ctz(m);
                const uint32_t bit_mask = 1u << bit;
                out_expr_rows[expr_matches++] = ((m0 & bit_mask) != 0u ? qtag0 : qtag1) | (row + bit);
                m &= m - 1u;
            }
        }
#endif
        for (; row < row_count; ++row) {
            const uint16_t ek = expression_keys[row];
            if (ek == t0) {
                out_expr_rows[expr_matches++] = qtag0 | row;
            } else if (ek == t1) {
                out_expr_rows[expr_matches++] = qtag1 | row;
            }
        }
        if (!no_readings) {
            row = 0u;
#ifdef __wasm_simd128__
            for (; row + 8u <= row_count; row += 8u) {
                const v128_t v = wasm_v128_load(reading_keys + row);
                const uint32_t m0 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec0));
                const uint32_t m1 = (uint32_t)wasm_i16x8_bitmask(wasm_i16x8_eq(v, tvec1));
                uint32_t m = m0 | m1;
                while (m != 0u) {
                    const uint32_t bit = (uint32_t)__builtin_ctz(m);
                    const uint32_t bit_mask = 1u << bit;
                    out_read_rows[read_matches++] = ((m0 & bit_mask) != 0u ? qtag0 : qtag1) | (row + bit);
                    m &= m - 1u;
                }
            }
#endif
            for (; row < row_count; ++row) {
                const uint16_t rk = reading_keys[row];
                if (rk == t0) {
                    out_read_rows[read_matches++] = qtag0 | row;
                } else if (rk == t1) {
                    out_read_rows[read_matches++] = qtag1 | row;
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
    } else if (matched_count >= 3u && matched_count <= 254u && skip_validation && key_count <= 65535u && req->seq_scratch != 0u) {
        uint8_t* const lut = (uint8_t*)(uintptr_t)req->seq_scratch;
        for (uint32_t k = 0u; k < key_count; ++k) { lut[k] = 0xffu; }
        for (uint32_t m = 0u; m < matched_count; ++m) { lut[matched_keys[m]] = (uint8_t)m; }
        for (uint32_t row = 0u; row < row_count; ++row) {
            const uint8_t em = lut[expression_keys[row]];
            if (em != 0xffu) {
                out_expr_rows[expr_matches++] = (((uint32_t)matched_qidx[em]) << 16u) | row;
            }
        }
        if (!no_readings) {
            for (uint32_t row = 0u; row < row_count; ++row) {
                const uint32_t rk = reading_keys[row];
                if (rk != MISSING) {
                    const uint8_t rm = lut[rk];
                    if (rm != 0xffu) {
                        out_read_rows[read_matches++] = (((uint32_t)matched_qidx[rm]) << 16u) | row;
                    }
                }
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
