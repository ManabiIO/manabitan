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
#if defined(__wasm_simd128__)
#include <wasm_simd128.h>
#endif

#define WASM_PAGE_SIZE 65536u
#define FNV1A_OFFSET 0x811c9dc5u
#define MIX_OFFSET 0x9e3779b9u
#define MAX_JSON_NESTING 256u
#define EXPERIMENT_BANK_SPANS 1u
#define EXPERIMENT_NATIVE_ESCAPED_KEYS 2u
#define EXPERIMENT_VALIDATED_GLOSSARY_REUSE 4u
#define EXPERIMENT_GLOBAL_EXACT_CONTENT_REUSE 8u
#define EXPERIMENT_FAST_GLOSSARY_NORMALIZATION 16u
#define VALIDATED_GLOSSARY_REUSE_PROBE_BUDGET 4u
#define VALIDATED_GLOSSARY_REUSE_ADMISSION_MATCHES 4u
#define VALIDATED_GLOSSARY_REUSE_MIN_PREVIOUS_BYTES 128u
#define INTERLEAVED_GLOSSARY_MAX_PREVIOUS_BYTES 4096u
#define INTERLEAVED_GLOSSARY_MAX_SEPARATOR_BYTES 512u
/* Key lengths use every uint16 value; the null sentinel applies to IDs only. */
#define MAX_INTERNED_KEY_BYTES 0xffffu
#ifndef RECENT_CONTENT_DEDUP_WINDOW
#define RECENT_CONTENT_DEDUP_WINDOW 8u
#endif

extern unsigned char __heap_base;

static uint32_t heap_ptr = 0u;
static uint32_t last_parse_capacity = 0u;
static uint32_t last_content_capacity = 0u;

void* memset(void* dest, int value, unsigned long count) {
    __builtin_memset(dest, value, count);
    return dest;
}

void* memcpy(void* dest, const void* source, unsigned long count) {
    __builtin_memcpy(dest, source, count);
    return dest;
}

int32_t term_bank_inflate(const uint8_t* input, uint32_t input_length, uint8_t* output, uint32_t output_length);
static uint32_t crc32_table[16][256];
static uint32_t crc32_table_initialized = 0u;

static inline uint32_t crc32_read_u32_le(const uint8_t* data) {
    uint32_t value;
    __builtin_memcpy(&value, data, sizeof(value));
    return value;
}

/* Apply a polynomial operator in the reflected IEEE CRC representation. The
 * identity is bit 31; one step multiplies by x modulo the CRC polynomial. */
static __attribute__((noinline)) uint32_t crc32_multiply_mod(uint32_t a, uint32_t b) {
    uint32_t result = 0u;
    for (uint32_t i = 0u; i < 32u; ++i) {
        result ^= b & (uint32_t)((int32_t)a >> 31);
        a <<= 1u;
        b = (b >> 1u) ^ ((uint32_t)(-(int32_t)(b & 1u)) & 0xedb88320u);
    }
    return result;
}

typedef struct {
    uint32_t length;
    uint32_t table[4][256];
} Crc32Shift;

typedef struct {
    uint32_t length;
    uint32_t table[8][16];
} Crc32NibbleShift;

static void crc32_prepare_nibble_shift(Crc32NibbleShift* shift, uint32_t length, uint32_t factor) {
    uint32_t basis[32];
    basis[31] = factor;
    for (uint32_t i = 31u; i > 0u; --i) {
        const uint32_t prev = basis[i];
        basis[i - 1u] = (prev >> 1u) ^ ((uint32_t)(-(int32_t)(prev & 1u)) & 0xedb88320u);
    }
    for (uint32_t nib = 0u; nib < 8u; ++nib) {
        const uint32_t b0 = basis[nib * 4u];
        const uint32_t b1 = basis[nib * 4u + 1u];
        const uint32_t b2 = basis[nib * 4u + 2u];
        const uint32_t b3 = basis[nib * 4u + 3u];
        uint32_t* const t = shift->table[nib];
        t[0] = 0u;
        t[1] = b0;
        t[2] = b1;
        t[3] = b0 ^ b1;
        t[4] = b2;
        t[5] = b2 ^ b0;
        t[6] = b2 ^ b1;
        t[7] = b2 ^ b0 ^ b1;
        t[8] = b3;
        t[9] = b3 ^ b0;
        t[10] = b3 ^ b1;
        t[11] = b3 ^ b0 ^ b1;
        t[12] = b3 ^ b2;
        t[13] = b3 ^ b2 ^ b0;
        t[14] = b3 ^ b2 ^ b1;
        t[15] = b3 ^ b2 ^ b0 ^ b1;
    }
    shift->length = length;
}

static inline uint32_t crc32_nibble_shift(const Crc32NibbleShift* shift, uint32_t crc) {
    return shift->table[0][crc & 15u] ^
        shift->table[1][(crc >> 4u) & 15u] ^
        shift->table[2][(crc >> 8u) & 15u] ^
        shift->table[3][(crc >> 12u) & 15u] ^
        shift->table[4][(crc >> 16u) & 15u] ^
        shift->table[5][(crc >> 20u) & 15u] ^
        shift->table[6][(crc >> 24u) & 15u] ^
        shift->table[7][(crc >> 28u) & 15u];
}

// These powers depend only on the CRC polynomial, not on imported content.
// Build them once instead of repeating the same squarings for every length.
static uint32_t crc32_shift_powers[32];
static uint32_t crc32_shift_powers_initialized;

static uint32_t crc32_shift_factor(uint32_t length) {
    if (crc32_shift_powers_initialized == 0u) {
        crc32_shift_powers[0] = 0x00800000u; /* x^8: advance one byte. */
        for (uint32_t i = 1u; i < 32u; ++i) {
            crc32_shift_powers[i] = crc32_multiply_mod(crc32_shift_powers[i - 1u], crc32_shift_powers[i - 1u]);
        }
        crc32_shift_powers_initialized = 1u;
    }
    uint32_t factor = 0x80000000u;
    for (uint32_t remaining = length, bit = 0u; remaining != 0u; remaining >>= 1u, ++bit) {
        if ((remaining & 1u) != 0u) { factor = crc32_multiply_mod(factor, crc32_shift_powers[bit]); }
    }
    return factor;
}

static void crc32_prepare_shift(Crc32Shift* shift, uint32_t length) {
    const uint32_t factor = crc32_shift_factor(length);
    uint32_t basis[32];
    basis[31] = factor;
    for (uint32_t i = 31u; i > 0u; --i) {
        const uint32_t previous = basis[i];
        basis[i - 1u] = (previous >> 1u) ^ ((previous & 1u) != 0u ? 0xedb88320u : 0u);
    }
    for (uint32_t byte_idx = 0u; byte_idx < 4u; ++byte_idx) {
        shift->table[byte_idx][0] = 0u;
        for (uint32_t value = 1u; value < 256u; ++value) {
            const uint32_t bit = (uint32_t)__builtin_ctz(value);
            shift->table[byte_idx][value] =
                shift->table[byte_idx][value & (value - 1u)] ^ basis[byte_idx * 8u + bit];
        }
    }
    shift->length = length;
}

static inline uint32_t crc32_shift(const Crc32Shift* shift, uint32_t crc) {
    return shift->table[0][crc & 0xffu] ^
        shift->table[1][(crc >> 8u) & 0xffu] ^
        shift->table[2][(crc >> 16u) & 0xffu] ^
        shift->table[3][crc >> 24u];
}

static __attribute__((always_inline)) inline uint32_t crc32_step16(const uint8_t* data, uint32_t crc) {
    const uint32_t first = crc32_read_u32_le(data);
    const uint32_t second = crc32_read_u32_le(data + 4u);
    const uint32_t third = crc32_read_u32_le(data + 8u);
    const uint32_t fourth = crc32_read_u32_le(data + 12u);
    crc ^= first;
    return
        crc32_table[15][crc & 0xffu] ^
        crc32_table[14][(crc >> 8u) & 0xffu] ^
        crc32_table[13][(crc >> 16u) & 0xffu] ^
        crc32_table[12][crc >> 24u] ^
        crc32_table[11][second & 0xffu] ^
        crc32_table[10][(second >> 8u) & 0xffu] ^
        crc32_table[9][(second >> 16u) & 0xffu] ^
        crc32_table[8][second >> 24u] ^
        crc32_table[7][third & 0xffu] ^
        crc32_table[6][(third >> 8u) & 0xffu] ^
        crc32_table[5][(third >> 16u) & 0xffu] ^
        crc32_table[4][third >> 24u] ^
        crc32_table[3][fourth & 0xffu] ^
        crc32_table[2][(fourth >> 8u) & 0xffu] ^
        crc32_table[1][(fourth >> 16u) & 0xffu] ^
        crc32_table[0][fourth >> 24u];
}

static __attribute__((always_inline)) inline uint32_t crc32_tail_bytes(const uint8_t* data, uint32_t length, uint32_t offset, uint32_t crc) {
    if (length - offset >= 8u) {
        const uint32_t lo = crc ^ crc32_read_u32_le(data + offset);
        const uint32_t hi = crc32_read_u32_le(data + offset + 4u);
        crc = crc32_table[7][lo & 0xffu] ^ crc32_table[6][(lo >> 8u) & 0xffu] ^
            crc32_table[5][(lo >> 16u) & 0xffu] ^ crc32_table[4][lo >> 24u] ^
            crc32_table[3][hi & 0xffu] ^ crc32_table[2][(hi >> 8u) & 0xffu] ^
            crc32_table[1][(hi >> 16u) & 0xffu] ^ crc32_table[0][hi >> 24u];
        offset += 8u;
    }
    if (length - offset >= 4u) {
        crc ^= crc32_read_u32_le(data + offset);
        crc = crc32_table[3][crc & 0xffu] ^ crc32_table[2][(crc >> 8u) & 0xffu] ^
            crc32_table[1][(crc >> 16u) & 0xffu] ^ crc32_table[0][crc >> 24u];
        offset += 4u;
    }
    while (offset < length) {
        crc = (crc >> 8u) ^ crc32_table[0][(crc ^ data[offset++]) & 0xffu];
    }
    return crc;
}

/* Four interleaved eight-byte lanes using scalar uint32 splits cover medium
 * spans (>= 64 B) cleanly in registers. SIMD uses transposed nibble
 * lookups for 1–32 KiB spans and contiguous vector folding above that. */
static uint32_t crc32_braid4_table[8][256];
static uint32_t crc32_braid4_initialized = 0u;

static __attribute__((always_inline)) inline uint32_t crc32_word8_u32(
    uint32_t lo, uint32_t hi, uint32_t table[8][256]
) {
    return table[7][lo & 0xffu] ^
        table[6][(lo >> 8u) & 0xffu] ^
        table[5][(lo >> 16u) & 0xffu] ^
        table[4][lo >> 24u] ^
        table[3][hi & 0xffu] ^
        table[2][(hi >> 8u) & 0xffu] ^
        table[1][(hi >> 16u) & 0xffu] ^
        table[0][hi >> 24u];
}

#if defined(__wasm_simd128__)
static v128_t crc32_simd_lo0, crc32_simd_lo1, crc32_simd_lo2, crc32_simd_lo3;
static v128_t crc32_simd_hi0, crc32_simd_hi1, crc32_simd_hi2, crc32_simd_hi3;
static Crc32Shift crc32_shift_32;
static Crc32Shift crc32_shift_64;
static Crc32Shift crc32_shift_512;
static v128_t crc32_simd_tile_a[64];
static v128_t crc32_simd_tile_b[64];
static uint32_t crc32_simd_initialized = 0u;

static void crc32_ensure_simd_tables(void) {
    if (crc32_simd_initialized != 0u) { return; }
    uint8_t b_lo[4][16];
    uint8_t b_hi[4][16];
    for (uint32_t n = 0u; n < 16u; ++n) {
        const uint32_t vl = crc32_table[0][n];
        const uint32_t vh = crc32_table[0][n << 4u];
        for (uint32_t k = 0u; k < 4u; ++k) {
            b_lo[k][n] = (uint8_t)(vl >> (k * 8u));
            b_hi[k][n] = (uint8_t)(vh >> (k * 8u));
        }
    }
    crc32_simd_lo0 = wasm_v128_load(b_lo[0]);
    crc32_simd_lo1 = wasm_v128_load(b_lo[1]);
    crc32_simd_lo2 = wasm_v128_load(b_lo[2]);
    crc32_simd_lo3 = wasm_v128_load(b_lo[3]);
    crc32_simd_hi0 = wasm_v128_load(b_hi[0]);
    crc32_simd_hi1 = wasm_v128_load(b_hi[1]);
    crc32_simd_hi2 = wasm_v128_load(b_hi[2]);
    crc32_simd_hi3 = wasm_v128_load(b_hi[3]);
    crc32_prepare_shift(&crc32_shift_32, 32u);
    crc32_prepare_shift(&crc32_shift_64, 64u);
    crc32_prepare_shift(&crc32_shift_512, 512u);
    crc32_simd_initialized = 1u;
}

#define CRC32_TRANSPOSE_4X4_8(a, b, c, d) do { \
    v128_t t0_ = wasm_i8x16_shuffle(a, b, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23); \
    v128_t t1_ = wasm_i8x16_shuffle(a, b, 8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31); \
    v128_t t2_ = wasm_i8x16_shuffle(c, d, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23); \
    v128_t t3_ = wasm_i8x16_shuffle(c, d, 8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31); \
    a = wasm_i16x8_shuffle(t0_, t2_, 0, 8, 1, 9, 2, 10, 3, 11); \
    b = wasm_i16x8_shuffle(t0_, t2_, 4, 12, 5, 13, 6, 14, 7, 15); \
    c = wasm_i16x8_shuffle(t1_, t3_, 0, 8, 1, 9, 2, 10, 3, 11); \
    d = wasm_i16x8_shuffle(t1_, t3_, 4, 12, 5, 13, 6, 14, 7, 15); \
} while (0)

#define CRC32_STORE_QUAD(dst, base, x0, x1, x2, x3) do { \
    v128_t u0_ = wasm_i32x4_shuffle(x0, x1, 0, 4, 1, 5); \
    v128_t u1_ = wasm_i32x4_shuffle(x0, x1, 2, 6, 3, 7); \
    v128_t u2_ = wasm_i32x4_shuffle(x2, x3, 0, 4, 1, 5); \
    v128_t u3_ = wasm_i32x4_shuffle(x2, x3, 2, 6, 3, 7); \
    (dst)[(base) + 0u] = wasm_i64x2_shuffle(u0_, u2_, 0, 2); \
    (dst)[(base) + 1u] = wasm_i64x2_shuffle(u0_, u2_, 1, 3); \
    (dst)[(base) + 2u] = wasm_i64x2_shuffle(u1_, u3_, 0, 2); \
    (dst)[(base) + 3u] = wasm_i64x2_shuffle(u1_, u3_, 1, 3); \
} while (0)

static __attribute__((noinline)) void crc32_simd_transpose16(
    const uint8_t* d, uint32_t stride, uint32_t count16, v128_t* out
) {
    for (uint32_t t = 0u; t < count16; ++t, d += 16u, out += 16u) {
        v128_t r0 = wasm_v128_load(d + 0u * stride);
        v128_t r1 = wasm_v128_load(d + 1u * stride);
        v128_t r2 = wasm_v128_load(d + 2u * stride);
        v128_t r3 = wasm_v128_load(d + 3u * stride);
        v128_t r4 = wasm_v128_load(d + 4u * stride);
        v128_t r5 = wasm_v128_load(d + 5u * stride);
        v128_t r6 = wasm_v128_load(d + 6u * stride);
        v128_t r7 = wasm_v128_load(d + 7u * stride);
        v128_t r8 = wasm_v128_load(d + 8u * stride);
        v128_t r9 = wasm_v128_load(d + 9u * stride);
        v128_t r10 = wasm_v128_load(d + 10u * stride);
        v128_t r11 = wasm_v128_load(d + 11u * stride);
        v128_t r12 = wasm_v128_load(d + 12u * stride);
        v128_t r13 = wasm_v128_load(d + 13u * stride);
        v128_t r14 = wasm_v128_load(d + 14u * stride);
        v128_t r15 = wasm_v128_load(d + 15u * stride);
        CRC32_TRANSPOSE_4X4_8(r0, r1, r2, r3);
        CRC32_TRANSPOSE_4X4_8(r4, r5, r6, r7);
        CRC32_TRANSPOSE_4X4_8(r8, r9, r10, r11);
        CRC32_TRANSPOSE_4X4_8(r12, r13, r14, r15);
        CRC32_STORE_QUAD(out, 0u, r0, r4, r8, r12);
        CRC32_STORE_QUAD(out, 4u, r1, r5, r9, r13);
        CRC32_STORE_QUAD(out, 8u, r2, r6, r10, r14);
        CRC32_STORE_QUAD(out, 12u, r3, r7, r11, r15);
    }
}

static __attribute__((noinline)) void crc32_simd_transpose16_ptrs(
    const uint8_t* const ptrs[16], uint32_t off, uint32_t count16, v128_t* out
) {
    for (uint32_t t = 0u; t < count16; ++t, off += 16u, out += 16u) {
        v128_t r0 = wasm_v128_load(ptrs[0] + off);
        v128_t r1 = wasm_v128_load(ptrs[1] + off);
        v128_t r2 = wasm_v128_load(ptrs[2] + off);
        v128_t r3 = wasm_v128_load(ptrs[3] + off);
        v128_t r4 = wasm_v128_load(ptrs[4] + off);
        v128_t r5 = wasm_v128_load(ptrs[5] + off);
        v128_t r6 = wasm_v128_load(ptrs[6] + off);
        v128_t r7 = wasm_v128_load(ptrs[7] + off);
        v128_t r8 = wasm_v128_load(ptrs[8] + off);
        v128_t r9 = wasm_v128_load(ptrs[9] + off);
        v128_t r10 = wasm_v128_load(ptrs[10] + off);
        v128_t r11 = wasm_v128_load(ptrs[11] + off);
        v128_t r12 = wasm_v128_load(ptrs[12] + off);
        v128_t r13 = wasm_v128_load(ptrs[13] + off);
        v128_t r14 = wasm_v128_load(ptrs[14] + off);
        v128_t r15 = wasm_v128_load(ptrs[15] + off);
        CRC32_TRANSPOSE_4X4_8(r0, r1, r2, r3);
        CRC32_TRANSPOSE_4X4_8(r4, r5, r6, r7);
        CRC32_TRANSPOSE_4X4_8(r8, r9, r10, r11);
        CRC32_TRANSPOSE_4X4_8(r12, r13, r14, r15);
        CRC32_STORE_QUAD(out, 0u, r0, r4, r8, r12);
        CRC32_STORE_QUAD(out, 4u, r1, r5, r9, r13);
        CRC32_STORE_QUAD(out, 8u, r2, r6, r10, r14);
        CRC32_STORE_QUAD(out, 12u, r3, r7, r11, r15);
    }
}

static __attribute__((noinline)) void crc32_simd_step32(
    v128_t st[8], const v128_t* a, const v128_t* b, uint32_t count
) {
    const v128_t tl0 = crc32_simd_lo0, tl1 = crc32_simd_lo1;
    const v128_t tl2 = crc32_simd_lo2, tl3 = crc32_simd_lo3;
    const v128_t th0 = crc32_simd_hi0, th1 = crc32_simd_hi1;
    const v128_t th2 = crc32_simd_hi2, th3 = crc32_simd_hi3;
    const v128_t mask0f = wasm_i8x16_splat(0x0f);
    v128_t a0 = st[0], a1 = st[1], a2 = st[2], a3 = st[3];
    v128_t b0 = st[4], b1 = st[5], b2 = st[6], b3 = st[7];
    for (uint32_t i = 0u; i < count; ++i) {
        const v128_t xa = wasm_v128_xor(a0, a[i]);
        const v128_t xb = wasm_v128_xor(b0, b[i]);
        const v128_t xal = wasm_v128_and(xa, mask0f);
        const v128_t xbl = wasm_v128_and(xb, mask0f);
        const v128_t xah = wasm_u8x16_shr(xa, 4);
        const v128_t xbh = wasm_u8x16_shr(xb, 4);
        a0 = wasm_v128_xor(a1, wasm_v128_xor(wasm_i8x16_swizzle(tl0, xal), wasm_i8x16_swizzle(th0, xah)));
        b0 = wasm_v128_xor(b1, wasm_v128_xor(wasm_i8x16_swizzle(tl0, xbl), wasm_i8x16_swizzle(th0, xbh)));
        a1 = wasm_v128_xor(a2, wasm_v128_xor(wasm_i8x16_swizzle(tl1, xal), wasm_i8x16_swizzle(th1, xah)));
        b1 = wasm_v128_xor(b2, wasm_v128_xor(wasm_i8x16_swizzle(tl1, xbl), wasm_i8x16_swizzle(th1, xbh)));
        a2 = wasm_v128_xor(a3, wasm_v128_xor(wasm_i8x16_swizzle(tl2, xal), wasm_i8x16_swizzle(th2, xah)));
        b2 = wasm_v128_xor(b3, wasm_v128_xor(wasm_i8x16_swizzle(tl2, xbl), wasm_i8x16_swizzle(th2, xbh)));
        a3 = wasm_v128_xor(wasm_i8x16_swizzle(tl3, xal), wasm_i8x16_swizzle(th3, xah));
        b3 = wasm_v128_xor(wasm_i8x16_swizzle(tl3, xbl), wasm_i8x16_swizzle(th3, xbh));
    }
    st[0] = a0; st[1] = a1; st[2] = a2; st[3] = a3;
    st[4] = b0; st[5] = b1; st[6] = b2; st[7] = b3;
}

static uint32_t crc32_simd_fold_chunk(
    uint32_t crc, const uint8_t* chunk, uint32_t lane_len, const Crc32Shift* shift
) {
    const v128_t ff = wasm_i8x16_splat((int8_t)0xff);
    v128_t st[8] = {ff, ff, ff, ff, ff, ff, ff, ff};
    const uint32_t step = (lane_len >= 64u) ? 64u : lane_len;
    const uint32_t tiles = step >> 4u;
    for (uint32_t off = 0u; off < lane_len; off += step) {
        crc32_simd_transpose16(chunk + off, lane_len, tiles, crc32_simd_tile_a);
        crc32_simd_transpose16(chunk + 16u * lane_len + off, lane_len, tiles, crc32_simd_tile_b);
        crc32_simd_step32(st, crc32_simd_tile_a, crc32_simd_tile_b, step);
    }
    uint8_t out[8][16];
    for (uint32_t i = 0u; i < 8u; ++i) { wasm_v128_store(out[i], st[i]); }
    for (uint32_t g = 0u; g < 2u; ++g) {
        for (uint32_t j = 0u; j < 16u; ++j) {
            const uint32_t lane_crc = ~(
                (uint32_t)out[g * 4u][j] |
                ((uint32_t)out[g * 4u + 1u][j] << 8u) |
                ((uint32_t)out[g * 4u + 2u][j] << 16u) |
                ((uint32_t)out[g * 4u + 3u][j] << 24u)
            );
            crc = crc32_shift(shift, crc) ^ lane_crc;
        }
    }
    return crc;
}
#endif

static uint32_t crc32_update_braid4_u32(uint32_t init_crc, const uint8_t* data, uint32_t length) {
    if (crc32_braid4_initialized == 0u) {
        for (uint32_t i = 0u; i < 8u; ++i) {
            for (uint32_t bit = 1u; bit < 256u; bit <<= 1u) {
                uint32_t crc = crc32_table[i][bit];
                for (uint32_t k = 8u; k < 32u; ++k) {
                    crc = (crc >> 8u) ^ crc32_table[0][crc & 0xffu];
                }
                for (uint32_t low = 0u; low < bit; ++low) {
                    crc32_braid4_table[i][bit + low] = crc ^ crc32_braid4_table[i][low];
                }
            }
        }
        crc32_braid4_initialized = 1u;
    }
    uint32_t s0 = ~init_crc;
    uint32_t s1 = 0u;
    uint32_t s2 = 0u;
    uint32_t s3 = 0u;
    const uint32_t final_group = (length / 32u - 1u) * 32u;
    const uint8_t* p = data;
    const uint8_t* const end = data + final_group;
    while (p < end) {
        s0 = crc32_word8_u32(crc32_read_u32_le(p) ^ s0, crc32_read_u32_le(p + 4u), crc32_braid4_table);
        s1 = crc32_word8_u32(crc32_read_u32_le(p + 8u) ^ s1, crc32_read_u32_le(p + 12u), crc32_braid4_table);
        s2 = crc32_word8_u32(crc32_read_u32_le(p + 16u) ^ s2, crc32_read_u32_le(p + 20u), crc32_braid4_table);
        s3 = crc32_word8_u32(crc32_read_u32_le(p + 24u) ^ s3, crc32_read_u32_le(p + 28u), crc32_braid4_table);
        p += 32u;
    }
    uint32_t crc = crc32_word8_u32(crc32_read_u32_le(p) ^ s0, crc32_read_u32_le(p + 4u), crc32_table);
    crc = crc32_word8_u32(crc32_read_u32_le(p + 8u) ^ s1 ^ crc, crc32_read_u32_le(p + 12u), crc32_table);
    crc = crc32_word8_u32(crc32_read_u32_le(p + 16u) ^ s2 ^ crc, crc32_read_u32_le(p + 20u), crc32_table);
    crc = crc32_word8_u32(crc32_read_u32_le(p + 24u) ^ s3 ^ crc, crc32_read_u32_le(p + 28u), crc32_table);
    return ~crc32_tail_bytes(data, length, final_group + 32u, crc);
}

static void crc32_ensure_tables(void) {
    if (crc32_table_initialized != 0u) { return; }
    for (uint32_t i = 0u; i < 256u; ++i) {
        uint32_t value = i;
        for (uint32_t bit = 0u; bit < 8u; ++bit) {
            value = (value >> 1u) ^ ((value & 1u) != 0u ? 0xedb88320u : 0u);
        }
        crc32_table[0][i] = value;
    }
    for (uint32_t slice = 1u; slice < 16u; ++slice) {
        for (uint32_t i = 0u; i < 256u; ++i) {
            const uint32_t value = crc32_table[slice - 1u][i];
            crc32_table[slice][i] = (value >> 8u) ^ crc32_table[0][value & 0xffu];
        }
    }
    crc32_table_initialized = 1u;
}

#if defined(__wasm_simd128__)
/* For the IEEE CRC polynomial P = 0x104c11db7,
 * x^203 + x^186 + x^123 + x^85 + x^79 + 1 is divisible by P.
 * Raising to the 128th power preserves this identity over GF(2), so we
 * can eliminate one 16-byte vector by XORing it into the vectors 17,
 * 80, 118, 124 and 203 positions ahead. Gather those contributions from
 * the previous vectors instead of modifying the source. */
static __attribute__((noinline)) uint32_t crc32_fold_vectors(
    uint32_t crc, const uint8_t* data, uint32_t length
) {
    enum { history = 203, tile = 1024 };
    /* Like the transpose tiles, scratch belongs to this synchronous parser
     * instance. Keep it off the stack shared with the fused JSON parser. */
    static v128_t work[history + tile];
    __builtin_memset(work, 0, history * sizeof(v128_t));
    /* The oldest vector contributes only to the first input word. */
    work[0] = wasm_i32x4_make((int32_t)~crc, 0, 0, 0);
    uint32_t count = length / 16u - history;
    while (count != 0u) {
        const uint32_t n = count < tile ? count : tile;
        for (uint32_t i = 0; i < n; ++i) {
            const v128_t a = wasm_v128_xor(work[i], work[i + 79]);
            const v128_t b = wasm_v128_xor(work[i + 85], work[i + 123]);
            const v128_t c = wasm_v128_xor(work[i + 186], wasm_v128_load(data + i * 16u));
            work[i + history] = wasm_v128_xor(wasm_v128_xor(a, b), c);
        }
        data += n * 16u;
        count -= n;
        __builtin_memmove(work, work + n, history * sizeof(v128_t));
    }
    /* Finish with the last 203 input vectors. Only contributions from
     * eliminated vectors apply here. The caller handles any partial vector. */
    for (uint32_t i = 0; i < history; ++i) {
        v128_t v = wasm_v128_xor(work[i], wasm_v128_load(data + i * 16u));
        if (i < 124) { v = wasm_v128_xor(v, work[i + 79]); }
        if (i < 118) { v = wasm_v128_xor(v, work[i + 85]); }
        if (i < 80) { v = wasm_v128_xor(v, work[i + 123]); }
        if (i < 17) { v = wasm_v128_xor(v, work[i + 186]); }
        work[i] = v;
    }
    /* The incoming state was already folded into the first word. */
    return crc32_update_braid4_u32(0xffffffffu, (const uint8_t*)work, history * 16u);
}
#endif

static uint32_t crc32_update_bytes(uint32_t crc, const uint8_t* data, uint32_t length) {
    crc32_ensure_tables();
    uint32_t pos = 0u;
#if defined(__wasm_simd128__)
    if (length >= 32768u) {
        crc = crc32_fold_vectors(crc, data, length);
        pos = length & ~15u;
    } else if (length >= 1024u) {
        crc32_ensure_simd_tables();
        if (length - pos >= 16384u) {
            crc = crc32_simd_fold_chunk(crc, data + pos, 512u, &crc32_shift_512);
            pos += 16384u;
        }
        while (length - pos >= 2048u) {
            crc = crc32_simd_fold_chunk(crc, data + pos, 64u, &crc32_shift_64);
            pos += 2048u;
        }
        if (length - pos >= 1024u) {
            crc = crc32_simd_fold_chunk(crc, data + pos, 32u, &crc32_shift_32);
            pos += 1024u;
        }
    }
#endif
    const uint32_t remaining = length - pos;
    if (remaining >= 64u) {
        return crc32_update_braid4_u32(crc, data + pos, remaining);
    }
    uint32_t raw = ~crc;
    uint32_t offset = 0u;
    const uint8_t* tail = data + pos;
    while (remaining - offset >= 16u) {
        raw = crc32_step16(tail + offset, raw);
        offset += 16u;
    }
    return ~crc32_tail_bytes(tail, remaining, offset, raw);
}

static uint32_t crc32_bytes(const uint8_t* data, uint32_t length) {
    return crc32_update_bytes(0u, data, length);
}

static int crc32_verify_batch_simd32(
    const uint8_t* const* bufs,
    const uint32_t* lens,
    const uint32_t* sigs,
    uint32_t count
) {
#if defined(__wasm_simd128__)
    if (count >= 32u) {
        crc32_ensure_tables();
        crc32_ensure_simd_tables();
        uint32_t base = 0u;
        while (base < count) {
            const uint32_t n = (count - base) > 64u ? 64u : (count - base);
            if (n < 32u) {
                for (uint32_t k = 0u; k < n; ++k) {
                    if (crc32_bytes(bufs[base + k], lens[base + k]) != sigs[base + k]) { return 0; }
                }
                break;
            }
            uint8_t order[64];
            for (uint32_t k = 0u; k < n; ++k) { order[k] = (uint8_t)k; }
            for (uint32_t k = 1u; k < n; ++k) {
                const uint8_t key = order[k];
                const uint32_t klen = lens[base + key];
                uint32_t j = k;
                while (j > 0u && lens[base + order[j - 1u]] < klen) {
                    order[j] = order[j - 1u];
                    --j;
                }
                order[j] = key;
            }
            uint32_t g = 0u;
            for (; g + 32u <= n; g += 32u) {
                const uint32_t min_len = lens[base + order[g + 31u]];
                const uint32_t simd_len = min_len & ~15u;
                if (simd_len < 64u || simd_len > 8192u) {
                    for (uint32_t j = 0u; j < 32u; ++j) {
                        const uint32_t idx = base + order[g + j];
                        if (crc32_bytes(bufs[idx], lens[idx]) != sigs[idx]) { return 0; }
                    }
                    continue;
                }
                const uint8_t* ptrs_a[16];
                const uint8_t* ptrs_b[16];
                for (uint32_t j = 0u; j < 16u; ++j) {
                    ptrs_a[j] = bufs[base + order[g + j]];
                    ptrs_b[j] = bufs[base + order[g + 16u + j]];
                }
                const v128_t ff = wasm_i8x16_splat((int8_t)0xff);
                v128_t st[8] = {ff, ff, ff, ff, ff, ff, ff, ff};
                for (uint32_t off = 0u; off < simd_len; ) {
                    const uint32_t rem = simd_len - off;
                    const uint32_t step = rem >= 64u ? 64u : rem;
                    const uint32_t tiles = step >> 4u;
                    crc32_simd_transpose16_ptrs(ptrs_a, off, tiles, crc32_simd_tile_a);
                    crc32_simd_transpose16_ptrs(ptrs_b, off, tiles, crc32_simd_tile_b);
                    crc32_simd_step32(st, crc32_simd_tile_a, crc32_simd_tile_b, step);
                    off += step;
                }
                uint8_t out[8][16];
                for (uint32_t s = 0u; s < 8u; ++s) { wasm_v128_store(out[s], st[s]); }
                for (uint32_t half = 0u; half < 2u; ++half) {
                    for (uint32_t j = 0u; j < 16u; ++j) {
                        const uint32_t idx = base + order[g + (half << 4u) + j];
                        uint32_t crc = ~(
                            (uint32_t)out[half * 4u][j] |
                            ((uint32_t)out[half * 4u + 1u][j] << 8u) |
                            ((uint32_t)out[half * 4u + 2u][j] << 16u) |
                            ((uint32_t)out[half * 4u + 3u][j] << 24u)
                        );
                        const uint32_t tail_len = lens[idx] - simd_len;
                        if (tail_len > 0u) {
                            crc = crc32_update_bytes(crc, bufs[idx] + simd_len, tail_len);
                        }
                        if (crc != sigs[idx]) { return 0; }
                    }
                }
            }
            for (; g < n; ++g) {
                const uint32_t idx = base + order[g];
                if (crc32_bytes(bufs[idx], lens[idx]) != sigs[idx]) { return 0; }
            }
            base += n;
        }
        return 1;
    }
#endif
    for (uint32_t k = 0u; k < count; ++k) {
        if (crc32_bytes(bufs[k], lens[k]) != sigs[k]) { return 0; }
    }
    return 1;
}

#if defined(TERM_BANK_CRC_TEST)
__attribute__((visibility("default")))
uint32_t term_bank_crc32_test(uint32_t data_ptr, uint32_t length, uint32_t crc) {
    return crc32_update_bytes(crc, (const uint8_t*)(uintptr_t)data_ptr, length);
}
#endif

static int is_json_whitespace(uint8_t value) {
    return value == 0x20u || value == 0x09u || value == 0x0au || value == 0x0du;
}

__attribute__((visibility("default")))
int32_t inflate_and_join_term_banks(
    uint32_t input_ptr,
    uint32_t input_length,
    uint32_t input_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t source_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t bank_spans_ptr,
    uint32_t defer_crc
) {
    if (source_count == 0u || output_capacity < 2u || (defer_crc != 0u && bank_spans_ptr == 0u)) {
        return -1;
    }
    const uint8_t* input = (const uint8_t*)(uintptr_t)input_ptr;
    const uint32_t* input_offsets = (const uint32_t*)(uintptr_t)input_offsets_ptr;
    const uint32_t* compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint32_t* compression_methods = (const uint32_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    uint8_t* output = (uint8_t*)(uintptr_t)output_ptr;
    uint32_t* bank_spans = (uint32_t*)(uintptr_t)bank_spans_ptr;
    const int contiguous_singleton = source_count == 1u && bank_spans_ptr == 0u;
    uint32_t cursor = bank_spans_ptr == 0u ? 1u : 0u;
    uint32_t nonempty_sources = 0u;
    if (bank_spans_ptr == 0u && !contiguous_singleton) { output[0] = '['; }

    for (uint32_t i = 0u; i < source_count; ++i) {
        const uint32_t input_offset = input_offsets[i];
        const uint32_t compressed_length = compressed_lengths[i];
        const uint32_t uncompressed_length = uncompressed_lengths[i];
        if (
            input_offset > input_length ||
            compressed_length > input_length - input_offset ||
            uncompressed_length > output_capacity - cursor
        ) {
            return -1;
        }
        /* Keep the legacy capacity check and align a contiguous singleton
         * so its verified wrapper can serve as the joined array. */
        uint8_t* inflated = output + (contiguous_singleton ? 0u : cursor);
        if (compression_methods[i] == 0u) {
            if (compressed_length != uncompressed_length) {
                return -3;
            }
            memcpy(inflated, input + input_offset, uncompressed_length);
        } else if (compression_methods[i] == 8u) {
            const int32_t status = term_bank_inflate(
                input + input_offset, compressed_length, inflated, uncompressed_length
            );
            if (status != 0) { return status; }
        } else {
            return -1;
        }
        if (defer_crc == 0u && crc32_bytes(inflated, uncompressed_length) != signatures[i]) {
            return -4;
        }

        uint32_t start = 0u;
        uint32_t end = uncompressed_length;
        while (start < end && is_json_whitespace(inflated[start])) { ++start; }
        while (end > start && is_json_whitespace(inflated[end - 1u])) { --end; }
        if (end - start < 2u || inflated[start] != '[' || inflated[end - 1u] != ']') {
            return -5;
        }
        if (bank_spans_ptr != 0u) {
            /* Preserve the CRC-verified bank, including its array wrapper.
             * The parser bounds every token to this bank's logical end. */
            bank_spans[i * 2u] = cursor;
            bank_spans[i * 2u + 1u] = uncompressed_length;
            cursor += uncompressed_length;
            continue;
        }
        ++start;
        --end;
        while (start < end && is_json_whitespace(inflated[start])) { ++start; }
        while (end > start && is_json_whitespace(inflated[end - 1u])) { --end; }
        if (contiguous_singleton) {
            if (start == 1u && end == uncompressed_length - 1u) {
                return (int32_t)uncompressed_length;
            }
            output[0] = '[';
        }
        const uint32_t content_length = end - start;
        if (content_length == 0u) {
            continue;
        }
        if (nonempty_sources > 0u) {
            output[cursor++] = ',';
        }
        /* The interiors can overlap while shifting left. Later compact banks
         * are already in place after the comma replaces their opening bracket. */
        if (output + cursor != inflated + start) {
            __builtin_memmove(output + cursor, inflated + start, content_length);
        }
        cursor += content_length;
        ++nonempty_sources;
    }
    if (bank_spans_ptr != 0u) { return (int32_t)cursor; }
    if (cursor >= output_capacity) {
        return -1;
    }
    output[cursor++] = ']';
    return (int32_t)cursor;
}

/* A final stored DEFLATE block has an exact five-byte envelope. The unused
 * padding bits may have any value, but LEN/NLEN, the complete source length,
 * and the requested output length must all agree before its body is borrowed.
 * Other encodings retain the full inflater's size and trailing-byte checks. */
static const uint8_t* single_stored_deflate_body(
    const uint8_t* input,
    uint32_t compressed_length,
    uint32_t uncompressed_length
) {
    if (
        compressed_length < 5u ||
        compressed_length - 5u != uncompressed_length ||
        uncompressed_length > 0xffffu ||
        (input[0] & 7u) != 1u
    ) {
        return 0;
    }
    const uint32_t length = (uint32_t)input[1] | ((uint32_t)input[2] << 8u);
    const uint32_t inverted_length = (uint32_t)input[3] | ((uint32_t)input[4] << 8u);
    return length == uncompressed_length && inverted_length == (length ^ 0xffffu) ? input + 5u : 0;
}

/* A null output-offset table requests validation only. Stored payloads are
 * checked in place; other DEFLATE streams reuse the same bounded scratch span
 * instead of retaining every decoded image in the batch. */
__attribute__((visibility("default")))
int32_t inflate_zip_media_batch(
    uint32_t input_ptr,
    uint32_t input_length,
    uint32_t input_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t source_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t output_offsets_ptr
) {
    if (source_count == 0u) { return -1; }
    const uint8_t* input = (const uint8_t*)(uintptr_t)input_ptr;
    const uint32_t* input_offsets = (const uint32_t*)(uintptr_t)input_offsets_ptr;
    const uint32_t* compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint32_t* compression_methods = (const uint32_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    uint8_t* output = (uint8_t*)(uintptr_t)output_ptr;
    uint32_t* output_offsets = (uint32_t*)(uintptr_t)output_offsets_ptr;
    const int retain_decoded_sources = output_offsets_ptr != 0u;
    uint32_t cursor = 0u;

    for (uint32_t i = 0u; i < source_count; ++i) {
        const uint32_t input_offset = input_offsets[i];
        const uint32_t compressed_length = compressed_lengths[i];
        const uint32_t uncompressed_length = uncompressed_lengths[i];
        if (
            input_offset > input_length ||
            compressed_length > input_length - input_offset ||
            uncompressed_length > 0x7fffffffu - cursor ||
            (retain_decoded_sources && (
                cursor > output_capacity ||
                uncompressed_length > output_capacity - cursor
            ))
        ) {
            return -1;
        }
        if (retain_decoded_sources) { output_offsets[i] = cursor; }
        uint8_t* inflated = output + (retain_decoded_sources ? cursor : 0u);
        const uint8_t* verified = input + input_offset;
        if (compression_methods[i] == 0u) {
            if (compressed_length != uncompressed_length) { return -3; }
            if (retain_decoded_sources) {
                memcpy(inflated, verified, uncompressed_length);
                verified = inflated;
            }
        } else if (compression_methods[i] == 8u) {
            const uint8_t* stored = retain_decoded_sources ? 0 : single_stored_deflate_body(verified, compressed_length, uncompressed_length);
            if (stored != 0) {
                verified = stored;
            } else {
                if (!retain_decoded_sources && uncompressed_length > output_capacity) { return -1; }
                const int32_t status = term_bank_inflate(verified, compressed_length, inflated, uncompressed_length);
                if (status != 0) { return status; }
                verified = inflated;
            }
        } else {
            return -1;
        }
        if (crc32_bytes(verified, uncompressed_length) != signatures[i]) { return -4; }
        cursor += uncompressed_length;
    }
    return (int32_t)cursor;
}

/* Validates CRC32 of every entry and packs only the tighter of
 * (compressed, uncompressed) contiguous payload bytes with zero ZIP local
 * headers. Entries where uncompressed_length <= compressed_length are stored
 * as method 0 (raw); tighter DEFLATE streams stay method 8 after inflation
 * verification into scratch. */
__attribute__((visibility("default")))
int32_t pack_zip_media_batch(
    uint32_t input_ptr,
    uint32_t input_length,
    uint32_t input_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t source_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t scratch_ptr,
    uint32_t scratch_capacity
) {
    if (source_count == 0u) { return -1; }
    const uint8_t* input = (const uint8_t*)(uintptr_t)input_ptr;
    const uint32_t* input_offsets = (const uint32_t*)(uintptr_t)input_offsets_ptr;
    const uint32_t* compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint32_t* compression_methods = (const uint32_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    uint8_t* output = (uint8_t*)(uintptr_t)output_ptr;
    uint8_t* scratch = (uint8_t*)(uintptr_t)scratch_ptr;
    uint32_t cursor = 0u;

    for (uint32_t i = 0u; i < source_count; ++i) {
        const uint32_t input_offset = input_offsets[i];
        const uint32_t compressed_length = compressed_lengths[i];
        const uint32_t uncompressed_length = uncompressed_lengths[i];
        if (
            input_offset > input_length ||
            compressed_length > input_length - input_offset
        ) {
            return -1;
        }
        const uint8_t* src = input + input_offset;
        if (compression_methods[i] == 0u) {
            if (compressed_length != uncompressed_length) { return -3; }
            if (uncompressed_length > 0x7fffffffu - cursor || uncompressed_length > output_capacity - cursor) {
                return -1;
            }
            if (uncompressed_length > 0u) {
                __builtin_memcpy(output + cursor, src, uncompressed_length);
            }
            if (crc32_bytes(output + cursor, uncompressed_length) != signatures[i]) { return -4; }
            cursor += uncompressed_length;
        } else if (compression_methods[i] == 8u) {
            if (uncompressed_length <= compressed_length) {
                if (uncompressed_length > 0x7fffffffu - cursor || uncompressed_length > output_capacity - cursor) {
                    return -1;
                }
                uint8_t* dst = output + cursor;
                const uint8_t* stored = single_stored_deflate_body(src, compressed_length, uncompressed_length);
                if (stored != 0) {
                    if (uncompressed_length > 0u) {
                        __builtin_memcpy(dst, stored, uncompressed_length);
                    }
                } else {
                    const int32_t status = term_bank_inflate(src, compressed_length, dst, uncompressed_length);
                    if (status != 0) { return status; }
                }
                if (crc32_bytes(dst, uncompressed_length) != signatures[i]) { return -4; }
                cursor += uncompressed_length;
            } else {
                if (compressed_length > 0x7fffffffu - cursor || compressed_length > output_capacity - cursor) {
                    return -1;
                }
                if (uncompressed_length > scratch_capacity) { return -1; }
                const int32_t status = term_bank_inflate(src, compressed_length, scratch, uncompressed_length);
                if (status != 0) { return status; }
                if (crc32_bytes(scratch, uncompressed_length) != signatures[i]) { return -4; }
                if (compressed_length > 0u) {
                    __builtin_memcpy(output + cursor, src, compressed_length);
                }
                cursor += compressed_length;
            }
        } else {
            return -1;
        }
    }
    return (int32_t)cursor;
}

__attribute__((visibility("default")))
int32_t pack_zip_media_batch_webp_compact(
    uint32_t input_ptr,
    uint32_t input_length,
    uint32_t input_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t source_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t out_modes_and_lengths_ptr
) {
    if (source_count == 0u || out_modes_and_lengths_ptr == 0u) { return -1; }
    const uint8_t* input = (const uint8_t*)(uintptr_t)input_ptr;
    const uint32_t* input_offsets = (const uint32_t*)(uintptr_t)input_offsets_ptr;
    const uint32_t* compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint32_t* compression_methods = (const uint32_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    uint8_t* output = (uint8_t*)(uintptr_t)output_ptr;
    uint16_t* out_modes_and_lengths = (uint16_t*)(uintptr_t)out_modes_and_lengths_ptr;
    uint32_t cursor = 0u;

    for (uint32_t i = 0u; i < source_count; ++i) {
        const uint32_t input_offset = input_offsets[i];
        const uint32_t compressed_length = compressed_lengths[i];
        const uint32_t uncompressed_length = uncompressed_lengths[i];
        if (
            input_offset > input_length ||
            compressed_length > input_length - input_offset ||
            uncompressed_length == 0u ||
            uncompressed_length > 16383u
        ) {
            return -1;
        }
        const uint8_t* src = input + input_offset;
        if (uncompressed_length > 0x7fffffffu - cursor || uncompressed_length > output_capacity - cursor) {
            return -1;
        }
        uint8_t* dst = output + cursor;
        const uint8_t* raw_body = 0;
        if (compression_methods[i] == 0u) {
            if (compressed_length != uncompressed_length) { return -3; }
            raw_body = src;
        } else if (compression_methods[i] == 8u) {
            if (uncompressed_length > compressed_length) { return -1; }
            const uint8_t* stored = single_stored_deflate_body(src, compressed_length, uncompressed_length);
            if (stored != 0) {
                raw_body = stored;
            } else {
                const int32_t status = term_bank_inflate(src, compressed_length, dst, uncompressed_length);
                if (status != 0) { return status; }
            }
        } else {
            return -1;
        }
        const uint8_t* check_buf = raw_body != 0 ? raw_body : dst;
        if (crc32_bytes(check_buf, uncompressed_length) != signatures[i]) { return -4; }

        uint32_t mode = 0u;
        uint32_t stored_len = uncompressed_length;
        if (
            uncompressed_length >= 26u &&
            check_buf[0] == 'R' && check_buf[1] == 'I' && check_buf[2] == 'F' && check_buf[3] == 'F' &&
            check_buf[8] == 'W' && check_buf[9] == 'E' && check_buf[10] == 'B' && check_buf[11] == 'P' &&
            check_buf[12] == 'V' && check_buf[13] == 'P' && check_buf[14] == '8' && check_buf[15] == ' ' &&
            check_buf[23] == 0x9du && check_buf[24] == 0x01u && check_buf[25] == 0x2au
        ) {
            uint32_t riff_len = 0u;
            uint32_t vp8_len = 0u;
            __builtin_memcpy(&riff_len, check_buf + 4u, 4u);
            __builtin_memcpy(&vp8_len, check_buf + 16u, 4u);
            if (riff_len == uncompressed_length - 8u) {
                if (vp8_len == uncompressed_length - 20u && vp8_len >= 6u) {
                    mode = 1u;
                    stored_len = vp8_len - 3u;
                    dst[0] = check_buf[20];
                    dst[1] = check_buf[21];
                    dst[2] = check_buf[22];
                    if (raw_body != 0) {
                        __builtin_memcpy(dst + 3u, raw_body + 26u, vp8_len - 6u);
                    } else {
                        __builtin_memmove(dst + 3u, dst + 26u, vp8_len - 6u);
                    }
                } else if (
                    uncompressed_length >= 27u &&
                    vp8_len == uncompressed_length - 21u &&
                    vp8_len >= 6u &&
                    (vp8_len & 1u) == 1u &&
                    check_buf[uncompressed_length - 1u] == 0u
                ) {
                    mode = 2u;
                    stored_len = vp8_len - 3u;
                    dst[0] = check_buf[20];
                    dst[1] = check_buf[21];
                    dst[2] = check_buf[22];
                    if (raw_body != 0) {
                        __builtin_memcpy(dst + 3u, raw_body + 26u, vp8_len - 6u);
                    } else {
                        __builtin_memmove(dst + 3u, dst + 26u, vp8_len - 6u);
                    }
                }
            }
        }
        if (mode == 0u && raw_body != 0) {
            __builtin_memcpy(dst, raw_body, uncompressed_length);
        }
        out_modes_and_lengths[i] = (uint16_t)((mode << 14u) | stored_len);
        cursor += stored_len;
    }
    return (int32_t)cursor;
}

static inline int32_t validate_raw_zip_local_entry(
    const uint8_t* raw,
    uint32_t raw_len,
    uint32_t header_offset,
    uint32_t expected_method,
    uint32_t expected_csize,
    const uint8_t* fn_data,
    uint32_t fn_data_len,
    uint32_t fn_off,
    uint32_t fn_len,
    uint32_t* out_data_offset
) {
    if (header_offset > raw_len || raw_len - header_offset < 30u) {
        return -11;
    }
    const uint8_t* h = raw + header_offset;
    uint32_t sig = 0u;
    uint16_t flags = 0u;
    uint16_t method = 0u;
    uint16_t local_fn_len = 0u;
    uint16_t extra_len = 0u;
    __builtin_memcpy(&sig, h, 4u);
    __builtin_memcpy(&flags, h + 6u, 2u);
    __builtin_memcpy(&method, h + 8u, 2u);
    __builtin_memcpy(&local_fn_len, h + 26u, 2u);
    __builtin_memcpy(&extra_len, h + 28u, 2u);
    if (sig != 0x04034b50u) {
        return -11;
    }
    if ((flags & 1u) != 0u || (uint32_t)method != expected_method) {
        return -12;
    }
    if ((uint32_t)local_fn_len != fn_len || fn_off > fn_data_len || fn_len > fn_data_len - fn_off) {
        return -13;
    }
    const uint32_t local_fn_off = header_offset + 30u;
    if (fn_len > raw_len - local_fn_off) {
        return -10;
    }
    const uint8_t* local_fn = raw + local_fn_off;
    const uint8_t* expected_fn = fn_data + fn_off;
    for (uint32_t j = 0u; j < fn_len; ++j) {
        if (local_fn[j] != expected_fn[j]) {
            return -13;
        }
    }
    const uint32_t after_fn = local_fn_off + fn_len;
    if ((uint32_t)extra_len > raw_len - after_fn) {
        return -10;
    }
    const uint32_t data_offset = after_fn + (uint32_t)extra_len;
    if (expected_csize > raw_len - data_offset) {
        return -10;
    }
    *out_data_offset = data_offset;
    return 0;
}

__attribute__((visibility("default")))
int32_t pack_raw_zip_media_batch(
    uint32_t raw_ptr,
    uint32_t raw_len,
    uint32_t header_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t raw_filenames_ptr,
    uint32_t raw_filenames_len,
    uint32_t raw_filename_offsets_ptr,
    uint32_t source_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t scratch_ptr,
    uint32_t scratch_capacity,
    uint32_t out_data_offsets_ptr
) {
    if (source_count == 0u || out_data_offsets_ptr == 0u) { return -1; }
    const uint8_t* raw = (const uint8_t*)(uintptr_t)raw_ptr;
    const uint32_t* header_offsets = (const uint32_t*)(uintptr_t)header_offsets_ptr;
    const uint32_t* compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint8_t* compression_methods = (const uint8_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    const uint8_t* raw_filenames = (const uint8_t*)(uintptr_t)raw_filenames_ptr;
    const uint32_t* raw_filename_offsets = (const uint32_t*)(uintptr_t)raw_filename_offsets_ptr;
    uint8_t* output = (uint8_t*)(uintptr_t)output_ptr;
    uint8_t* scratch = (uint8_t*)(uintptr_t)scratch_ptr;
    uint32_t* out_data_offsets = (uint32_t*)(uintptr_t)out_data_offsets_ptr;
    uint32_t cursor = 0u;
    const uint8_t* crc_bufs[64];
    uint32_t crc_lens[64];
    uint32_t crc_sigs[64];
    uint32_t crc_count = 0u;

    for (uint32_t i = 0u; i < source_count; ++i) {
        const uint32_t fn_start = raw_filename_offsets[i];
        const uint32_t fn_end = raw_filename_offsets[i + 1u];
        if (fn_end < fn_start) { return -13; }
        const uint32_t fn_len = fn_end - fn_start;
        const uint32_t method = (uint32_t)compression_methods[i];
        const uint32_t compressed_length = compressed_lengths[i];
        const uint32_t uncompressed_length = uncompressed_lengths[i];
        uint32_t data_offset = 0u;
        const int32_t hdr_status = validate_raw_zip_local_entry(
            raw,
            raw_len,
            header_offsets[i],
            method,
            compressed_length,
            raw_filenames,
            raw_filenames_len,
            fn_start,
            fn_len,
            &data_offset
        );
        if (hdr_status != 0) { return hdr_status; }
        out_data_offsets[i] = data_offset;
        const uint8_t* src = raw + data_offset;
        if (method == 0u) {
            if (compressed_length != uncompressed_length) { return -3; }
            if (uncompressed_length > 0x7fffffffu - cursor || uncompressed_length > output_capacity - cursor) {
                return -1;
            }
            if (uncompressed_length > 0u) {
                __builtin_memcpy(output + cursor, src, uncompressed_length);
            }
            crc_bufs[crc_count] = output + cursor;
            crc_lens[crc_count] = uncompressed_length;
            crc_sigs[crc_count] = signatures[i];
            if (++crc_count == 64u) {
                if (!crc32_verify_batch_simd32(crc_bufs, crc_lens, crc_sigs, crc_count)) { return -4; }
                crc_count = 0u;
            }
            cursor += uncompressed_length;
        } else if (method == 8u) {
            if (uncompressed_length <= compressed_length) {
                if (uncompressed_length > 0x7fffffffu - cursor || uncompressed_length > output_capacity - cursor) {
                    return -1;
                }
                uint8_t* dst = output + cursor;
                const uint8_t* stored = single_stored_deflate_body(src, compressed_length, uncompressed_length);
                if (stored != 0) {
                    if (uncompressed_length > 0u) {
                        __builtin_memcpy(dst, stored, uncompressed_length);
                    }
                } else {
                    const int32_t status = term_bank_inflate(src, compressed_length, dst, uncompressed_length);
                    if (status != 0) { return status; }
                }
                crc_bufs[crc_count] = dst;
                crc_lens[crc_count] = uncompressed_length;
                crc_sigs[crc_count] = signatures[i];
                if (++crc_count == 64u) {
                    if (!crc32_verify_batch_simd32(crc_bufs, crc_lens, crc_sigs, crc_count)) { return -4; }
                    crc_count = 0u;
                }
                cursor += uncompressed_length;
            } else {
                if (compressed_length > 0x7fffffffu - cursor || compressed_length > output_capacity - cursor) {
                    return -1;
                }
                if (uncompressed_length > scratch_capacity) { return -1; }
                const int32_t status = term_bank_inflate(src, compressed_length, scratch, uncompressed_length);
                if (status != 0) { return status; }
                if (crc32_bytes(scratch, uncompressed_length) != signatures[i]) { return -4; }
                if (compressed_length > 0u) {
                    __builtin_memcpy(output + cursor, src, compressed_length);
                }
                cursor += compressed_length;
            }
        } else {
            return -1;
        }
    }
    if (crc_count > 0u && !crc32_verify_batch_simd32(crc_bufs, crc_lens, crc_sigs, crc_count)) { return -4; }
    return (int32_t)cursor;
}

__attribute__((visibility("default")))
int32_t pack_raw_zip_media_batch_webp_compact(
    uint32_t raw_ptr,
    uint32_t raw_len,
    uint32_t header_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t raw_filenames_ptr,
    uint32_t raw_filenames_len,
    uint32_t raw_filename_offsets_ptr,
    uint32_t source_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t out_modes_and_lengths_ptr,
    uint32_t out_data_offsets_ptr
) {
    if (source_count == 0u || out_modes_and_lengths_ptr == 0u || out_data_offsets_ptr == 0u) { return -1; }
    const uint8_t* raw = (const uint8_t*)(uintptr_t)raw_ptr;
    const uint32_t* header_offsets = (const uint32_t*)(uintptr_t)header_offsets_ptr;
    const uint32_t* compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint8_t* compression_methods = (const uint8_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    const uint8_t* raw_filenames = (const uint8_t*)(uintptr_t)raw_filenames_ptr;
    const uint32_t* raw_filename_offsets = (const uint32_t*)(uintptr_t)raw_filename_offsets_ptr;
    uint8_t* output = (uint8_t*)(uintptr_t)output_ptr;
    uint16_t* out_modes_and_lengths = (uint16_t*)(uintptr_t)out_modes_and_lengths_ptr;
    uint32_t* out_data_offsets = (uint32_t*)(uintptr_t)out_data_offsets_ptr;
    uint32_t cursor = 0u;

    for (uint32_t i = 0u; i < source_count; ++i) {
        const uint32_t fn_start = raw_filename_offsets[i];
        const uint32_t fn_end = raw_filename_offsets[i + 1u];
        if (fn_end < fn_start) { return -13; }
        const uint32_t fn_len = fn_end - fn_start;
        const uint32_t method = (uint32_t)compression_methods[i];
        const uint32_t compressed_length = compressed_lengths[i];
        const uint32_t uncompressed_length = uncompressed_lengths[i];
        uint32_t data_offset = 0u;
        const int32_t hdr_status = validate_raw_zip_local_entry(
            raw,
            raw_len,
            header_offsets[i],
            method,
            compressed_length,
            raw_filenames,
            raw_filenames_len,
            fn_start,
            fn_len,
            &data_offset
        );
        if (hdr_status != 0) { return hdr_status; }
        out_data_offsets[i] = data_offset;
        if (
            uncompressed_length == 0u ||
            uncompressed_length > 16383u ||
            (method == 8u && uncompressed_length > compressed_length)
        ) {
            return -1;
        }
        const uint8_t* src = raw + data_offset;
        if (uncompressed_length > 0x7fffffffu - cursor || uncompressed_length > output_capacity - cursor) {
            return -1;
        }
        uint8_t* dst = output + cursor;
        const uint8_t* raw_body = 0;
        if (method == 0u) {
            if (compressed_length != uncompressed_length) { return -3; }
            raw_body = src;
        } else if (method == 8u) {
            const uint8_t* stored = single_stored_deflate_body(src, compressed_length, uncompressed_length);
            if (stored != 0) {
                raw_body = stored;
            } else {
                const int32_t status = term_bank_inflate(src, compressed_length, dst, uncompressed_length);
                if (status != 0) { return status; }
            }
        } else {
            return -1;
        }
        const uint8_t* check_buf = raw_body != 0 ? raw_body : dst;
        if (crc32_bytes(check_buf, uncompressed_length) != signatures[i]) { return -4; }

        uint32_t mode = 0u;
        uint32_t stored_len = uncompressed_length;
        if (
            uncompressed_length >= 26u &&
            check_buf[0] == 'R' && check_buf[1] == 'I' && check_buf[2] == 'F' && check_buf[3] == 'F' &&
            check_buf[8] == 'W' && check_buf[9] == 'E' && check_buf[10] == 'B' && check_buf[11] == 'P' &&
            check_buf[12] == 'V' && check_buf[13] == 'P' && check_buf[14] == '8' && check_buf[15] == ' ' &&
            check_buf[23] == 0x9du && check_buf[24] == 0x01u && check_buf[25] == 0x2au
        ) {
            uint32_t riff_len = 0u;
            uint32_t vp8_len = 0u;
            __builtin_memcpy(&riff_len, check_buf + 4u, 4u);
            __builtin_memcpy(&vp8_len, check_buf + 16u, 4u);
            if (riff_len == uncompressed_length - 8u) {
                if (vp8_len == uncompressed_length - 20u && vp8_len >= 6u) {
                    mode = 1u;
                    stored_len = vp8_len - 3u;
                    dst[0] = check_buf[20];
                    dst[1] = check_buf[21];
                    dst[2] = check_buf[22];
                    if (raw_body != 0) {
                        __builtin_memcpy(dst + 3u, raw_body + 26u, vp8_len - 6u);
                    } else {
                        __builtin_memmove(dst + 3u, dst + 26u, vp8_len - 6u);
                    }
                } else if (
                    uncompressed_length >= 27u &&
                    vp8_len == uncompressed_length - 21u &&
                    vp8_len >= 6u &&
                    (vp8_len & 1u) == 1u &&
                    check_buf[uncompressed_length - 1u] == 0u
                ) {
                    mode = 2u;
                    stored_len = vp8_len - 3u;
                    dst[0] = check_buf[20];
                    dst[1] = check_buf[21];
                    dst[2] = check_buf[22];
                    if (raw_body != 0) {
                        __builtin_memcpy(dst + 3u, raw_body + 26u, vp8_len - 6u);
                    } else {
                        __builtin_memmove(dst + 3u, dst + 26u, vp8_len - 6u);
                    }
                }
            }
        }
        if (mode == 0u && raw_body != 0) {
            __builtin_memcpy(dst, raw_body, uncompressed_length);
        }
        out_modes_and_lengths[i] = (uint16_t)((mode << 14u) | stored_len);
        cursor += stored_len;
    }
    return (int32_t)cursor;
}

__attribute__((visibility("default")))
int32_t compact_webp_block_headers_v5(
    uint32_t buf_ptr,
    uint32_t buf_len,
    uint32_t modes_and_lengths_ptr,
    uint32_t block_ids_ptr,
    uint32_t source_count,
    uint32_t out_block_ids_ptr,
    uint32_t out_templates_ptr,
    uint32_t out_compacted_block_count_ptr
) {
    if (
        buf_ptr == 0u ||
        modes_and_lengths_ptr == 0u ||
        block_ids_ptr == 0u ||
        out_block_ids_ptr == 0u ||
        out_templates_ptr == 0u ||
        out_compacted_block_count_ptr == 0u
    ) {
        return -1;
    }
    uint8_t* const buf = (uint8_t*)(uintptr_t)buf_ptr;
    uint16_t* const modes_and_lengths = (uint16_t*)(uintptr_t)modes_and_lengths_ptr;
    const uint32_t* const block_ids = (const uint32_t*)(uintptr_t)block_ids_ptr;
    uint32_t* const out_block_ids = (uint32_t*)(uintptr_t)out_block_ids_ptr;
    uint8_t* const out_templates = (uint8_t*)(uintptr_t)out_templates_ptr;
    uint32_t* const out_comp_count = (uint32_t*)(uintptr_t)out_compacted_block_count_ptr;

    uint32_t read_cursor = 0u;
    uint32_t write_cursor = 0u;
    uint32_t comp_count = 0u;
    uint32_t i = 0u;

    while (i < source_count) {
        const uint32_t block_id = block_ids[i];
        uint32_t group_end = i + 1u;
        while (group_end < source_count && block_ids[group_end] == block_id) {
            ++group_end;
        }
        uint32_t group_bytes = 0u;
        uint32_t vp8_count = 0u;
        int all_long_enough = 1;
        uint64_t or0 = 0ull, or1 = 0ull, or2 = 0ull;
        uint64_t and0 = ~0ull, and1 = ~0ull, and2 = ~0ull;
        uint32_t scan_cursor = read_cursor;
        for (uint32_t k = i; k < group_end; ++k) {
            const uint32_t ml = (uint32_t)modes_and_lengths[k];
            const uint32_t mode = ml >> 14u;
            const uint32_t len = ml & 0x3fffu;
            if (len > buf_len - scan_cursor) { return -1; }
            if (mode == 1u || mode == 2u) {
                ++vp8_count;
                if (len < 25u) {
                    all_long_enough = 0;
                } else {
                    uint64_t w0 = 0ull, w1 = 0ull, w2 = 0ull;
                    __builtin_memcpy(&w0, buf + scan_cursor, 8u);
                    __builtin_memcpy(&w1, buf + scan_cursor + 8u, 8u);
                    __builtin_memcpy(&w2, buf + scan_cursor + 16u, 8u);
                    or0 |= w0; or1 |= w1; or2 |= w2;
                    and0 &= w0; and1 &= w1; and2 &= w2;
                }
            }
            scan_cursor += len;
            group_bytes += len;
        }

        int do_compact = 0;
        uint32_t packed_bytes = 24u;
        uint64_t mask0 = 0ull, mask1 = 0ull, mask2 = 0ull;
        if (vp8_count >= 3u && all_long_enough) {
            mask0 = or0 ^ and0;
            mask1 = or1 ^ and1;
            mask2 = or2 ^ and2;
            const uint32_t var_bits =
                (uint32_t)__builtin_popcountll(mask0) +
                (uint32_t)__builtin_popcountll(mask1) +
                (uint32_t)__builtin_popcountll(mask2);
            packed_bytes = (var_bits + 7u) >> 3u;
            if (packed_bytes < 24u && vp8_count * (24u - packed_bytes) > 48u) {
                do_compact = 1;
            }
        }

        if (do_compact) {
            out_block_ids[comp_count] = block_id;
            uint8_t* const tmpl = out_templates + (comp_count * 48u);
            __builtin_memcpy(tmpl, &and0, 8u);
            __builtin_memcpy(tmpl + 8u, &and1, 8u);
            __builtin_memcpy(tmpl + 16u, &and2, 8u);
            __builtin_memcpy(tmpl + 24u, &mask0, 8u);
            __builtin_memcpy(tmpl + 32u, &mask1, 8u);
            __builtin_memcpy(tmpl + 40u, &mask2, 8u);
            ++comp_count;
            uint8_t active_src_byte[24];
            uint8_t active_mask[24];
            uint8_t active_pop[24];
            uint8_t active_contig_shift[24];
            uint32_t active_count = 0u;
            for (uint32_t j = 0u; j < 24u; ++j) {
                const uint8_t m = tmpl[24u + j];
                if (m != 0u) {
                    active_src_byte[active_count] = (uint8_t)j;
                    active_mask[active_count] = m;
                    active_pop[active_count] = (uint8_t)__builtin_popcount((uint32_t)m);
                    const uint32_t um = (uint32_t)m;
                    const uint32_t lsb = um & (0u - um);
                    active_contig_shift[active_count] = (((um + lsb) & um) == 0u) ? (uint8_t)__builtin_ctz(um) : 0xffu;
                    ++active_count;
                }
            }

            for (uint32_t k = i; k < group_end; ++k) {
                const uint32_t ml = (uint32_t)modes_and_lengths[k];
                const uint32_t mode = ml >> 14u;
                const uint32_t len = ml & 0x3fffu;
                if (mode == 1u || mode == 2u) {
                    uint8_t hdr[24];
                    __builtin_memcpy(hdr, buf + read_cursor, 24u);
                    uint8_t packed[24];
                    uint64_t acc = 0ull;
                    uint32_t acc_bits = 0u;
                    uint32_t out_pos = 0u;
                    for (uint32_t a = 0u; a < active_count; ++a) {
                        const uint8_t v = hdr[active_src_byte[a]];
                        const uint8_t cshift = active_contig_shift[a];
                        uint64_t bits_val;
                        if (cshift != 0xffu) {
                            bits_val = (uint64_t)((uint32_t)(v & active_mask[a]) >> cshift);
                        } else {
                            uint32_t ext = 0u;
                            uint32_t ob = 0u;
                            uint32_t mc = active_mask[a];
                            while (mc != 0u) {
                                const uint32_t s = (uint32_t)__builtin_ctz(mc);
                                ext |= (((uint32_t)v >> s) & 1u) << ob;
                                ++ob;
                                mc &= mc - 1u;
                            }
                            bits_val = (uint64_t)ext;
                        }
                        acc |= bits_val << acc_bits;
                        acc_bits += active_pop[a];
                        if (acc_bits >= 32u) {
                            const uint32_t w32 = (uint32_t)acc;
                            __builtin_memcpy(packed + out_pos, &w32, 4u);
                            out_pos += 4u;
                            acc >>= 32u;
                            acc_bits -= 32u;
                        }
                    }
                    while (acc_bits > 0u) {
                        packed[out_pos++] = (uint8_t)acc;
                        acc >>= 8u;
                        acc_bits = acc_bits > 8u ? (acc_bits - 8u) : 0u;
                    }
                    if (packed_bytes > 0u) {
                        __builtin_memcpy(buf + write_cursor, packed, packed_bytes);
                    }
                    const uint32_t rem = len - 24u;
                    if (write_cursor + packed_bytes != read_cursor + 24u) {
                        __builtin_memmove(buf + write_cursor + packed_bytes, buf + read_cursor + 24u, rem);
                    }
                    const uint32_t new_len = packed_bytes + rem;
                    modes_and_lengths[k] = (uint16_t)((mode << 14u) | new_len);
                    write_cursor += new_len;
                    read_cursor += len;
                } else {
                    if (write_cursor != read_cursor && len > 0u) {
                        __builtin_memmove(buf + write_cursor, buf + read_cursor, len);
                    }
                    write_cursor += len;
                    read_cursor += len;
                }
            }
        } else {
            if (write_cursor != read_cursor && group_bytes > 0u) {
                __builtin_memmove(buf + write_cursor, buf + read_cursor, group_bytes);
            }
            write_cursor += group_bytes;
            read_cursor += group_bytes;
        }
        i = group_end;
    }

    *out_comp_count = comp_count;
    return (int32_t)write_cursor;
}

__attribute__((visibility("default")))
int32_t pack_raw_zip_media_batch_webp_compact_v5(
    uint32_t raw_ptr,
    uint32_t raw_len,
    uint32_t header_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t raw_filenames_ptr,
    uint32_t raw_filenames_len,
    uint32_t raw_filename_offsets_ptr,
    uint32_t block_ids_ptr,
    uint32_t source_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t scratch_ptr,
    uint32_t scratch_capacity,
    uint32_t out_modes_and_lengths_ptr,
    uint32_t out_data_offsets_ptr,
    uint32_t out_block_ids_ptr,
    uint32_t out_templates_ptr,
    uint32_t out_compacted_block_count_ptr
) {
    if (
        source_count == 0u ||
        block_ids_ptr == 0u ||
        out_modes_and_lengths_ptr == 0u ||
        out_data_offsets_ptr == 0u ||
        out_block_ids_ptr == 0u ||
        out_templates_ptr == 0u ||
        out_compacted_block_count_ptr == 0u
    ) {
        return -1;
    }
    const uint8_t* const raw = (const uint8_t*)(uintptr_t)raw_ptr;
    const uint32_t* const header_offsets = (const uint32_t*)(uintptr_t)header_offsets_ptr;
    const uint32_t* const compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* const uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint8_t* const compression_methods = (const uint8_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* const signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    const uint8_t* const raw_filenames = (const uint8_t*)(uintptr_t)raw_filenames_ptr;
    const uint32_t* const raw_filename_offsets = (const uint32_t*)(uintptr_t)raw_filename_offsets_ptr;
    const uint32_t* const block_ids = (const uint32_t*)(uintptr_t)block_ids_ptr;
    uint8_t* const output = (uint8_t*)(uintptr_t)output_ptr;
    uint8_t* const scratch = (uint8_t*)(uintptr_t)scratch_ptr;
    uint16_t* const out_modes_and_lengths = (uint16_t*)(uintptr_t)out_modes_and_lengths_ptr;
    uint32_t* const out_data_offsets = (uint32_t*)(uintptr_t)out_data_offsets_ptr;
    uint32_t* const out_block_ids = (uint32_t*)(uintptr_t)out_block_ids_ptr;
    uint8_t* const out_templates = (uint8_t*)(uintptr_t)out_templates_ptr;
    uint32_t* const out_comp_count = (uint32_t*)(uintptr_t)out_compacted_block_count_ptr;

    uint32_t write_cursor = 0u;
    uint32_t comp_count = 0u;
    uint32_t i = 0u;

    while (i < source_count) {
        const uint32_t block_id = block_ids[i];
        uint32_t group_end = i + 1u;
        while (group_end < source_count && block_ids[group_end] == block_id) {
            ++group_end;
        }
        const uint32_t run_len = group_end - i;
        if (run_len > 64u) { return -1; }

        const uint8_t* entry_bufs[64];
        uint32_t entry_uncomp_lens[64];
        uint32_t entry_sigs[64];
        uint8_t entry_modes[64];
        uint16_t entry_v4_lens[64];
        uint32_t scratch_cursor = 0u;
        uint32_t vp8_count = 0u;
        int all_long_enough = 1;
        uint64_t or0 = 0ull, or1 = 0ull, or2 = 0ull;
        uint64_t and0 = ~0ull, and1 = ~0ull, and2 = ~0ull;

        for (uint32_t local = 0u; local < run_len; ++local) {
            const uint32_t k = i + local;
            const uint32_t fn_start = raw_filename_offsets[k];
            const uint32_t fn_end = raw_filename_offsets[k + 1u];
            if (fn_end < fn_start) { return -13; }
            const uint32_t fn_len = fn_end - fn_start;
            const uint32_t method = (uint32_t)compression_methods[k];
            const uint32_t compressed_length = compressed_lengths[k];
            const uint32_t uncompressed_length = uncompressed_lengths[k];
            uint32_t data_offset = 0u;
            const int32_t hdr_status = validate_raw_zip_local_entry(
                raw,
                raw_len,
                header_offsets[k],
                method,
                compressed_length,
                raw_filenames,
                raw_filenames_len,
                fn_start,
                fn_len,
                &data_offset
            );
            if (hdr_status != 0) { return hdr_status; }
            out_data_offsets[k] = data_offset;
            if (
                uncompressed_length == 0u ||
                uncompressed_length > 16383u ||
                (method == 8u && uncompressed_length > compressed_length)
            ) {
                return -1;
            }
            const uint8_t* const src = raw + data_offset;
            const uint8_t* check_buf = 0;
            if (method == 0u) {
                if (compressed_length != uncompressed_length) { return -3; }
                check_buf = src;
            } else if (method == 8u) {
                const uint8_t* const stored = single_stored_deflate_body(src, compressed_length, uncompressed_length);
                if (stored != 0) {
                    check_buf = stored;
                } else {
                    if (scratch == 0 || uncompressed_length > scratch_capacity - scratch_cursor) { return -1; }
                    uint8_t* const inf_dst = scratch + scratch_cursor;
                    const int32_t status = term_bank_inflate(src, compressed_length, inf_dst, uncompressed_length);
                    if (status != 0) { return status; }
                    check_buf = inf_dst;
                    scratch_cursor += uncompressed_length;
                }
            } else {
                return -1;
            }

            uint32_t mode = 0u;
            uint32_t v4_len = uncompressed_length;
            if (
                uncompressed_length >= 26u &&
                check_buf[0] == 'R' && check_buf[1] == 'I' && check_buf[2] == 'F' && check_buf[3] == 'F' &&
                check_buf[8] == 'W' && check_buf[9] == 'E' && check_buf[10] == 'B' && check_buf[11] == 'P' &&
                check_buf[12] == 'V' && check_buf[13] == 'P' && check_buf[14] == '8' && check_buf[15] == ' ' &&
                check_buf[23] == 0x9du && check_buf[24] == 0x01u && check_buf[25] == 0x2au
            ) {
                uint32_t riff_len = 0u;
                uint32_t vp8_len = 0u;
                __builtin_memcpy(&riff_len, check_buf + 4u, 4u);
                __builtin_memcpy(&vp8_len, check_buf + 16u, 4u);
                if (riff_len == uncompressed_length - 8u) {
                    if (vp8_len == uncompressed_length - 20u && vp8_len >= 6u) {
                        mode = 1u;
                        v4_len = vp8_len - 3u;
                    } else if (
                        uncompressed_length >= 27u &&
                        vp8_len == uncompressed_length - 21u &&
                        vp8_len >= 6u &&
                        (vp8_len & 1u) == 1u &&
                        check_buf[uncompressed_length - 1u] == 0u
                    ) {
                        mode = 2u;
                        v4_len = vp8_len - 3u;
                    }
                }
            }
            entry_bufs[local] = check_buf;
            entry_uncomp_lens[local] = uncompressed_length;
            entry_sigs[local] = signatures[k];
            entry_modes[local] = (uint8_t)mode;
            entry_v4_lens[local] = (uint16_t)v4_len;
            if (mode == 1u || mode == 2u) {
                ++vp8_count;
                if (v4_len < 25u) {
                    all_long_enough = 0;
                } else {
                    uint8_t hdr24[24];
                    hdr24[0] = check_buf[20];
                    hdr24[1] = check_buf[21];
                    hdr24[2] = check_buf[22];
                    __builtin_memcpy(hdr24 + 3u, check_buf + 26u, 21u);
                    uint64_t w0 = 0ull, w1 = 0ull, w2 = 0ull;
                    __builtin_memcpy(&w0, hdr24, 8u);
                    __builtin_memcpy(&w1, hdr24 + 8u, 8u);
                    __builtin_memcpy(&w2, hdr24 + 16u, 8u);
                    or0 |= w0; or1 |= w1; or2 |= w2;
                    and0 &= w0; and1 &= w1; and2 &= w2;
                }
            }
        }
        if (!crc32_verify_batch_simd32(entry_bufs, entry_uncomp_lens, entry_sigs, run_len)) { return -4; }

        int do_compact = 0;
        uint32_t packed_bytes = 24u;
        uint64_t mask0 = 0ull, mask1 = 0ull, mask2 = 0ull;
        uint8_t active_src_byte[24];
        uint8_t active_mask[24];
        uint8_t active_pop[24];
        uint8_t active_contig_shift[24];
        uint32_t active_count = 0u;
        if (vp8_count >= 3u && all_long_enough) {
            mask0 = or0 ^ and0;
            mask1 = or1 ^ and1;
            mask2 = or2 ^ and2;
            const uint32_t var_bits =
                (uint32_t)__builtin_popcountll(mask0) +
                (uint32_t)__builtin_popcountll(mask1) +
                (uint32_t)__builtin_popcountll(mask2);
            packed_bytes = (var_bits + 7u) >> 3u;
            if (packed_bytes < 24u && vp8_count * (24u - packed_bytes) > 48u) {
                do_compact = 1;
                out_block_ids[comp_count] = block_id;
                uint8_t* const tmpl = out_templates + (comp_count * 48u);
                __builtin_memcpy(tmpl, &and0, 8u);
                __builtin_memcpy(tmpl + 8u, &and1, 8u);
                __builtin_memcpy(tmpl + 16u, &and2, 8u);
                __builtin_memcpy(tmpl + 24u, &mask0, 8u);
                __builtin_memcpy(tmpl + 32u, &mask1, 8u);
                __builtin_memcpy(tmpl + 40u, &mask2, 8u);
                ++comp_count;
                for (uint32_t j = 0u; j < 24u; ++j) {
                    const uint8_t m = tmpl[24u + j];
                    if (m != 0u) {
                        active_src_byte[active_count] = (uint8_t)(j < 3u ? (20u + j) : (23u + j));
                        active_mask[active_count] = m;
                        active_pop[active_count] = (uint8_t)__builtin_popcount((uint32_t)m);
                        const uint32_t um = (uint32_t)m;
                        const uint32_t lsb = um & (0u - um);
                        active_contig_shift[active_count] = (((um + lsb) & um) == 0u) ? (uint8_t)__builtin_ctz(um) : 0xffu;
                        ++active_count;
                    }
                }
            }
        }

        for (uint32_t local = 0u; local < run_len; ++local) {
            const uint32_t k = i + local;
            const uint8_t* const check_buf = entry_bufs[local];
            const uint32_t mode = (uint32_t)entry_modes[local];
            const uint32_t v4_len = (uint32_t)entry_v4_lens[local];
            if (do_compact && (mode == 1u || mode == 2u)) {
                const uint32_t rem = v4_len - 24u;
                const uint32_t new_len = packed_bytes + rem;
                if (new_len > 0x7fffffffu - write_cursor || new_len > output_capacity - write_cursor) { return -1; }
                uint8_t* const dst = output + write_cursor;
                uint64_t acc = 0ull;
                uint32_t acc_bits = 0u;
                uint32_t out_pos = 0u;
                for (uint32_t a = 0u; a < active_count; ++a) {
                    const uint8_t v = check_buf[active_src_byte[a]];
                    const uint8_t cshift = active_contig_shift[a];
                    uint64_t bits_val;
                    if (cshift != 0xffu) {
                        bits_val = (uint64_t)((uint32_t)(v & active_mask[a]) >> cshift);
                    } else {
                        uint32_t ext = 0u;
                        uint32_t ob = 0u;
                        uint32_t mc = active_mask[a];
                        while (mc != 0u) {
                            const uint32_t s = (uint32_t)__builtin_ctz(mc);
                            ext |= (((uint32_t)v >> s) & 1u) << ob;
                            ++ob;
                            mc &= mc - 1u;
                        }
                        bits_val = (uint64_t)ext;
                    }
                    acc |= bits_val << acc_bits;
                    acc_bits += active_pop[a];
                    if (acc_bits >= 32u) {
                        const uint32_t w32 = (uint32_t)acc;
                        __builtin_memcpy(dst + out_pos, &w32, 4u);
                        out_pos += 4u;
                        acc >>= 32u;
                        acc_bits -= 32u;
                    }
                }
                while (acc_bits > 0u) {
                    dst[out_pos++] = (uint8_t)acc;
                    acc >>= 8u;
                    acc_bits = acc_bits > 8u ? (acc_bits - 8u) : 0u;
                }
                __builtin_memcpy(dst + packed_bytes, check_buf + 47u, rem);
                out_modes_and_lengths[k] = (uint16_t)((mode << 14u) | new_len);
                write_cursor += new_len;
            } else if (mode == 1u || mode == 2u) {
                if (v4_len > 0x7fffffffu - write_cursor || v4_len > output_capacity - write_cursor) { return -1; }
                uint8_t* const dst = output + write_cursor;
                dst[0] = check_buf[20];
                dst[1] = check_buf[21];
                dst[2] = check_buf[22];
                __builtin_memcpy(dst + 3u, check_buf + 26u, v4_len - 3u);
                out_modes_and_lengths[k] = (uint16_t)((mode << 14u) | v4_len);
                write_cursor += v4_len;
            } else {
                if (v4_len > 0x7fffffffu - write_cursor || v4_len > output_capacity - write_cursor) { return -1; }
                __builtin_memcpy(output + write_cursor, check_buf, v4_len);
                out_modes_and_lengths[k] = (uint16_t)v4_len;
                write_cursor += v4_len;
            }
        }
        i = group_end;
    }

    *out_comp_count = comp_count;
    return (int32_t)write_cursor;
}

__attribute__((visibility("default")))
int32_t validate_raw_zip_media_batch(
    uint32_t raw_ptr,
    uint32_t raw_len,
    uint32_t header_offsets_ptr,
    uint32_t compressed_lengths_ptr,
    uint32_t uncompressed_lengths_ptr,
    uint32_t compression_methods_ptr,
    uint32_t signatures_ptr,
    uint32_t raw_filenames_ptr,
    uint32_t raw_filenames_len,
    uint32_t raw_filename_offsets_ptr,
    uint32_t source_count,
    uint32_t inflate_scratch_ptr,
    uint32_t inflate_scratch_capacity,
    uint32_t out_data_offsets_ptr
) {
    if (source_count == 0u || out_data_offsets_ptr == 0u) { return -1; }
    const uint8_t* const raw = (const uint8_t*)(uintptr_t)raw_ptr;
    const uint32_t* const header_offsets = (const uint32_t*)(uintptr_t)header_offsets_ptr;
    const uint32_t* const compressed_lengths = (const uint32_t*)(uintptr_t)compressed_lengths_ptr;
    const uint32_t* const uncompressed_lengths = (const uint32_t*)(uintptr_t)uncompressed_lengths_ptr;
    const uint8_t* const compression_methods = (const uint8_t*)(uintptr_t)compression_methods_ptr;
    const uint32_t* const signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    const uint8_t* const raw_filenames = (const uint8_t*)(uintptr_t)raw_filenames_ptr;
    const uint32_t* const raw_filename_offsets = (const uint32_t*)(uintptr_t)raw_filename_offsets_ptr;
    uint8_t* const inflate_scratch = (uint8_t*)(uintptr_t)inflate_scratch_ptr;
    uint32_t* const out_data_offsets = (uint32_t*)(uintptr_t)out_data_offsets_ptr;
    const uint8_t* crc_bufs[64];
    uint32_t crc_lens[64];
    uint32_t crc_sigs[64];
    uint32_t crc_count = 0u;

    for (uint32_t i = 0u; i < source_count; ++i) {
        const uint32_t fn_start = raw_filename_offsets[i];
        const uint32_t fn_end = raw_filename_offsets[i + 1u];
        if (fn_end < fn_start) { return -13; }
        const uint32_t fn_len = fn_end - fn_start;
        const uint32_t method = (uint32_t)compression_methods[i];
        const uint32_t compressed_length = compressed_lengths[i];
        const uint32_t uncompressed_length = uncompressed_lengths[i];
        uint32_t data_offset = 0u;
        const int32_t hdr_status = validate_raw_zip_local_entry(
            raw,
            raw_len,
            header_offsets[i],
            method,
            compressed_length,
            raw_filenames,
            raw_filenames_len,
            fn_start,
            fn_len,
            &data_offset
        );
        if (hdr_status != 0) { return hdr_status; }
        out_data_offsets[i] = data_offset;
        const uint8_t* const src = raw + data_offset;
        if (method == 0u) {
            if (compressed_length != uncompressed_length) { return -3; }
            crc_bufs[crc_count] = src;
            crc_lens[crc_count] = uncompressed_length;
            crc_sigs[crc_count] = signatures[i];
            if (++crc_count == 64u) {
                if (!crc32_verify_batch_simd32(crc_bufs, crc_lens, crc_sigs, crc_count)) { return -4; }
                crc_count = 0u;
            }
        } else if (method == 8u) {
            const uint8_t* const stored = single_stored_deflate_body(src, compressed_length, uncompressed_length);
            if (stored != 0) {
                crc_bufs[crc_count] = stored;
                crc_lens[crc_count] = uncompressed_length;
                crc_sigs[crc_count] = signatures[i];
                if (++crc_count == 64u) {
                    if (!crc32_verify_batch_simd32(crc_bufs, crc_lens, crc_sigs, crc_count)) { return -4; }
                    crc_count = 0u;
                }
            } else {
                if (inflate_scratch == 0 || uncompressed_length > inflate_scratch_capacity) { return -1; }
                const int32_t status = term_bank_inflate(src, compressed_length, inflate_scratch, uncompressed_length);
                if (status != 0) { return status; }
                if (crc32_bytes(inflate_scratch, uncompressed_length) != signatures[i]) { return -4; }
            }
        } else {
            return -1;
        }
    }
    if (crc_count > 0u && !crc32_verify_batch_simd32(crc_bufs, crc_lens, crc_sigs, crc_count)) { return -4; }
    return 0;
}

typedef struct {
    uint32_t expression_start;
    uint32_t expression_length;
    uint32_t reading_start;
    uint32_t reading_length;
    uint32_t definition_tags_start;
    uint32_t definition_tags_length;
    uint32_t rules_start;
    uint32_t rules_length;
    uint32_t score_start;
    uint32_t glossary_start;
    uint32_t glossary_length;
    uint32_t sequence_start;
    uint32_t term_tags_start;
    uint32_t term_tags_length;
    uint32_t glossary_may_contain_media;
    uint32_t glossary_requires_normalization;
    uint32_t glossary_requires_text_normalization;
} TermRowMeta;

/* Both source verifiers combine nonempty glossary spans with the same
 * polynomial. Only lengths participate in this instance-local cache. */
static uint32_t source_crc_factor_lengths[512];
static uint32_t source_crc_factor_values[512];
static Crc32NibbleShift source_crc_hot_shift;

static inline uint32_t source_crc_factor_for_length(uint32_t* prev_length, uint32_t* prev_factor, uint32_t length) {
    if (*prev_length == length) { return *prev_factor; }
    uint32_t factor;
    if (length == 0u) {
        factor = 0x80000000u;
    } else {
        const uint32_t slot = (length ^ (length >> 9u)) & 511u;
        if (source_crc_factor_lengths[slot] == length) {
            factor = source_crc_factor_values[slot];
        } else {
            factor = crc32_shift_factor(length);
            source_crc_factor_lengths[slot] = length;
            source_crc_factor_values[slot] = factor;
        }
    }
    *prev_length = length;
    *prev_factor = factor;
    return factor;
}

static inline uint32_t source_crc_shift_combine(
    uint32_t* prev_length, uint32_t* prev_factor, uint32_t crc, uint32_t length
) {
    if (length != 0u && source_crc_hot_shift.length == length) {
        return crc32_nibble_shift(&source_crc_hot_shift, crc);
    }
    if (*prev_length == length) {
        if (length != 0u) {
            crc32_prepare_nibble_shift(&source_crc_hot_shift, length, *prev_factor);
            return crc32_nibble_shift(&source_crc_hot_shift, crc);
        }
        return crc;
    }
    const uint32_t factor = source_crc_factor_for_length(prev_length, prev_factor, length);
    return crc32_multiply_mod(crc, factor);
}

/* These gaps are usually short row fields, separators, or array wrappers.
 * Both the initial and returned state use the ordinary complemented CRC. */
static inline uint32_t crc32_update_gap(uint32_t crc, const uint8_t* data, uint32_t length) {
    if (length >= 128u) {
        return crc32_update_bytes(crc, data, length);
    }
    crc = ~crc;
    uint32_t offset = 0u;
    while (length - offset >= 16u) {
        crc = crc32_step16(data + offset, crc);
        offset += 16u;
    }
    return ~crc32_tail_bytes(data, length, offset, crc);
}

/* The parser's only raw-equality witnesses are within this existing lookback
 * (or the adjacent-row probe when the recent-content window is disabled).
 * Keep their IDs intact for the ordinary verifier, and retain just these CRCs. */
#define SOURCE_CRC_RING_SIZE (RECENT_CONTENT_DEDUP_WINDOW > 0u ? RECENT_CONTENT_DEDUP_WINDOW : 1u)
typedef struct {
    uint32_t row;
    uint32_t length;
    uint32_t crc;
} SourceCrcRingEntry;

typedef struct {
    const uint8_t* src;
    uint32_t* results; /* Per bank: original start, length, computed CRC. */
    uint32_t active;
    uint32_t bank;
    uint32_t bank_count;
    uint32_t cursor;
    uint32_t bank_end;
    uint32_t crc;
    uint32_t reused_bytes;
    uint32_t reused_glossaries;
    uint32_t shift_length;
    uint32_t shift_factor;
    SourceCrcRingEntry ring[SOURCE_CRC_RING_SIZE];
} SourceCrcAccumulator;

typedef struct {
    uint32_t epoch;
    uint32_t json_ptr;
    uint32_t json_length;
    uint32_t spans_ptr;
    uint32_t bank_count;
    uint32_t signatures_ptr;
    uint32_t metas_ptr;
    uint32_t row_count;
    uint32_t witnesses_ptr;
    uint32_t results_ptr;
    uint32_t reused_bytes;
    uint32_t reused_glossaries;
} SourceCrcReceipt;

static SourceCrcReceipt source_crc_receipt;
static volatile uint32_t source_crc_receipt_ready;
static uint32_t source_crc_epoch;

static void source_crc_begin(
    SourceCrcAccumulator* state, const uint8_t* src, uint32_t length,
    const uint32_t* spans, uint32_t bank_count, uint32_t* results
) {
    state->active = 0u;
    if (spans == 0 || bank_count == 0u || results == 0) { return; }
    uint32_t end = 0u;
    for (uint32_t bank = 0u; bank < bank_count; ++bank) {
        const uint32_t start = spans[bank * 2u];
        const uint32_t size = spans[bank * 2u + 1u];
        if (start != end || start > length || size > length - start) { return; }
        results[bank * 3u] = start;
        results[bank * 3u + 1u] = size;
        end = start + size;
    }
    if (end != length) { return; }
    state->src = src;
    state->results = results;
    state->bank = 0u;
    state->bank_count = bank_count;
    state->cursor = 0u;
    state->bank_end = results[1];
    state->crc = 0u;
    state->reused_bytes = 0u;
    state->reused_glossaries = 0u;
    state->shift_length = 0u;
    state->shift_factor = 0x80000000u;
    for (uint32_t i = 0u; i < SOURCE_CRC_RING_SIZE; ++i) { state->ring[i].row = 0xffffffffu; }
    (void)crc32_bytes(src, 0u);
    state->active = 1u;
}

static void source_crc_finish_bank(SourceCrcAccumulator* state) {
    state->results[state->bank * 3u + 2u] = crc32_update_gap(
        state->crc, state->src + state->cursor, state->bank_end - state->cursor);
    ++state->bank;
    state->cursor = state->bank_end;
    state->crc = 0u;
    if (state->bank < state->bank_count) {
        state->bank_end = state->cursor + state->results[state->bank * 3u + 1u];
    }
}

static void source_crc_add_row(
    SourceCrcAccumulator* state, const TermRowMeta* row, uint32_t index, uint32_t witness
) {
    const uint32_t start = row->glossary_start;
    const uint32_t length = row->glossary_length;
    while (state->bank < state->bank_count && start >= state->bank_end) {
        source_crc_finish_bank(state);
    }
    if (state->bank == state->bank_count || start < state->cursor ||
        length == 0u || length > state->bank_end - start) {
        state->active = 0u;
        return;
    }
    uint32_t glossary_crc;
    if (witness == 0xffffffffu) {
        glossary_crc = crc32_bytes(state->src + start, length);
    } else {
        const SourceCrcRingEntry* prior = &state->ring[witness % SOURCE_CRC_RING_SIZE];
        if (witness >= index || index - witness > SOURCE_CRC_RING_SIZE ||
            prior->row != witness || prior->length != length) {
            /* A missed ring entry never grants equality or consumes the IDs.
             * The unchanged verifier can still use the full witness array. */
            state->active = 0u;
            return;
        }
        glossary_crc = prior->crc;
        state->reused_bytes += length;
        ++state->reused_glossaries;
    }
    state->crc = crc32_update_gap(state->crc, state->src + state->cursor, start - state->cursor);
    state->crc = source_crc_shift_combine(&state->shift_length, &state->shift_factor, state->crc, length) ^ glossary_crc;
    state->cursor = start + length;
    /* Read a distance-window witness before replacing the same modulo slot. */
    state->ring[index % SOURCE_CRC_RING_SIZE] = (SourceCrcRingEntry){index, length, glossary_crc};
}

/* Compute deferred bank CRCs after the hot parse loop finishes so witness
 * lookups and shift-table probes never thrash L1D during JSON parsing.
 * When no witnesses occurred, hash each bank contiguously with SIMD128.
 * Never mutates witnesses[] (required for receipt-mode contract). */
static __attribute__((noinline)) int source_crc_compute_post_parse(
    const uint8_t* src, uint32_t length,
    const uint32_t* spans, uint32_t bank_count, uint32_t* results,
    const TermRowMeta* rows, const uint32_t* witnesses, uint32_t row_count,
    uint32_t total_witness_hits,
    uint32_t* out_reused_bytes, uint32_t* out_reused_glossaries
) {
    if (spans == 0 || bank_count == 0u || results == 0 || row_count == 0u) { return 0; }
    // SIMD128 folded crc32_bytes scans contiguous banks at ~10 GB/s; witness-combine
    // only beats it when reused glossaries cover >= 50% of bank bytes and average >= 2 KiB.
    const uint64_t min_witness_bytes = (uint64_t)total_witness_hits * 2048ull;
    uint64_t total_witness_bytes = 0ull;
    // Witness spans are disjoint. If even the entire source would miss
    // the average, skip the row metadata walk and verify each full bank.
    if (total_witness_hits != 0u && min_witness_bytes <= length) {
        for (uint32_t r = 0u; r < row_count; ++r) {
            if (witnesses[r] != 0xffffffffu) {
                total_witness_bytes += rows[r].glossary_length;
            }
        }
    }
    if (
        total_witness_hits == 0u ||
        total_witness_bytes < (uint64_t)(length >> 1u) ||
        total_witness_bytes < min_witness_bytes
    ) {
        uint32_t end = 0u;
        for (uint32_t bank = 0u; bank < bank_count; ++bank) {
            const uint32_t start = spans[bank * 2u];
            const uint32_t size = spans[bank * 2u + 1u];
            if (start != end || start > length || size > length - start) { return 0; }
            results[bank * 3u] = start;
            results[bank * 3u + 1u] = size;
            end = start + size;
        }
        if (end != length) { return 0; }
        for (uint32_t bank = 0u; bank < bank_count; ++bank) {
            results[bank * 3u + 2u] = crc32_bytes(src + results[bank * 3u], results[bank * 3u + 1u]);
        }
        *out_reused_bytes = 0u;
        *out_reused_glossaries = 0u;
        return 1;
    }
    SourceCrcAccumulator state;
    source_crc_begin(&state, src, length, spans, bank_count, results);
    if (state.active == 0u) { return 0; }
    uint32_t prev_end = 0u;
    uint32_t check_bank = 0u;
    uint32_t check_bank_end = results[1];
    _Static_assert(SOURCE_CRC_RING_SIZE <= 32u, "SOURCE_CRC_RING_SIZE must fit in uint32_t mask");
    uint32_t ref_mask = 0u;
    const uint32_t ref_init_limit = row_count < SOURCE_CRC_RING_SIZE ? row_count : SOURCE_CRC_RING_SIZE;
    for (uint32_t k = 1u; k < ref_init_limit; ++k) {
        const uint32_t w = witnesses[k];
        if (w != 0xffffffffu && w < k) { ref_mask |= 1u << w; }
    }
    for (uint32_t r = 0u; r < row_count; ++r) {
        if (row_count - r > SOURCE_CRC_RING_SIZE) {
            const uint32_t w = witnesses[r + SOURCE_CRC_RING_SIZE];
            if (w != 0xffffffffu && w >= r && w - r < SOURCE_CRC_RING_SIZE) {
                ref_mask |= 1u << (w - r);
            }
        }
        const uint32_t referenced = ref_mask & 1u;
        ref_mask >>= 1u;
        const uint32_t start = rows[r].glossary_start;
        const uint32_t glen = rows[r].glossary_length;
        while (check_bank < bank_count && start >= check_bank_end) {
            ++check_bank;
            if (check_bank < bank_count) {
                check_bank_end = results[check_bank * 3u] + results[check_bank * 3u + 1u];
            }
        }
        if (check_bank == bank_count || start < prev_end || glen == 0u || glen > check_bank_end - start) {
            return 0;
        }
        prev_end = start + glen;
        const uint32_t witness = witnesses[r];
        if (witness == 0xffffffffu && referenced == 0u) { continue; }
        source_crc_add_row(&state, &rows[r], r, witness);
        if (state.active == 0u) { return 0; }
    }
    while (state.bank < state.bank_count) { source_crc_finish_bank(&state); }
    *out_reused_bytes = state.reused_bytes;
    *out_reused_glossaries = state.reused_glossaries;
    return 1;
}

#if defined(TERM_BANK_CRC_TEST)
__attribute__((visibility("default")))
uint32_t term_bank_crc32_combine_test(uint32_t first, uint32_t second, uint32_t second_length) {
    return crc32_multiply_mod(first, crc32_shift_factor(second_length)) ^ second;
}
#endif

/* The witness array comes only from reuse_validated_glossary: each ID proves
 * full raw-byte equality with a previously parsed glossary in this invocation.
 * Canonical content IDs MUST NOT be used here. Consume the IDs in source order,
 * replacing them with CRCs; no content-dependent cache survives this call.
 * Passing no rows performs the ordinary whole-bank verification for failures
 * and non-fused fallback paths. The optional receipt is only for the private,
 * synchronous fused-parse-to-verify handshake: no source/result view escapes
 * and no writer or await intervenes. Pointer identity alone is not proof that
 * arbitrary caller-owned source bytes stayed unchanged. */
__attribute__((visibility("default")))
int32_t verify_term_bank_source_crcs(
    uint32_t json_ptr,
    uint32_t json_length,
    uint32_t bank_spans_ptr,
    uint32_t bank_count,
    uint32_t signatures_ptr,
    uint32_t metas_ptr,
    uint32_t row_count,
    uint32_t glossary_witnesses_ptr,
    uint32_t stats_ptr,
    uint32_t source_crc_results_ptr
) {
    const uint32_t receipt_ready = source_crc_receipt_ready;
    source_crc_receipt_ready = 0u; /* Consume before validation or trapping reads. */
    const SourceCrcReceipt receipt = source_crc_receipt;
    if (json_ptr == 0u || bank_spans_ptr == 0u || bank_count == 0u || signatures_ptr == 0u ||
        (row_count != 0u && (metas_ptr == 0u || glossary_witnesses_ptr == 0u))) { return -1; }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    const uint32_t* spans = (const uint32_t*)(uintptr_t)bank_spans_ptr;
    const uint32_t* signatures = (const uint32_t*)(uintptr_t)signatures_ptr;
    const TermRowMeta* rows = (const TermRowMeta*)(uintptr_t)metas_ptr;
    uint32_t* witnesses = (uint32_t*)(uintptr_t)glossary_witnesses_ptr;
    uint32_t* stats = (uint32_t*)(uintptr_t)stats_ptr;
    if (receipt_ready != 0u && source_crc_results_ptr != 0u && row_count != 0u &&
        receipt.epoch == source_crc_epoch && receipt.json_ptr == json_ptr &&
        receipt.json_length == json_length && receipt.spans_ptr == bank_spans_ptr &&
        receipt.bank_count == bank_count && receipt.signatures_ptr == signatures_ptr &&
        receipt.metas_ptr == metas_ptr && receipt.row_count == row_count &&
        receipt.witnesses_ptr == glossary_witnesses_ptr && receipt.results_ptr == source_crc_results_ptr) {
        const uint32_t* results = (const uint32_t*)(uintptr_t)source_crc_results_ptr;
        uint32_t bank = 0u;
        for (; bank < bank_count; ++bank) {
            if (spans[bank * 2u] != results[bank * 3u] ||
                spans[bank * 2u + 1u] != results[bank * 3u + 1u]) { break; }
            /* Compare the current ZIP signatures, never a cached success bit.
             * Preserve first-bank CRC precedence over later span failures. */
            if (results[bank * 3u + 2u] != signatures[bank]) { return -4; }
        }
        if (bank == bank_count) {
            if (stats != 0) {
                stats[0] = json_length - receipt.reused_bytes;
                stats[1] = receipt.reused_bytes;
                stats[2] = receipt.reused_glossaries;
            }
            return 0;
        }
        /* Changed metadata falls through with the original witness IDs. */
    }
    uint32_t next_row = 0u;
    uint32_t bank_end = 0u;
    uint32_t reused_bytes = 0u;
    uint32_t reused_glossaries = 0u;
    uint32_t shift_length = 0u;
    uint32_t shift_factor = 0x80000000u;
    /* Initialize the shared, input-independent slicing tables before gaps. */
    (void)crc32_bytes(src, 0u);
    for (uint32_t bank = 0u; bank < bank_count; ++bank) {
        const uint32_t start = spans[bank * 2u];
        const uint32_t length = spans[bank * 2u + 1u];
        if (start != bank_end || start > json_length || length > json_length - start) { return -1; }
        bank_end = start + length;
        uint32_t crc;
        if (row_count == 0u) {
            crc = crc32_bytes(src + start, length);
        } else {
            uint32_t cursor = start;
            crc = 0u;
            while (next_row < row_count && rows[next_row].glossary_start < bank_end) {
                const uint32_t glossary_start = rows[next_row].glossary_start;
                const uint32_t glossary_length = rows[next_row].glossary_length;
                if (glossary_start < cursor || glossary_length == 0u || glossary_length > bank_end - glossary_start) { return -1; }
                crc = crc32_update_gap(crc, src + cursor, glossary_start - cursor);
                const uint32_t witness = witnesses[next_row];
                uint32_t glossary_crc;
                if (witness == 0xffffffffu) {
                    glossary_crc = crc32_bytes(src + glossary_start, glossary_length);
                } else {
                    if (witness >= next_row || rows[witness].glossary_length != glossary_length) { return -1; }
                    glossary_crc = witnesses[witness];
                    reused_bytes += glossary_length;
                    ++reused_glossaries;
                }
                witnesses[next_row] = glossary_crc;
                crc = source_crc_shift_combine(&shift_length, &shift_factor, crc, glossary_length) ^ glossary_crc;
                cursor = glossary_start + glossary_length;
                ++next_row;
            }
            crc = crc32_update_gap(crc, src + cursor, bank_end - cursor);
        }
        if (crc != signatures[bank]) { return -4; }
    }
    if (bank_end != json_length || next_row != row_count) { return -1; }
    if (stats != 0) {
        stats[0] = json_length - reused_bytes;
        stats[1] = reused_bytes;
        stats[2] = reused_glossaries;
    }
    return 0;
}

static uint32_t align8(uint32_t value) {
    return (value + 7u) & ~7u;
}

static int ensure_memory(uint32_t required_bytes) {
    const uint32_t current_pages = __builtin_wasm_memory_size(0);
    // A full wasm32 heap has 65536 pages; its byte size exceeds uint32_t.
    // Round the request in page units without overflowing at UINT32_MAX.
    const uint32_t required_pages = required_bytes / WASM_PAGE_SIZE +
        (required_bytes % WASM_PAGE_SIZE != 0u);
    if (required_pages <= current_pages) {
        return 1;
    }
    const uint32_t grow_pages = required_pages - current_pages;
    int32_t rc = __builtin_wasm_memory_grow(0, grow_pages);
    return rc >= 0;
}

static inline uint32_t read_u32_le(const uint8_t* src) {
    uint32_t value;
    __builtin_memcpy(&value, src, sizeof(value));
    return value;
}

static int content_bytes_equal_between(const uint8_t*, uint32_t, const uint8_t*, uint32_t, uint32_t);

// Variable-size memory.copy on shared WASM memory is expensive for
// short fields. Read and write only the span, overlapping the ends when
// needed. As with memcpy, the source and destination must be disjoint.
static inline __attribute__((always_inline)) void copy_term_span(
    uint8_t* dst, const uint8_t* src, uint32_t length
) {
    if (length <= 16u) {
        if (length >= 8u) {
            __builtin_memcpy(dst, src, 8u);
            __builtin_memcpy(dst + (length - 8u), src + (length - 8u), 8u);
        } else if (length >= 4u) {
            __builtin_memcpy(dst, src, 4u);
            __builtin_memcpy(dst + (length - 4u), src + (length - 4u), 4u);
        } else if (length >= 2u) {
            __builtin_memcpy(dst, src, 2u);
            dst[length - 1u] = src[length - 1u];
        } else if (length != 0u) {
            dst[0] = src[0];
        }
    } else if (length <= 256u) {
        uint32_t pos = 0u;
        do {
            __builtin_memcpy(dst + pos, src + pos, 16u);
            pos += 16u;
        } while (pos < length - 16u);
        __builtin_memcpy(dst + (length - 16u), src + (length - 16u), 16u);
    } else {
        __builtin_memcpy(dst, src, length);
    }
}

static __attribute__((always_inline)) inline int short_bytes_equal(
    const uint8_t* first,
    const uint8_t* second,
    uint32_t length
) {
    if (length == 2u) {
        uint16_t a, b;
        __builtin_memcpy(&a, first, sizeof(a));
        __builtin_memcpy(&b, second, sizeof(b));
        return a == b;
    }
    if (length <= 16u) {
        if (length >= 8u) {
            uint64_t a0, b0, a1, b1;
            __builtin_memcpy(&a0, first, sizeof(a0));
            __builtin_memcpy(&b0, second, sizeof(b0));
            __builtin_memcpy(&a1, first + length - 8u, sizeof(a1));
            __builtin_memcpy(&b1, second + length - 8u, sizeof(b1));
            return ((a0 ^ b0) | (a1 ^ b1)) == 0u;
        }
        if (length >= 4u) {
            uint32_t a0, b0, a1, b1;
            __builtin_memcpy(&a0, first, sizeof(a0));
            __builtin_memcpy(&b0, second, sizeof(b0));
            __builtin_memcpy(&a1, first + length - 4u, sizeof(a1));
            __builtin_memcpy(&b1, second + length - 4u, sizeof(b1));
            return ((a0 ^ b0) | (a1 ^ b1)) == 0u;
        }
        if (length == 0u) { return 1; }
        if (first[0] != second[0]) { return 0; }
        return length == 1u || (first[1] == second[1] && first[2] == second[2]);
    }
    return content_bytes_equal_between(first, 0u, second, 0u, length);
}

static uint32_t read_content_signature(
    const uint8_t* bytes,
    uint32_t length,
    uint32_t offset
) {
    if (offset >= length) { return 0u; }
    const uint32_t remaining = length - offset;
    if (remaining >= 4u) {
        return read_u32_le(bytes + offset);
    }
    uint32_t result = 0u;
    for (uint32_t i = 0u; i < remaining; ++i) {
        result |= (uint32_t)bytes[offset + i] << (i * 8u);
    }
    return result;
}

__attribute__((visibility("default")))
void wasm_reset_heap(void) {
    source_crc_receipt_ready = 0u;
    ++source_crc_epoch;
    heap_ptr = (uint32_t)(uintptr_t)&__heap_base;
}

__attribute__((visibility("default")))
uint32_t wasm_zero(uint32_t ptr, uint32_t byte_len) {
    if (byte_len == 0u) { return 1u; }
    const uint32_t base = (uint32_t)(uintptr_t)&__heap_base;
    const uint64_t mem_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if (ptr < base || (uint64_t)ptr + (uint64_t)byte_len > mem_bytes) {
        return 0u;
    }
    __builtin_memset((void*)(uintptr_t)ptr, 0, byte_len);
    return 1u;
}

__attribute__((visibility("default")))
uint32_t wasm_alloc(uint32_t size) {
    if (heap_ptr == 0u) {
        wasm_reset_heap();
    }
    if (size > UINT32_MAX - 7u) {
        return 0u;
    }
    uint32_t aligned_size = align8(size);
    uint32_t start = align8(heap_ptr);
    if (start > UINT32_MAX - aligned_size) {
        return 0u;
    }
    uint32_t end = start + aligned_size;
    if (!ensure_memory(end)) {
        return 0u;
    }
    heap_ptr = end;
    return start;
}

__attribute__((visibility("default")))
uint32_t wasm_get_heap_ptr(void) {
    if (heap_ptr == 0u) {
        wasm_reset_heap();
    }
    return heap_ptr;
}

__attribute__((visibility("default")))
void wasm_set_heap_ptr(uint32_t ptr) {
    const uint32_t base = align8((uint32_t)(uintptr_t)&__heap_base);
    const uint64_t current_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if (ptr >= base && (uint64_t)ptr <= current_bytes) {
        heap_ptr = align8(ptr);
    }
}

__attribute__((visibility("default")))
uint32_t wasm_alloc_no_grow(uint32_t size) {
    if (heap_ptr == 0u) {
        wasm_reset_heap();
    }
    if (size > UINT32_MAX - 7u) {
        return 0u;
    }
    const uint32_t aligned_size = align8(size);
    const uint32_t start = align8(heap_ptr);
    if (start > UINT32_MAX - aligned_size) {
        return 0u;
    }
    const uint32_t end = start + aligned_size;
    const uint64_t current_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if ((uint64_t)end > current_bytes) {
        return 0u;
    }
    heap_ptr = end;
    return start;
}

__attribute__((visibility("default")))
uint32_t wasm_get_last_parse_capacity(void) {
    return last_parse_capacity;
}

__attribute__((visibility("default")))
uint32_t wasm_get_last_content_capacity(void) {
    return last_content_capacity;
}

static int grow_term_row_buffer(
    uint32_t out_ptr,
    uint32_t old_capacity,
    uint32_t* out_capacity
) {
    const uint32_t row_size = (uint32_t)sizeof(TermRowMeta);
    const uint32_t max_capacity = (UINT32_MAX - 7u) / row_size;
    if (old_capacity >= max_capacity) { return 0; }
    uint32_t growth = old_capacity / 2u;
    if (growth < 8192u) { growth = 8192u; }
    const uint32_t new_capacity = old_capacity > max_capacity - growth ?
        max_capacity :
        old_capacity + growth;
    const uint32_t old_bytes = align8(old_capacity * row_size);
    const uint32_t new_bytes = align8(new_capacity * row_size);
    if (out_ptr > UINT32_MAX - old_bytes) { return 0; }
    const uint32_t expected_end = out_ptr + old_bytes;
    if (heap_ptr != expected_end) { return 0; }
    const uint32_t extra_ptr = wasm_alloc(new_bytes - old_bytes);
    if (extra_ptr == 0u || extra_ptr != expected_end) { return 0; }
    *out_capacity = new_capacity;
    last_parse_capacity = new_capacity;
    return 1;
}

static int grow_content_buffer(
    uint32_t out_ptr,
    uint32_t old_capacity,
    uint32_t* out_capacity
) {
    const uint32_t max_capacity = 0x7fffffffu;
    if (old_capacity >= max_capacity) { return 0; }
    uint32_t growth = old_capacity / 2u;
    if (growth < 1048576u) { growth = 1048576u; }
    const uint32_t new_capacity = old_capacity > max_capacity - growth ?
        max_capacity :
        old_capacity + growth;
    const uint32_t old_bytes = align8(old_capacity);
    const uint32_t new_bytes = align8(new_capacity);
    if (out_ptr > UINT32_MAX - old_bytes) { return 0; }
    const uint32_t expected_end = out_ptr + old_bytes;
    if (heap_ptr != expected_end) { return 0; }
    const uint32_t extra_ptr = wasm_alloc(new_bytes - old_bytes);
    if (extra_ptr == 0u || extra_ptr != expected_end) { return 0; }
    *out_capacity = new_capacity;
    last_content_capacity = new_capacity;
    return 1;
}

static int is_ws(uint8_t c) {
    return c == ' ' || c == '\n' || c == '\r' || c == '\t';
}

static inline uint32_t skip_ws(const uint8_t* src, uint32_t len, uint32_t i) {
    while (i < len && is_ws(src[i])) {
        while (i + 8u <= len) {
            uint64_t word;
            __builtin_memcpy(&word, src + i, 8u);
            if (word != 0x2020202020202020ULL) { break; }
            i += 8u;
        }
        if (i < len && is_ws(src[i])) { ++i; }
    }
    return i;
}

static inline uint64_t has_zero_byte64(uint64_t value) {
    return (value - UINT64_C(0x0101010101010101)) & ~value & UINT64_C(0x8080808080808080);
}

static inline uint64_t has_control_byte64(uint64_t value) {
    return (value - UINT64_C(0x2020202020202020)) & ~value & UINT64_C(0x8080808080808080);
}

static int is_hex_digit(uint8_t value) {
    return (value >= '0' && value <= '9') ||
        (value >= 'a' && value <= 'f') ||
        (value >= 'A' && value <= 'F');
}

static __attribute__((noinline)) int parse_string_span_slow(
    const uint8_t* src, uint32_t len, uint32_t i, uint32_t* out_end, uint32_t* out_has_escape, uint32_t* out_has_non_ascii, uint32_t non_ascii_init
) {
    uint32_t has_escape = 0u;
    uint32_t non_ascii = non_ascii_init;
#if defined(__wasm_simd128__)
    const v128_t v_quote = wasm_i8x16_splat('"');
    const v128_t v_backslash = wasm_i8x16_splat('\\');
    const v128_t v_space = wasm_i8x16_splat(0x20);
#endif
    while (i < len) {
#if defined(__wasm_simd128__)
        while (i + 16u <= len) {
            const v128_t chunk = wasm_v128_load(src + i);
            const v128_t special = wasm_v128_or(
                wasm_v128_or(wasm_i8x16_eq(chunk, v_quote), wasm_i8x16_eq(chunk, v_backslash)),
                wasm_u8x16_lt(chunk, v_space)
            );
            if (wasm_v128_any_true(special)) {
                const uint32_t bit = (uint32_t)__builtin_ctz((uint32_t)wasm_i8x16_bitmask(special));
                if (out_has_non_ascii != 0 && non_ascii == 0u) {
                    const uint32_t hi_mask = (uint32_t)wasm_i8x16_bitmask(chunk);
                    if ((hi_mask & ((1u << bit) - 1u)) != 0u) { non_ascii = 1u; }
                }
                i += bit;
                break;
            }
            if (out_has_non_ascii != 0) { non_ascii |= (uint32_t)wasm_i8x16_bitmask(chunk); }
            i += 16u;
        }
#endif
        while (i + 8u <= len) {
            uint64_t word;
            __builtin_memcpy(&word, src + i, sizeof(word));
            const uint64_t special =
                has_zero_byte64(word ^ UINT64_C(0x2222222222222222)) |
                has_zero_byte64(word ^ UINT64_C(0x5c5c5c5c5c5c5c5c)) |
                has_control_byte64(word);
            if (special != 0u) {
                const uint32_t b = (uint32_t)__builtin_ctzll(special) / 8u;
                if (out_has_non_ascii != 0 && non_ascii == 0u) {
                    const uint64_t before_mask = b == 0u ? 0u : ((UINT64_C(1) << (b * 8u)) - 1u);
                    if ((word & before_mask & UINT64_C(0x8080808080808080)) != 0u) { non_ascii = 1u; }
                }
                i += b;
                break;
            }
            if (out_has_non_ascii != 0 && (word & UINT64_C(0x8080808080808080)) != 0u) { non_ascii = 1u; }
            i += 8u;
        }
        if (i >= len) { break; }
        uint8_t c = src[i];
        if (c == '"') {
            *out_end = i + 1u;
            if (out_has_escape != 0) { *out_has_escape = has_escape; }
            if (out_has_non_ascii != 0) { *out_has_non_ascii = non_ascii != 0u ? 1u : 0u; }
            return 1;
        }
        if (c == '\\') {
            has_escape = 1u;
            if (i + 1u >= len) { return 0; }
            const uint8_t escape = src[i + 1u];
            if (escape == 'u') {
                if (i + 6u > len) { return 0; }
                for (uint32_t j = i + 2u; j < i + 6u; ++j) {
                    if (!is_hex_digit(src[j])) { return 0; }
                }
                i += 6u;
                continue;
            }
            if (
                escape != '"' && escape != '\\' && escape != '/' &&
                escape != 'b' && escape != 'f' && escape != 'n' &&
                escape != 'r' && escape != 't'
            ) { return 0; }
            i += 2u;
            continue;
        }
        if (c < 0x20u) { return 0; }
        if (c >= 0x80u) { non_ascii = 1u; }
        ++i;
    }
    return 0;
}

static __attribute__((always_inline)) inline int parse_string_span_with_flags(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end, uint32_t* out_has_escape, uint32_t* out_has_non_ascii
) {
    if (start >= len || src[start] != '"') { return 0; }
    uint32_t i = start + 1u;
    if (i < len && src[i] == '"') {
        *out_end = i + 1u;
        if (out_has_escape != 0) { *out_has_escape = 0u; }
        if (out_has_non_ascii != 0) { *out_has_non_ascii = 0u; }
        return 1;
    }
    uint32_t non_ascii = 0u;
#if defined(__wasm_simd128__)
    const v128_t v_quote = wasm_i8x16_splat('"');
    const v128_t v_backslash = wasm_i8x16_splat('\\');
    const v128_t v_space = wasm_i8x16_splat(0x20);
    while (i + 16u <= len) {
        const v128_t chunk = wasm_v128_load(src + i);
        const v128_t special = wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(chunk, v_quote), wasm_i8x16_eq(chunk, v_backslash)),
            wasm_u8x16_lt(chunk, v_space)
        );
        const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(special);
        if (mask != 0u) {
            const uint32_t bit = (uint32_t)__builtin_ctz(mask);
            if (out_has_non_ascii != 0 && non_ascii == 0u) {
                const uint32_t hi_mask = (uint32_t)wasm_i8x16_bitmask(chunk);
                if ((hi_mask & ((1u << bit) - 1u)) != 0u) { non_ascii = 1u; }
            }
            i += bit;
            if (src[i] == '"') {
                *out_end = i + 1u;
                if (out_has_escape != 0) { *out_has_escape = 0u; }
                if (out_has_non_ascii != 0) { *out_has_non_ascii = non_ascii != 0u ? 1u : 0u; }
                return 1;
            }
            return parse_string_span_slow(src, len, i, out_end, out_has_escape, out_has_non_ascii, non_ascii);
        }
        if (out_has_non_ascii != 0) { non_ascii |= (uint32_t)wasm_i8x16_bitmask(chunk); }
        i += 16u;
    }
#endif
    return parse_string_span_slow(src, len, i, out_end, out_has_escape, out_has_non_ascii, non_ascii);
}

static __attribute__((always_inline)) inline int parse_string_span_with_escape(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end, uint32_t* out_has_escape
) {
    return parse_string_span_with_flags(src, len, start, out_end, out_has_escape, 0);
}

static __attribute__((always_inline)) inline int parse_string_span(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end) {
    return parse_string_span_with_escape(src, len, start, out_end, 0);
}

static uint32_t key_hex4(const uint8_t* p);

/* Compare a short ASCII keyword without allocating or decoding an arbitrary
 * JSON string. Escapes and literal characters have the same field identity.
 * end is a logical token/bank boundary, never the size of the WASM heap. */
static int json_string_matches_ascii_escaped(
    const uint8_t* src, uint32_t start, uint32_t end,
    const char* keyword, uint32_t keyword_length
) {
    if (start >= end || src[start] != '"') { return 0; }
    uint32_t i = start + 1u;
    for (uint32_t k = 0u; k < keyword_length; ++k) {
        if (i >= end) { return 0; }
        uint32_t c = src[i++];
        if (c == '\\') {
            if (end - i < 5u || src[i] != 'u') { return 0; }
            c = key_hex4(src + i + 1u);
            i += 5u;
        }
        if (c != (uint8_t)keyword[k]) { return 0; }
    }
    return i < end && src[i] == '"';
}

/* Keep the common literal comparison small enough to specialize at each call
 * site. Escaped spellings still use the same complete bounded decoder. */
static __attribute__((always_inline)) inline int json_string_matches_ascii(
    const uint8_t* src, uint32_t start, uint32_t end,
    const char* keyword, uint32_t keyword_length
) {
    if (start >= end || src[start] != '"') { return 0; }
    uint32_t i = start + 1u;
    for (uint32_t k = 0u; k < keyword_length; ++k) {
        if (i >= end) { return 0; }
        const uint8_t c = src[i++];
        if (c == '\\') {
            return json_string_matches_ascii_escaped(src, start, end, keyword, keyword_length);
        }
        if (c != (uint8_t)keyword[k]) { return 0; }
    }
    return i < end && src[i] == '"';
}

static int is_media_marker_at(const uint8_t* src, uint32_t len, uint32_t i) {
    return json_string_matches_ascii(src, i, len, "img", 3u) ||
        json_string_matches_ascii(src, i, len, "image", 5u);
}

static inline int type_text_pair_at(const uint8_t* src, uint32_t len, uint32_t key_start, uint32_t key_end) {
    if (!json_string_matches_ascii(src, key_start, key_end, "type", 4u)) { return 0; }
    const uint32_t separator = skip_ws(src, len, key_end);
    if (separator >= len || src[separator] != ':') { return 0; }
    const uint32_t value_start = skip_ws(src, len, separator + 1u);
    return json_string_matches_ascii(src, value_start, len, "text", 4u);
}

static int scan_scalar_span(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end) {
    if (start >= len) { return 0; }
    uint32_t i = start;
    while (i < len) {
        const uint8_t c = src[i];
        if (c == ',' || c == ']' || c == '}' || is_ws(c)) { break; }
        ++i;
    }
    if (i == start) { return 0; }
    *out_end = i;
    return 1;
}

static int parse_scalar_span(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end);

enum {
    COMMON_STRUCTURED_KEY_NONE, COMMON_STRUCTURED_KEY_CONTENT, COMMON_STRUCTURED_KEY_TAG
};

/* These complete ASCII literals are already valid JSON strings. Matching
 * their closing quote avoids repeated span/media/type tests for common
 * structured-content keys. Return their kind for required-field validation;
 * escaped and other keys use the full parser. */
static inline int parse_common_structured_key_span(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end) {
    if (start >= len) { return COMMON_STRUCTURED_KEY_NONE; }
    if (len - start >= 9u) {
        uint64_t word;
        __builtin_memcpy(&word, src + start, sizeof(word));
        if (word == UINT64_C(0x746e65746e6f6322) && src[start + 8u] == '"') {
            *out_end = start + 9u;
            return COMMON_STRUCTURED_KEY_CONTENT;
        }
    }
    if (len - start >= 5u) {
        uint32_t word;
        __builtin_memcpy(&word, src + start, sizeof(word));
        if (word == UINT32_C(0x67617422) && src[start + 4u] == '"') {
            *out_end = start + 5u;
            return COMMON_STRUCTURED_KEY_TAG;
        }
    }
    return COMMON_STRUCTURED_KEY_NONE;
}

/* A single ASCII space is common after a structured-content delimiter.
 * Preserve the normalization hint before consuming it. */
static __attribute__((always_inline)) inline uint32_t advance_glossary_delimiter(
    const uint8_t* src, uint32_t len, uint32_t at, uint32_t* normalization_hint
) {
    uint32_t next = at + 1u;
    if (next < len && src[next] == ' ') {
        if (normalization_hint != 0) { *normalization_hint = 1u; }
        ++next;
    }
    return next;
}

/* Short literal tags can consume their colon and following comma or closing brace together. */
static inline uint32_t common_structured_tag_end(const uint8_t* src, uint32_t len, uint32_t start) {
    if (start >= len || src[start] != ':') { return 0u; }
    uint32_t value = start + 1u;
    if (value < len && src[value] == ' ') { ++value; }
    if (len - value < 4u) { return 0u; }
    uint32_t prefix;
    __builtin_memcpy(&prefix, src + value, sizeof(prefix));
    switch (prefix) {
        case UINT32_C(0x76696422): /* "div */
            return len - value >= 6u && src[value + 4u] == '"' && (src[value + 5u] == ',' || src[value + 5u] == '}') ? value + 6u : 0u;
        case UINT32_C(0x61707322): /* "spa */
            return len - value >= 7u && src[value + 4u] == 'n' && src[value + 5u] == '"' && (src[value + 6u] == ',' || src[value + 6u] == '}') ? value + 7u : 0u;
        case UINT32_C(0x62757222): /* "rub */
            return len - value >= 7u && src[value + 4u] == 'y' && src[value + 5u] == '"' && (src[value + 6u] == ',' || src[value + 6u] == '}') ? value + 7u : 0u;
        case UINT32_C(0x22747222): /* "rt" */
        case UINT32_C(0x226c7522): /* "ul" */
        case UINT32_C(0x22696c22): /* "li" */
        case UINT32_C(0x22647422): /* "td" */
        case UINT32_C(0x22687422): /* "th" */
        case UINT32_C(0x22727422): /* "tr" */
        case UINT32_C(0x226c6f22): /* "ol" */
            return len - value >= 5u && (src[value + 4u] == ',' || src[value + 4u] == '}') ? value + 5u : 0u;
        case UINT32_C(0x2c226122): /* "a", */
        case UINT32_C(0x7d226122): /* "a"} */
            return value + 4u;
        default:
            return 0u;
    }
}

typedef enum CompactGlossaryUlResult {
    COMPACT_GLOSSARY_UL_NO_MATCH,
    COMPACT_GLOSSARY_UL_COMPLETE_OBJECT,
    COMPACT_GLOSSARY_UL_CONTENT_PREFIX,
} CompactGlossaryUlResult;

static CompactGlossaryUlResult parse_compact_glossary_ul(
    const uint8_t* src, uint32_t len, uint32_t start,
    uint32_t* out_next, int media_hints
);

typedef enum {
    COMPACT_REFERENCE_MISS,
    COMPACT_REFERENCE_COMPLETE,
    COMPACT_REFERENCE_FIRST_LABEL,
    COMPACT_REFERENCE_AFTER_LABEL,
    COMPACT_REFERENCE_VALUE,
    COMPACT_REFERENCE_AFTER_VALUE,
    COMPACT_REFERENCE_INVALID
} CompactReferenceResult;

static CompactReferenceResult parse_compact_glossary_reference_sibling(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end, uint32_t* media_hint
);

static inline int consume_glossary_literal(
    const uint8_t* src, uint32_t len, uint32_t* pos, const char* literal, uint32_t size
);

/* Two compact table-cell fields contain only fixed JSON punctuation, keys and
 * values. Leave the following delimiter to the ordinary object state so extra
 * fields, duplicate keys and malformed suffixes keep normal behavior. */
static inline uint32_t compact_table_cell_fields_end(const uint8_t* src, uint32_t len, uint32_t start) {
    static const char prefix[] = "\"style\":{\"textAlign\":\"";
    static const char left[] = "left";
    static const char center[] = "center";
    static const char tag[] = "\"},\"tag\":\"t";
    uint32_t pos = start;
    if (!consume_glossary_literal(src, len, &pos, prefix, sizeof(prefix) - 1u) || pos >= len) { return 0u; }
    if (src[pos] == 'l') {
        if (!consume_glossary_literal(src, len, &pos, left, sizeof(left) - 1u)) { return 0u; }
    } else if (!consume_glossary_literal(src, len, &pos, center, sizeof(center) - 1u)) {
        return 0u;
    }
    if (!consume_glossary_literal(src, len, &pos, tag, sizeof(tag) - 1u) ||
        len - pos < 2u || (src[pos] != 'd' && src[pos] != 'h') || src[pos + 1u] != '"') { return 0u; }
    return pos + 2u;
}

/* Scan a short, unescaped lowercase ASCII identifier inside a spaced "data"
 * metadata object. Leave 'i'-prefixed strings ("img"/"image") to the general
 * scanner so media hints stay identical. */
static inline uint32_t scan_plain_data_label_string(const uint8_t* src, uint32_t len, uint32_t pos) {
    if (pos >= len || src[pos] != '"') { return 0u; }
    ++pos;
    if (pos >= len || src[pos] == '"') { return 0u; }
    if (src[pos] == 'i' && len - pos >= 3u && src[pos + 1u] == 'm' && (src[pos + 2u] == 'g' || src[pos + 2u] == 'a')) {
        return 0u;
    }
    const uint32_t remaining = len - pos;
    const uint32_t limit = pos + (remaining < 48u ? remaining : 48u);
    while (pos < limit) {
        const uint8_t c = src[pos];
        if (c == '"') { return pos + 1u; }
        if ((c < 'a' || c > 'z') && (c < '0' || c > '9') && c != '-' && c != '_') { return 0u; }
        ++pos;
    }
    return 0u;
}

/* A nested metadata object with 1-4 plain lowercase label entries can be
 * validated without pushing a parent frame. Escape-bearing, "type", or
 * non-label entries use the normal scanner. */
static inline uint32_t compact_data_content_field_end(const uint8_t* src, uint32_t len, uint32_t start) {
    static const char content_prefix[] = "\"data\": {\"content\": ";
    static const char compact_content_prefix[] = "\"data\":{\"content\":";
    static const char prefix[] = "\"data\": {\"";
    uint32_t pos = start;
    if (consume_glossary_literal(src, len, &pos, content_prefix, sizeof(content_prefix) - 1u)) {
        const uint32_t val_end = scan_plain_data_label_string(src, len, pos);
        if (val_end != 0u && len - val_end >= 2u && src[val_end] == '}' && src[val_end + 1u] == ',') {
            return val_end + 2u;
        }
        return 0u;
    }
    if (consume_glossary_literal(src, len, &pos, compact_content_prefix, sizeof(compact_content_prefix) - 1u)) {
        const uint32_t val_end = scan_plain_data_label_string(src, len, pos);
        if (val_end != 0u && len - val_end >= 2u && src[val_end] == '}' && src[val_end + 1u] == ',') {
            return val_end + 2u;
        }
        return 0u;
    }
    if (!consume_glossary_literal(src, len, &pos, prefix, sizeof(prefix) - 1u)) { return 0u; }
    --pos;
    for (uint32_t field = 0u; field < 4u; ++field) {
        const uint32_t key_end = scan_plain_data_label_string(src, len, pos);
        if (key_end == 0u || len - key_end < 3u || src[key_end] != ':' || src[key_end + 1u] != ' ') { return 0u; }
        if (key_end - pos == 6u && src[pos + 1u] == 't') { return 0u; }
        const uint32_t val_end = scan_plain_data_label_string(src, len, key_end + 2u);
        if (val_end == 0u || len - val_end < 2u) { return 0u; }
        if (src[val_end] == '}' && src[val_end + 1u] == ',') { return val_end + 2u; }
        if (src[val_end] != ',' || src[val_end + 1u] != ' ') { return 0u; }
        pos = val_end + 2u;
    }
    return 0u;
}

/* Validate a ruby spelling and its reading as two ordinary JSON strings.
 * Consume only these two fields; the parent still validates its delimiter
 * and any following fields. Both strings retain the usual media hints. */
static inline uint32_t spaced_ruby_fields_end(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* media_hint
) {
    static const char prefix[] = "\"ruby\", \"content\": [";
    static const char reading_prefix[] = ", {\"tag\": \"rt\", \"content\": ";
    uint32_t spelling = start;
    if (!consume_glossary_literal(src, len, &spelling, prefix, sizeof(prefix) - 1u)) { return 0u; }

    uint32_t spelling_end;
    const uint32_t spelling_limit = len - spelling > 96u ? spelling + 96u : len;
    if (!parse_string_span(src, spelling_limit, spelling, &spelling_end)) { return 0u; }
    uint32_t reading = spelling_end;
    if (!consume_glossary_literal(src, len, &reading, reading_prefix, sizeof(reading_prefix) - 1u)) { return 0u; }
    uint32_t reading_end;
    const uint32_t reading_limit = len - reading > 96u ? reading + 96u : len;
    if (!parse_string_span(src, reading_limit, reading, &reading_end) ||
        len - reading_end < 2u || src[reading_end] != '}' || src[reading_end + 1u] != ']') { return 0u; }
    if (media_hint != 0 && *media_hint == 0u &&
        (is_media_marker_at(src, spelling_end, spelling) || is_media_marker_at(src, reading_end, reading))) {
        *media_hint = 1u;
    }
    return reading_end + 2u;
}

static int try_consume_spaced_ruby(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint
) {
    static const char ruby_open[] = "{\"tag\": \"ruby\", \"content\": [";
    static const char rt_open[] = "{\"tag\": \"rt\", \"content\": ";
    uint32_t p = start;
    if (!consume_glossary_literal(src, len, &p, ruby_open, sizeof(ruby_open) - 1u)) { return 0; }
    uint32_t local_media = 0u;
    int have_item = 0;
    for (;;) {
        if (p >= len) { return 0; }
        if (src[p] == '"') {
            uint32_t se;
            if (!parse_string_span(src, len, p, &se)) { return 0; }
            const uint8_t f = src[p + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, p)) {
                local_media = 1u;
            }
            p = se;
            have_item = 1;
        } else if (consume_glossary_literal(src, len, &p, rt_open, sizeof(rt_open) - 1u)) {
            if (p >= len || src[p] != '"') { return 0; }
            uint32_t se;
            if (!parse_string_span(src, len, p, &se)) { return 0; }
            if (se >= len || src[se] != '}') { return 0; }
            const uint8_t f = src[p + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, p)) {
                local_media = 1u;
            }
            p = se + 1u;
            have_item = 1;
        } else {
            return 0;
        }
        if (p < len && src[p] == ',') {
            ++p;
            if (p < len && src[p] == ' ') { ++p; }
            continue;
        }
        if (have_item && p + 1u < len && src[p] == ']' && src[p + 1u] == '}') {
            if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
            *out_end = p + 2u;
            return 1;
        }
        return 0;
    }
}

static int try_consume_spaced_leaf_span(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint
) {
    static const char span_open[] = "{\"tag\": \"span\", ";
    static const char lang_en[] = "\"lang\": \"en\", ";
    static const char lang_ja[] = "\"lang\": \"ja\", ";
    static const char title_open[] = "\"title\": ";
    static const char data_content_open[] = "\"data\": {\"content\": ";
    static const char data_class_open[] = "\"data\": {\"class\": ";
    static const char code_open[] = "\"code\": ";
    static const char content_open[] = "\"content\": ";
    uint32_t p = start;
    if (!consume_glossary_literal(src, len, &p, span_open, sizeof(span_open) - 1u)) { return 0; }
    uint32_t local_media = 0u;
    for (uint32_t fields = 0u; fields < 4u; ++fields) {
        if (p + 2u >= len || src[p] != '"') { return 0; }
        const uint8_t k = src[p + 1u];
        if (k == 'c') {
            if (!consume_glossary_literal(src, len, &p, content_open, sizeof(content_open) - 1u)) { return 0; }
            if (p >= len || src[p] != '"') { return 0; }
            uint32_t se;
            if (!parse_string_span(src, len, p, &se)) { return 0; }
            if (se >= len || src[se] != '}') { return 0; }
            const uint8_t f = src[p + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, p)) {
                local_media = 1u;
            }
            if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
            *out_end = se + 1u;
            return 1;
        }
        if (k == 'l') {
            if (consume_glossary_literal(src, len, &p, lang_en, sizeof(lang_en) - 1u) ||
                consume_glossary_literal(src, len, &p, lang_ja, sizeof(lang_ja) - 1u)) {
                continue;
            }
            return 0;
        }
        if (k == 't') {
            if (!consume_glossary_literal(src, len, &p, title_open, sizeof(title_open) - 1u)) { return 0; }
            if (p >= len || src[p] != '"') { return 0; }
            uint32_t se;
            if (!parse_string_span(src, len, p, &se)) { return 0; }
            const uint8_t f = src[p + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, p)) {
                local_media = 1u;
            }
            if (se < len && src[se] == '}') {
                if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
                *out_end = se + 1u;
                return 1;
            }
            if (se + 1u >= len || src[se] != ',' || src[se + 1u] != ' ') { return 0; }
            p = se + 2u;
            continue;
        }
        if (k == 'd') {
            uint32_t dp = p;
            if (consume_glossary_literal(src, len, &dp, data_content_open, sizeof(data_content_open) - 1u)) {
                if (dp >= len || src[dp] != '"') { return 0; }
                uint32_t se;
                if (!parse_string_span(src, len, dp, &se)) { return 0; }
                if (se + 2u >= len || src[se] != '}' || src[se + 1u] != ',' || src[se + 2u] != ' ') { return 0; }
                const uint8_t f = src[dp + 1u];
                if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                    is_media_marker_at(src, se, dp)) {
                    local_media = 1u;
                }
                p = se + 3u;
                continue;
            }
            dp = p;
            if (consume_glossary_literal(src, len, &dp, data_class_open, sizeof(data_class_open) - 1u)) {
                if (dp >= len || src[dp] != '"') { return 0; }
                uint32_t se;
                if (!parse_string_span(src, len, dp, &se)) { return 0; }
                const uint8_t f1 = src[dp + 1u];
                if ((f1 == 'i' || f1 == '\\') && media_hint != 0 && *media_hint == 0u &&
                    is_media_marker_at(src, se, dp)) {
                    local_media = 1u;
                }
                if (se + 2u < len && src[se] == '}' && src[se + 1u] == ',' && src[se + 2u] == ' ') {
                    p = se + 3u;
                    continue;
                }
                if (se + 1u >= len || src[se] != ',' || src[se + 1u] != ' ') { return 0; }
                dp = se + 2u;
                if (consume_glossary_literal(src, len, &dp, code_open, sizeof(code_open) - 1u)) {
                    if (dp >= len || src[dp] != '"') { return 0; }
                    if (!parse_string_span(src, len, dp, &se)) { return 0; }
                    const uint8_t f2 = src[dp + 1u];
                    if ((f2 == 'i' || f2 == '\\') && media_hint != 0 && *media_hint == 0u &&
                        is_media_marker_at(src, se, dp)) {
                        local_media = 1u;
                    }
                    if (se + 2u < len && src[se] == '}' && src[se + 1u] == ',' && src[se + 2u] == ' ') {
                        p = se + 3u;
                        continue;
                    }
                    if (se + 1u >= len || src[se] != ',' || src[se + 1u] != ' ') { return 0; }
                    dp = se + 2u;
                }
                if (!consume_glossary_literal(src, len, &dp, content_open, sizeof(content_open) - 1u)) { return 0; }
                if (dp >= len || src[dp] != '"') { return 0; }
                if (!parse_string_span(src, len, dp, &se)) { return 0; }
                if (se + 2u >= len || src[se] != '}' || src[se + 1u] != ',' || src[se + 2u] != ' ') { return 0; }
                const uint8_t f3 = src[dp + 1u];
                if ((f3 == 'i' || f3 == '\\') && media_hint != 0 && *media_hint == 0u &&
                    is_media_marker_at(src, se, dp)) {
                    local_media = 1u;
                }
                p = se + 3u;
                continue;
            }
            return 0;
        }
        return 0;
    }
    return 0;
}

typedef enum {
    COMPACT_TAG_MISS = 0,
    COMPACT_TAG_LEAF = 1,
    COMPACT_TAG_CONTAINER = 2,
} CompactTagResult;

/* Fast-consume compact structured-content objects of the form:
 *   {"tag":"<tag>",["data":{"content":"..."},|"href":"...",]"content":<val>
 * Never matches "img" so media detection stays on the general path. Any other
 * attribute, whitespace, or unexpected token returns COMPACT_TAG_MISS so the
 * general JSON parser handles it without losing state. */
static CompactTagResult try_consume_compact_tag_object(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_pos,
    uint32_t* media_hint
) {
    if (start + 13u >= len) { return COMPACT_TAG_MISS; }
    uint64_t prefix;
    __builtin_memcpy(&prefix, src + start, sizeof(prefix));
    if (prefix != UINT64_C(0x223a22676174227b)) { return COMPACT_TAG_MISS; }
    uint32_t p = start + 8u;
    const uint8_t tag0 = src[p];
    if (tag0 == 'd') {
        if (consume_glossary_literal(src, len, &p, "div\",", 5u)) {
            if (p + 11u < len && src[p] == '"') {
                const uint8_t dnext = src[p + 1u];
                if (dnext == 'c') {
                    static const char div_content_arr[] = "\"content\":[";
                    uint32_t fp = p;
                    if (consume_glossary_literal(src, len, &fp, div_content_arr, sizeof(div_content_arr) - 1u)) {
                        *out_pos = fp - 1u;
                        return COMPACT_TAG_CONTAINER;
                    }
                } else if (dnext == 'd' && p + 20u < len) {
                    const uint8_t c0 = src[p + 19u];
                    uint32_t fp = p;
                    if (c0 == 'e') {
                        static const char div_extra_info[] = "\"data\":{\"content\":\"extra-info\"},\"content\":{";
                        static const char div_ex_a[] = "\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[";
                        static const char div_ex_sent[] = "\"data\":{\"content\":\"example-sentence\"},\"content\":[";
                        static const char div_ex_c[] = "\"data\":{\"content\":\"example-sentence-c\"},\"lang\":\"en\",\"content\":\"";
                        if (consume_glossary_literal(src, len, &fp, div_extra_info, sizeof(div_extra_info) - 1u)) {
                            *out_pos = fp - 1u;
                            return COMPACT_TAG_CONTAINER;
                        }
                        if (consume_glossary_literal(src, len, &fp, div_ex_a, sizeof(div_ex_a) - 1u)) {
                            *out_pos = fp - 1u;
                            return COMPACT_TAG_CONTAINER;
                        }
                        if (consume_glossary_literal(src, len, &fp, div_ex_sent, sizeof(div_ex_sent) - 1u)) {
                            *out_pos = fp - 1u;
                            return COMPACT_TAG_CONTAINER;
                        }
                        if (consume_glossary_literal(src, len, &fp, div_ex_c, sizeof(div_ex_c) - 1u)) {
                            uint32_t se;
                            if (parse_string_span(src, len, fp - 1u, &se) && se < len && src[se] == '}') {
                                const uint8_t f = src[fp];
                                if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                                    is_media_marker_at(src, se, fp - 1u)) {
                                    *media_hint = 1u;
                                }
                                *out_pos = se + 1u;
                                return COMPACT_TAG_LEAF;
                            }
                        }
                    } else if (c0 == 'p') {
                        static const char div_preamble[] = "\"data\":{\"content\":\"preamble\"},\"content\":[";
                        if (consume_glossary_literal(src, len, &fp, div_preamble, sizeof(div_preamble) - 1u)) {
                            *out_pos = fp - 1u;
                            return COMPACT_TAG_CONTAINER;
                        }
                    } else if (c0 == 't') {
                        static const char div_tags[] = "\"data\":{\"content\":\"tags\"},\"content\":[";
                        if (consume_glossary_literal(src, len, &fp, div_tags, sizeof(div_tags) - 1u)) {
                            *out_pos = fp - 1u;
                            return COMPACT_TAG_CONTAINER;
                        }
                    } else if (c0 == 'b') {
                        static const char div_backlink[] = "\"data\":{\"content\":\"backlink\"},\"content\":[";
                        if (consume_glossary_literal(src, len, &fp, div_backlink, sizeof(div_backlink) - 1u)) {
                            *out_pos = fp - 1u;
                            return COMPACT_TAG_CONTAINER;
                        }
                    } else if (c0 == 'E') {
                        static const char div_etym[] = "\"data\":{\"content\":\"Etymology-content\"},\"content\":\"";
                        if (consume_glossary_literal(src, len, &fp, div_etym, sizeof(div_etym) - 1u)) {
                            uint32_t se;
                            if (parse_string_span(src, len, fp - 1u, &se) && se < len && src[se] == '}') {
                                const uint8_t f = src[fp];
                                if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                                    is_media_marker_at(src, se, fp - 1u)) {
                                    *media_hint = 1u;
                                }
                                *out_pos = se + 1u;
                                return COMPACT_TAG_LEAF;
                            }
                        }
                    } else if (c0 == 'G') {
                        static const char div_gram[] = "\"data\":{\"content\":\"Grammar-content\"},\"content\":\"";
                        if (consume_glossary_literal(src, len, &fp, div_gram, sizeof(div_gram) - 1u)) {
                            uint32_t se;
                            if (parse_string_span(src, len, fp - 1u, &se) && se < len && src[se] == '}') {
                                const uint8_t f = src[fp];
                                if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                                    is_media_marker_at(src, se, fp - 1u)) {
                                    *media_hint = 1u;
                                }
                                *out_pos = se + 1u;
                                return COMPACT_TAG_LEAF;
                            }
                        }
                    } else if (c0 == 'r') {
                        static const char div_rel[] = "\"data\":{\"content\":\"related-words\"},\"lang\":\"en\",\"content\":[";
                        if (consume_glossary_literal(src, len, &fp, div_rel, sizeof(div_rel) - 1u)) {
                            *out_pos = fp - 1u;
                            return COMPACT_TAG_CONTAINER;
                        }
                    }
                }
            }
        } else if (consume_glossary_literal(src, len, &p, "details\",", 9u)) {
            if (p + 34u < len && src[p] == '"' && src[p + 1u] == 'd') {
                const uint8_t d0 = src[p + 33u];
                uint32_t fp = p;
                if (d0 == 'e') {
                    static const char det_ex[] = "\"data\":{\"content\":\"details-entry-examples\"},\"content\":[";
                    if (consume_glossary_literal(src, len, &fp, det_ex, sizeof(det_ex) - 1u)) {
                        *out_pos = fp - 1u;
                        return COMPACT_TAG_CONTAINER;
                    }
                } else if (d0 == 'E') {
                    static const char det_etym[] = "\"data\":{\"content\":\"details-entry-Etymology\"},\"content\":[";
                    if (consume_glossary_literal(src, len, &fp, det_etym, sizeof(det_etym) - 1u)) {
                        *out_pos = fp - 1u;
                        return COMPACT_TAG_CONTAINER;
                    }
                } else if (d0 == 'G') {
                    static const char det_gram[] = "\"data\":{\"content\":\"details-entry-Grammar\"},\"content\":[";
                    if (consume_glossary_literal(src, len, &fp, det_gram, sizeof(det_gram) - 1u)) {
                        *out_pos = fp - 1u;
                        return COMPACT_TAG_CONTAINER;
                    }
                }
            }
        } else {
            return COMPACT_TAG_MISS;
        }
    } else if (tag0 == 's') {
        if (consume_glossary_literal(src, len, &p, "span\",", 6u)) {
            if (p + 2u < len && src[p] == '"') {
                if (src[p + 1u] == 'd') {
                    static const char span_bold[] = "\"data\":{\"content\":\"bold-text\"},\"content\":\"";
                    uint32_t fp = p;
                    if (consume_glossary_literal(src, len, &fp, span_bold, sizeof(span_bold) - 1u)) {
                        uint32_t se;
                        if (parse_string_span(src, len, fp - 1u, &se) && se < len && src[se] == '}') {
                            const uint8_t f = src[fp];
                            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                                is_media_marker_at(src, se, fp - 1u)) {
                                *media_hint = 1u;
                            }
                            *out_pos = se + 1u;
                            return COMPACT_TAG_LEAF;
                        }
                    }
                } else if (src[p + 1u] == 't') {
                    /* Fast leaf path for Wiktionary tag pills:
                     * {"tag":"span","title":"...","data":{"content":"tag","category":"..."},"content":"..."} */
                    static const char title_open[] = "\"title\":\"";
                    static const char tag_data[] = ",\"data\":{\"content\":\"tag\",\"category\":\"";
                    static const char content_open[] = "},\"content\":\"";
                    uint32_t fp = p;
                    if (consume_glossary_literal(src, len, &fp, title_open, sizeof(title_open) - 1u)) {
                        uint32_t te;
                        if (parse_string_span(src, len, fp - 1u, &te)) {
                            const uint32_t title_start = fp - 1u;
                            fp = te;
                            if (consume_glossary_literal(src, len, &fp, tag_data, sizeof(tag_data) - 1u)) {
                                uint32_t ce;
                                if (parse_string_span(src, len, fp - 1u, &ce)) {
                                    const uint32_t cat_start = fp - 1u;
                                    fp = ce;
                                    if (consume_glossary_literal(src, len, &fp, content_open, sizeof(content_open) - 1u)) {
                                        uint32_t ve;
                                        if (parse_string_span(src, len, fp - 1u, &ve) && ve < len && src[ve] == '}') {
                                            if (media_hint != 0 && *media_hint == 0u) {
                                                const uint8_t f0 = src[title_start + 1u];
                                                const uint8_t f1 = src[cat_start + 1u];
                                                const uint8_t f2 = src[fp];
                                                if (((f0 == 'i' || f0 == '\\') && is_media_marker_at(src, te, title_start)) ||
                                                    ((f1 == 'i' || f1 == '\\') && is_media_marker_at(src, ce, cat_start)) ||
                                                    ((f2 == 'i' || f2 == '\\') && is_media_marker_at(src, ve, fp - 1u))) {
                                                    *media_hint = 1u;
                                                }
                                            }
                                            *out_pos = ve + 1u;
                                            return COMPACT_TAG_LEAF;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        } else if (consume_glossary_literal(src, len, &p, "summary\",", 9u)) {
            static const char summary_entry[] = "\"data\":{\"content\":\"summary-entry\"},\"content\":\"";
            uint32_t fp = p;
            if (consume_glossary_literal(src, len, &fp, summary_entry, sizeof(summary_entry) - 1u)) {
                uint32_t se;
                if (parse_string_span(src, len, fp - 1u, &se) && se < len && src[se] == '}') {
                    const uint8_t f = src[fp];
                    if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                        is_media_marker_at(src, se, fp - 1u)) {
                        *media_hint = 1u;
                    }
                    *out_pos = se + 1u;
                    return COMPACT_TAG_LEAF;
                }
            }
        } else {
            return COMPACT_TAG_MISS;
        }
    } else if (tag0 == 'l') {
        if (!consume_glossary_literal(src, len, &p, "li\",", 4u)) { return COMPACT_TAG_MISS; }
        if (p + 11u < len && src[p] == '"') {
            if (src[p + 1u] == 'c') {
                static const char li_content_arr[] = "\"content\":[";
                uint32_t fp = p;
                if (consume_glossary_literal(src, len, &fp, li_content_arr, sizeof(li_content_arr) - 1u)) {
                    *out_pos = fp - 1u;
                    return COMPACT_TAG_CONTAINER;
                }
            } else if (src[p + 1u] == 'd') {
                static const char li_syn[] = "\"data\":{\"content\":\"synonym-item\"},\"content\":\"";
                static const char li_ant[] = "\"data\":{\"content\":\"antonym-item\"},\"content\":\"";
                uint32_t fp = p;
                if (consume_glossary_literal(src, len, &fp, li_syn, sizeof(li_syn) - 1u) ||
                    consume_glossary_literal(src, len, &fp, li_ant, sizeof(li_ant) - 1u)) {
                    uint32_t se;
                    if (parse_string_span(src, len, fp - 1u, &se) && se < len && src[se] == '}') {
                        const uint8_t f = src[fp];
                        if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                            is_media_marker_at(src, se, fp - 1u)) {
                            *media_hint = 1u;
                        }
                        *out_pos = se + 1u;
                        return COMPACT_TAG_LEAF;
                    }
                }
            }
        }
    } else if (tag0 == 'o') {
        if (!consume_glossary_literal(src, len, &p, "ol\",", 4u)) { return COMPACT_TAG_MISS; }
        static const char ol_glosses[] = "\"data\":{\"content\":\"glosses\"},\"lang\":\"en\",\"content\":[";
        uint32_t fp = p;
        if (consume_glossary_literal(src, len, &fp, ol_glosses, sizeof(ol_glosses) - 1u)) {
            *out_pos = fp - 1u;
            return COMPACT_TAG_CONTAINER;
        }
    } else if (tag0 == 'u') {
        if (!consume_glossary_literal(src, len, &p, "ul\",", 4u)) { return COMPACT_TAG_MISS; }
    } else if (tag0 == 'a') {
        if (!consume_glossary_literal(src, len, &p, "a\",", 3u)) { return COMPACT_TAG_MISS; }
        static const char href_open[] = "\"href\":\"";
        static const char link_content[] = ",\"content\":\"";
        uint32_t fp = p;
        if (consume_glossary_literal(src, len, &fp, href_open, sizeof(href_open) - 1u)) {
            uint32_t he;
            if (parse_string_span(src, len, fp - 1u, &he)) {
                const uint32_t href_start = fp - 1u;
                fp = he;
                if (consume_glossary_literal(src, len, &fp, link_content, sizeof(link_content) - 1u)) {
                    uint32_t ve;
                    if (parse_string_span(src, len, fp - 1u, &ve) && ve < len && src[ve] == '}') {
                        if (media_hint != 0 && *media_hint == 0u) {
                            const uint8_t f0 = src[href_start + 1u];
                            const uint8_t f1 = src[fp];
                            if (((f0 == 'i' || f0 == '\\') && is_media_marker_at(src, he, href_start)) ||
                                ((f1 == 'i' || f1 == '\\') && is_media_marker_at(src, ve, fp - 1u))) {
                                *media_hint = 1u;
                            }
                        }
                        *out_pos = ve + 1u;
                        return COMPACT_TAG_LEAF;
                    }
                }
            }
        }
    } else {
        return COMPACT_TAG_MISS;
    }
    uint32_t local_media = 0u;
    for (uint32_t attr = 0u; attr < 3u; ++attr) {
        if (p + 2u >= len || src[p] != '"') { return COMPACT_TAG_MISS; }
        const uint8_t k = src[p + 1u];
        if (k == 'c') { break; }
        if (k == 'd') {
            static const char compact_data_open[] = "\"data\":{\"content\":";
            uint32_t dp = p;
            if (!consume_glossary_literal(src, len, &dp, compact_data_open, sizeof(compact_data_open) - 1u) ||
                dp >= len || src[dp] != '"') {
                return COMPACT_TAG_MISS;
            }
            uint32_t se;
            if (!parse_string_span(src, len, dp, &se)) { return COMPACT_TAG_MISS; }
            const uint8_t f = src[dp + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, dp)) {
                local_media = 1u;
            }
            if (se < len && src[se] == ',') {
                /* Support common 2-field data objects like {"content":"tag","category":"usage"}. */
                uint32_t kp = se + 1u;
                uint32_t ke;
                if (kp >= len || src[kp] != '"' || !parse_string_span(src, len, kp, &ke)) {
                    return COMPACT_TAG_MISS;
                }
                const uint8_t kf = src[kp + 1u];
                if (ke - kp == 6u && (kf == 't' || kf == '\\')) {
                    return COMPACT_TAG_MISS;
                }
                if ((kf == 'i' || kf == '\\') && media_hint != 0 && *media_hint == 0u &&
                    is_media_marker_at(src, ke, kp)) {
                    local_media = 1u;
                }
                if (ke + 1u >= len || src[ke] != ':' || src[ke + 1u] != '"') {
                    return COMPACT_TAG_MISS;
                }
                uint32_t vp = ke + 1u;
                if (!parse_string_span(src, len, vp, &se)) { return COMPACT_TAG_MISS; }
                const uint8_t vf = src[vp + 1u];
                if ((vf == 'i' || vf == '\\') && media_hint != 0 && *media_hint == 0u &&
                    is_media_marker_at(src, se, vp)) {
                    local_media = 1u;
                }
            }
            if (se + 1u >= len || src[se] != '}' || src[se + 1u] != ',') { return COMPACT_TAG_MISS; }
            p = se + 2u;
            continue;
        }
        if (k == 'h') {
            static const char compact_href_open[] = "\"href\":";
            uint32_t hp = p;
            if (!consume_glossary_literal(src, len, &hp, compact_href_open, sizeof(compact_href_open) - 1u) ||
                hp >= len || src[hp] != '"') {
                return COMPACT_TAG_MISS;
            }
            uint32_t se;
            if (!parse_string_span(src, len, hp, &se)) { return COMPACT_TAG_MISS; }
            if (se >= len || src[se] != ',') { return COMPACT_TAG_MISS; }
            const uint8_t f = src[hp + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, hp)) {
                local_media = 1u;
            }
            p = se + 1u;
            continue;
        }
        if (k == 't') {
            static const char compact_title_open[] = "\"title\":";
            uint32_t tp = p;
            if (!consume_glossary_literal(src, len, &tp, compact_title_open, sizeof(compact_title_open) - 1u) ||
                tp >= len || src[tp] != '"') {
                return COMPACT_TAG_MISS;
            }
            uint32_t se;
            if (!parse_string_span(src, len, tp, &se)) { return COMPACT_TAG_MISS; }
            if (se >= len || src[se] != ',') { return COMPACT_TAG_MISS; }
            const uint8_t f = src[tp + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, tp)) {
                local_media = 1u;
            }
            p = se + 1u;
            continue;
        }
        if (k == 'l') {
            static const char compact_lang_open[] = "\"lang\":";
            uint32_t lp = p;
            if (!consume_glossary_literal(src, len, &lp, compact_lang_open, sizeof(compact_lang_open) - 1u) ||
                lp >= len || src[lp] != '"') {
                return COMPACT_TAG_MISS;
            }
            uint32_t se;
            if (!parse_string_span(src, len, lp, &se)) { return COMPACT_TAG_MISS; }
            if (se >= len || src[se] != ',') { return COMPACT_TAG_MISS; }
            const uint8_t f = src[lp + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, lp)) {
                local_media = 1u;
            }
            p = se + 1u;
            continue;
        }
        return COMPACT_TAG_MISS;
    }
    static const char compact_content_open[] = "\"content\":";
    if (!consume_glossary_literal(src, len, &p, compact_content_open, sizeof(compact_content_open) - 1u) ||
        p >= len) {
        return COMPACT_TAG_MISS;
    }
    if (src[p] == '"') {
        uint32_t se;
        if (!parse_string_span(src, len, p, &se)) { return COMPACT_TAG_MISS; }
        if (se >= len || src[se] != '}') { return COMPACT_TAG_MISS; }
        const uint8_t f = src[p + 1u];
        if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
            is_media_marker_at(src, se, p)) {
            local_media = 1u;
        }
        if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
        *out_pos = se + 1u;
        return COMPACT_TAG_LEAF;
    }
    if (src[p] == '[' || src[p] == '{') {
        if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
        *out_pos = p;
        return COMPACT_TAG_CONTAINER;
    }
    return COMPACT_TAG_MISS;
}

static int try_consume_spaced_styled_leaf(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint
) {
    static const char div_style[] = "{\"tag\": \"div\", \"style\": {";
    static const char span_style[] = "{\"tag\": \"span\", \"style\": {";
    static const char style_close_content[] = "}, \"content\": ";
    uint32_t p = start;
    if (!consume_glossary_literal(src, len, &p, div_style, sizeof(div_style) - 1u)) {
        p = start;
        if (!consume_glossary_literal(src, len, &p, span_style, sizeof(span_style) - 1u)) {
            return 0;
        }
    }
    uint32_t local_media = 0u;
    int have_pair = 0;
    for (uint32_t pairs = 0u; pairs < 32u; ++pairs) {
        if (p >= len || src[p] != '"') { return 0; }
        uint32_t ke = 0u;
        if (!parse_string_span(src, len, p, &ke)) { return 0; }
        const uint8_t kf = src[p + 1u];
        if (kf == '\\' || (ke - p == 6u && kf == 't')) { return 0; }
        if (kf == 'i' && media_hint != 0 && *media_hint == 0u &&
            is_media_marker_at(src, ke, p)) {
            local_media = 1u;
        }
        if (ke + 2u >= len || src[ke] != ':' || src[ke + 1u] != ' ') { return 0; }
        const uint32_t vp = ke + 2u;
        if (vp >= len || src[vp] != '"') { return 0; }
        uint32_t ve = 0u;
        if (!parse_string_span(src, len, vp, &ve)) { return 0; }
        const uint8_t vf = src[vp + 1u];
        if ((vf == 'i' || vf == '\\') && media_hint != 0 && *media_hint == 0u &&
            is_media_marker_at(src, ve, vp)) {
            local_media = 1u;
        }
        have_pair = 1;
        if (ve + 1u < len && src[ve] == ',' && src[ve + 1u] == ' ') {
            p = ve + 2u;
            continue;
        }
        p = ve;
        break;
    }
    if (!have_pair) { return 0; }
    if (!consume_glossary_literal(src, len, &p, style_close_content, sizeof(style_close_content) - 1u)) {
        return 0;
    }
    if (p >= len || src[p] != '"') { return 0; }
    uint32_t ce = 0u;
    if (!parse_string_span(src, len, p, &ce)) { return 0; }
    if (ce >= len || src[ce] != '}') { return 0; }
    const uint8_t cf = src[p + 1u];
    if ((cf == 'i' || cf == '\\') && media_hint != 0 && *media_hint == 0u &&
        is_media_marker_at(src, ce, p)) {
        local_media = 1u;
    }
    if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
    *out_end = ce + 1u;
    return 1;
}

static int try_consume_compact_img_object(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* out_path_start,
    uint32_t* out_path_len
) {
    static const char img_path_open[] = "{\"tag\":\"img\",\"path\":";
    uint32_t p = start;
    if (!consume_glossary_literal(src, len, &p, img_path_open, sizeof(img_path_open) - 1u)) {
        return 0;
    }
    if (p >= len || src[p] != '"') { return 0; }
    const uint32_t path_start = p;
    uint32_t path_end = 0u;
    if (!parse_string_span(src, len, path_start, &path_end)) { return 0; }
    p = path_end;
    for (uint32_t attr = 0u; attr < 16u; ++attr) {
        if (p >= len) { return 0; }
        if (src[p] == '}') {
            if (out_path_start != 0) { *out_path_start = path_start; }
            if (out_path_len != 0) { *out_path_len = path_end - path_start; }
            *out_end = p + 1u;
            return 1;
        }
        if (p + 1u >= len || src[p] != ',' || src[p + 1u] != '"') {
            return 0;
        }
        const uint32_t kp = p + 1u;
        uint32_t ke = 0u;
        if (!parse_string_span(src, len, kp, &ke)) { return 0; }
        const uint32_t klen = ke - kp;
        const uint8_t kf = src[kp + 1u];
        if (
            kf == '\\' ||
            (klen == 5u && kf == 't') ||
            (klen == 6u && (kf == 'p' || kf == 't')) ||
            (klen == 9u && kf == 'c')
        ) {
            return 0;
        }
        if (ke >= len || src[ke] != ':') { return 0; }
        uint32_t vp = ke + 1u;
        if (vp >= len) { return 0; }
        const uint8_t vc = src[vp];
        if (vc == '"') {
            if (!parse_string_span(src, len, vp, &p)) { return 0; }
        } else if (vc == 'f') {
            if (!consume_glossary_literal(src, len, &vp, "false", 5u)) { return 0; }
            p = vp;
        } else if (vc == 't') {
            if (!consume_glossary_literal(src, len, &vp, "true", 4u)) { return 0; }
            p = vp;
        } else if (vc == 'n') {
            if (!consume_glossary_literal(src, len, &vp, "null", 4u)) { return 0; }
            p = vp;
        } else if (vc >= '1' && vc <= '9') {
            while (vp < len && src[vp] >= '0' && src[vp] <= '9') { ++vp; }
            if (vp >= len || (src[vp] != ',' && src[vp] != '}')) { return 0; }
            p = vp;
        } else {
            return 0;
        }
    }
    return 0;
}

static int try_consume_spaced_img_object(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint,
    uint32_t* out_path_start,
    uint32_t* out_path_len
) {
    static const char img_path_open[] = "{\"tag\": \"img\", \"path\": ";
    uint32_t p = start;
    if (!consume_glossary_literal(src, len, &p, img_path_open, sizeof(img_path_open) - 1u)) {
        return 0;
    }
    if (p >= len || src[p] != '"') { return 0; }
    const uint32_t path_start = p;
    uint32_t path_end = 0u;
    if (!parse_string_span(src, len, path_start, &path_end)) { return 0; }
    p = path_end;
    for (uint32_t attr = 0u; attr < 16u; ++attr) {
        if (p >= len) { return 0; }
        if (src[p] == '}') {
            if (media_hint != 0) { *media_hint = 1u; }
            if (out_path_start != 0) { *out_path_start = path_start; }
            if (out_path_len != 0) { *out_path_len = path_end - path_start; }
            *out_end = p + 1u;
            return 1;
        }
        if (p + 2u >= len || src[p] != ',' || src[p + 1u] != ' ' || src[p + 2u] != '"') {
            return 0;
        }
        const uint32_t kp = p + 2u;
        uint32_t ke = 0u;
        if (!parse_string_span(src, len, kp, &ke)) { return 0; }
        const uint32_t klen = ke - kp;
        const uint8_t kf = src[kp + 1u];
        if (
            kf == '\\' ||
            (klen == 5u && kf == 't') ||
            (klen == 6u && (kf == 'p' || kf == 't')) ||
            (klen == 9u && kf == 'c')
        ) {
            return 0;
        }
        if (ke + 2u >= len || src[ke] != ':' || src[ke + 1u] != ' ') { return 0; }
        uint32_t vp = ke + 2u;
        if (vp >= len) { return 0; }
        const uint8_t vc = src[vp];
        if (vc == '"') {
            if (!parse_string_span(src, len, vp, &p)) { return 0; }
        } else if (vc == 'f') {
            if (!consume_glossary_literal(src, len, &vp, "false", 5u)) { return 0; }
            p = vp;
        } else if (vc == 't') {
            if (!consume_glossary_literal(src, len, &vp, "true", 4u)) { return 0; }
            p = vp;
        } else if (vc == 'n') {
            if (!consume_glossary_literal(src, len, &vp, "null", 4u)) { return 0; }
            p = vp;
        } else if (vc >= '1' && vc <= '9') {
            while (vp < len && src[vp] >= '0' && src[vp] <= '9') { ++vp; }
            if (vp >= len || (src[vp] != ',' && src[vp] != '}')) { return 0; }
            p = vp;
        } else {
            return 0;
        }
    }
    return 0;
}

static int try_consume_spaced_div_or_ul_prefix(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_value_start,
    uint32_t* media_hint
) {
    static const char div_data[] = "{\"tag\": \"div\", \"data\": {\"content\": ";
    static const char div_lang_ja_data[] = "{\"tag\": \"div\", \"lang\": \"ja\", \"data\": {\"content\": ";
    static const char div_lang_en_data[] = "{\"tag\": \"div\", \"lang\": \"en\", \"data\": {\"content\": ";
    static const char ul_glossary[] = "{\"tag\": \"ul\", \"data\": {\"content\": \"glossary\"}, \"content\": ";
    static const char after_data[] = "}, \"content\": ";
    uint32_t p = start;
    if (start + 9u < len && src[start + 9u] == 'd') {
        if (
            consume_glossary_literal(src, len, &p, div_data, sizeof(div_data) - 1u) ||
            consume_glossary_literal(src, len, &p, div_lang_ja_data, sizeof(div_lang_ja_data) - 1u) ||
            consume_glossary_literal(src, len, &p, div_lang_en_data, sizeof(div_lang_en_data) - 1u)
        ) {
            if (p >= len || src[p] != '"') { return 0; }
            uint32_t se;
            if (!parse_string_span(src, len, p, &se)) { return 0; }
            uint32_t ap = se;
            if (!consume_glossary_literal(src, len, &ap, after_data, sizeof(after_data) - 1u)) { return 0; }
            const uint8_t f = src[p + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, p)) {
                *media_hint = 1u;
            }
            *out_value_start = ap;
            return 1;
        }
        return 0;
    }
    if (consume_glossary_literal(src, len, &p, ul_glossary, sizeof(ul_glossary) - 1u)) {
        *out_value_start = p;
        return 1;
    }
    return 0;
}

/* Whole-glossary fast path for Jitendex redirect-glossary entries.
 * Only commits (and updates hints) on exact structural + RFC-8259 string match;
 * otherwise returns 0 so the generic state machine validates everything. */
static inline int try_consume_spaced_redirect_glossary(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint
) {
    static const char prefix[] =
        "[{\"type\": \"structured-content\", \"content\": {\"tag\": \"div\", \"lang\": \"ja\", "
        "\"data\": {\"content\": \"redirect-glossary\"}, \"content\": [\"\xE2\x9F\xB6\", "
        "{\"tag\": \"a\", \"href\": ";
    static const char mid_content[] = ", \"content\": ";
    static const char ruby_prefix[] = "{\"tag\": \"ruby\", \"content\": [";
    static const char rt_prefix[] = ", {\"tag\": \"rt\", \"content\": ";
    static const char tail_str[] = "}]}}]";
    static const char tail_arr[] = "]}]}}]";
    uint32_t p = start;
    if (!consume_glossary_literal(src, len, &p, prefix, (uint32_t)(sizeof(prefix) - 1u))) {
        return 0;
    }
    uint32_t local_media = 0u;
    uint32_t href_end = 0u;
    if (p >= len || src[p] != '"' || !parse_string_span(src, len, p, &href_end)) {
        return 0;
    }
    if ((src[p + 1u] == 'i' || src[p + 1u] == '\\') && media_hint != 0 && *media_hint == 0u &&
        is_media_marker_at(src, href_end, p)) {
        local_media = 1u;
    }
    p = href_end;
    if (!consume_glossary_literal(src, len, &p, mid_content, (uint32_t)(sizeof(mid_content) - 1u))) {
        return 0;
    }
    if (p >= len) { return 0; }
    if (src[p] == '"') {
        uint32_t text_end = 0u;
        if (!parse_string_span(src, len, p, &text_end)) { return 0; }
        if ((src[p + 1u] == 'i' || src[p + 1u] == '\\') && media_hint != 0 && *media_hint == 0u &&
            is_media_marker_at(src, text_end, p)) {
            local_media = 1u;
        }
        p = text_end;
        if (!consume_glossary_literal(src, len, &p, tail_str, (uint32_t)(sizeof(tail_str) - 1u))) {
            return 0;
        }
        if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
        *out_end = p;
        return 1;
    }
    if (src[p] != '[') { return 0; }
    ++p;
    if (p >= len || src[p] == ']') { return 0; }
    for (;;) {
        if (p >= len) { return 0; }
        if (src[p] == '"') {
            uint32_t item_end = 0u;
            if (!parse_string_span(src, len, p, &item_end)) { return 0; }
            if ((src[p + 1u] == 'i' || src[p + 1u] == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, item_end, p)) {
                local_media = 1u;
            }
            p = item_end;
        } else if (consume_glossary_literal(src, len, &p, ruby_prefix, (uint32_t)(sizeof(ruby_prefix) - 1u))) {
            uint32_t base_end = 0u;
            if (p >= len || src[p] != '"' || !parse_string_span(src, len, p, &base_end)) { return 0; }
            if ((src[p + 1u] == 'i' || src[p + 1u] == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, base_end, p)) {
                local_media = 1u;
            }
            p = base_end;
            if (!consume_glossary_literal(src, len, &p, rt_prefix, (uint32_t)(sizeof(rt_prefix) - 1u))) { return 0; }
            uint32_t rt_end = 0u;
            if (p >= len || src[p] != '"' || !parse_string_span(src, len, p, &rt_end)) { return 0; }
            if ((src[p + 1u] == 'i' || src[p + 1u] == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, rt_end, p)) {
                local_media = 1u;
            }
            p = rt_end;
            if (len - p < 3u || src[p] != '}' || src[p + 1u] != ']' || src[p + 2u] != '}') { return 0; }
            p += 3u;
        } else {
            return 0;
        }
        if (p + 1u < len && src[p] == ',' && src[p + 1u] == ' ') {
            p += 2u;
            continue;
        }
        if (consume_glossary_literal(src, len, &p, tail_arr, (uint32_t)(sizeof(tail_arr) - 1u))) {
            if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
            *out_end = p;
            return 1;
        }
        return 0;
    }
}

/* Fast path for Jitendex attribution link footer objects.
 * Falls back cleanly on any mismatch so JSON validity stays exact. */
static inline int try_consume_spaced_attribution_footer(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint
) {
    static const char prefix[] =
        "{\"tag\": \"div\", \"data\": {\"content\": \"attribution\"}, \"content\": {\"tag\": \"a\", \"href\": ";
    static const char mid_content[] = ", \"content\": ";
    uint32_t p = start;
    if (!consume_glossary_literal(src, len, &p, prefix, (uint32_t)(sizeof(prefix) - 1u))) {
        return 0;
    }
    uint32_t local_media = 0u;
    uint32_t href_end = 0u;
    if (p >= len || src[p] != '"' || !parse_string_span(src, len, p, &href_end)) {
        return 0;
    }
    if ((src[p + 1u] == 'i' || src[p + 1u] == '\\') && media_hint != 0 && *media_hint == 0u &&
        is_media_marker_at(src, href_end, p)) {
        local_media = 1u;
    }
    p = href_end;
    if (!consume_glossary_literal(src, len, &p, mid_content, (uint32_t)(sizeof(mid_content) - 1u))) {
        return 0;
    }
    uint32_t text_end = 0u;
    if (p >= len || src[p] != '"' || !parse_string_span(src, len, p, &text_end)) {
        return 0;
    }
    if ((src[p + 1u] == 'i' || src[p + 1u] == '\\') && media_hint != 0 && *media_hint == 0u &&
        is_media_marker_at(src, text_end, p)) {
        local_media = 1u;
    }
    p = text_end;
    if (len - p < 2u || src[p] != '}' || src[p + 1u] != '}') { return 0; }
    if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
    *out_end = p + 2u;
    return 1;
}

static int parse_composite_span_impl(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint,
    uint32_t* normalization_hint,
    uint32_t* text_normalization_hint,
    int validate_glossary_types
) {
    enum {
        ARRAY_FIRST, ARRAY_AFTER_VALUE, ARRAY_VALUE,
        OBJECT_FIRST, OBJECT_COLON, OBJECT_VALUE, OBJECT_AFTER_VALUE, OBJECT_KEY
    };
    if (start >= len || (src[start] != '[' && src[start] != '{')) { return 0; }

    // Fast path for compact top-level plain string arrays (e.g. written-form lists).
    if (src[start] == '[' && start + 2u < len && src[start + 1u] == '"') {
        uint32_t p = start + 1u;
        uint32_t local_media = 0u;
        for (;;) {
            uint32_t s_end = 0u;
            if (!parse_string_span(src, len, p, &s_end)) { break; }
            const uint8_t first = src[p + 1u];
            if ((first == 'i' || first == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, s_end, p)) {
                local_media = 1u;
            }
            if (s_end < len && src[s_end] == ',') {
                if (s_end + 1u < len && src[s_end + 1u] == '"') {
                    p = s_end + 1u;
                    continue;
                }
                break;
            }
            if (s_end < len && src[s_end] == ']') {
                if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
                *out_end = s_end + 1u;
                return 1;
            }
            break;
        }
    }

    // Fast path for Jitendex spaced redirect-glossary entries (~25% of rows).
    if (
        src[start] == '[' &&
        len - start >= 165u &&
        src[start + 1u] == '{' &&
        src[start + 9u] == ' ' &&
        src[start + 52u] == 'd'
    ) {
        uint32_t redir_end = 0u;
        if (try_consume_spaced_redirect_glossary(src, len, start, &redir_end, media_hint)) {
            if (normalization_hint != 0) { *normalization_hint = 1u; }
            *out_end = redir_end;
            return 1;
        }
    }

    // The active frame stays in a local. Only suspended parents need stack
    // storage; the state also encodes the matching container type.
    uint8_t parents[MAX_JSON_NESTING];
    uint32_t depth = 1u;
    uint8_t state = src[start] == '[' ? ARRAY_FIRST : OBJECT_FIRST;
    // Each supported type selects the bit of its required field. Track all
    // fields until object close because duplicate keys and type keep the last
    // value, and nested structured content has a separate vocabulary.
    enum {
        GLOSSARY_TEXT_FIELD = 1u, GLOSSARY_PATH_FIELD = 2u,
        GLOSSARY_CONTENT_FIELD = 4u, GLOSSARY_TYPE_FIELD = 8u
    };
    const int validate_top_level_objects = validate_glossary_types && src[start] == '[';
    uint32_t glossary_key = 0u;
    uint32_t glossary_object_type = 0u;
    uint32_t glossary_valid_fields = 0u;
    uint32_t i = start + 1u;
    while (i < len) {
        const uint8_t c = src[i];
        if (is_ws(c)) {
            if (normalization_hint != 0 && *normalization_hint == 0u) {
                *normalization_hint = 1u;
            }
            ++i;
            continue;
        }
        if (c == '"') {
            uint32_t s_end = 0u;
            const int object_key = state == OBJECT_FIRST || state == OBJECT_KEY;
            const int common_key_kind = object_key ?
                parse_common_structured_key_span(src, len, i, &s_end) : COMMON_STRUCTURED_KEY_NONE;
            if (common_key_kind == COMMON_STRUCTURED_KEY_NONE) {
                if (object_key && depth > 2u && depth < MAX_JSON_NESTING && i + 1u < len) {
                    const uint8_t key_first = src[i + 1u];
                    if (key_first == 'd') {
                        const uint32_t data_end = compact_data_content_field_end(src, len, i);
                        if (data_end != 0u) {
                            if (normalization_hint != 0 && src[i + 7u] == ' ') { *normalization_hint = 1u; }
                            state = OBJECT_KEY;
                            i = advance_glossary_delimiter(src, len, data_end - 1u, normalization_hint);
                            continue;
                        }
                    } else if (key_first == 'l') {
                        static const char lang_en[] = "\"lang\":\"en\",";
                        static const char lang_ja[] = "\"lang\":\"ja\",";
                        static const char spaced_lang_en[] = "\"lang\": \"en\",";
                        static const char spaced_lang_ja[] = "\"lang\": \"ja\",";
                        uint32_t lp = i;
                        if (consume_glossary_literal(src, len, &lp, lang_en, sizeof(lang_en) - 1u) ||
                            consume_glossary_literal(src, len, &lp, lang_ja, sizeof(lang_ja) - 1u)) {
                            state = OBJECT_KEY;
                            i = advance_glossary_delimiter(src, len, lp - 1u, normalization_hint);
                            continue;
                        }
                        if (consume_glossary_literal(src, len, &lp, spaced_lang_en, sizeof(spaced_lang_en) - 1u) ||
                            consume_glossary_literal(src, len, &lp, spaced_lang_ja, sizeof(spaced_lang_ja) - 1u)) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            state = OBJECT_KEY;
                            i = advance_glossary_delimiter(src, len, lp - 1u, normalization_hint);
                            continue;
                        }
                    } else if (key_first == 'h') {
                        static const char spaced_href[] = "\"href\": ";
                        uint32_t hp = i;
                        if (consume_glossary_literal(src, len, &hp, spaced_href, sizeof(spaced_href) - 1u) &&
                            hp < len && src[hp] == '"') {
                            uint32_t hv_end = 0u;
                            if (!parse_string_span(src, len, hp, &hv_end)) { return 0; }
                            const uint8_t hf = src[hp + 1u];
                            if ((hf == 'i' || hf == '\\') && media_hint != 0 && *media_hint == 0u &&
                                is_media_marker_at(src, hv_end, hp)) {
                                *media_hint = 1u;
                            }
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            if (hv_end < len && src[hv_end] == ',') {
                                state = OBJECT_KEY;
                                i = advance_glossary_delimiter(src, len, hv_end, normalization_hint);
                            } else {
                                state = OBJECT_AFTER_VALUE;
                                i = hv_end;
                            }
                            continue;
                        }
                    } else if (key_first == 's') {
                        static const char style_lst[] = "\"style\":{\"listStyleType\":";
                        static const char style_lst_spaced[] = "\"style\": {\"listStyleType\": ";
                        uint32_t sp = i;
                        if ((consume_glossary_literal(src, len, &sp, style_lst, sizeof(style_lst) - 1u) ||
                                (sp = i, consume_glossary_literal(src, len, &sp, style_lst_spaced, sizeof(style_lst_spaced) - 1u))) &&
                            sp < len && src[sp] == '"') {
                            uint32_t sv_end = 0u;
                            if (parse_string_span(src, len, sp, &sv_end) &&
                                sv_end + 1u < len && src[sv_end] == '}' && src[sv_end + 1u] == ',') {
                                const uint8_t sf = src[sp + 1u];
                                if ((sf == 'i' || sf == '\\') && media_hint != 0 && *media_hint == 0u &&
                                    is_media_marker_at(src, sv_end, sp)) {
                                    *media_hint = 1u;
                                }
                                state = OBJECT_KEY;
                                i = advance_glossary_delimiter(src, len, sv_end + 1u, normalization_hint);
                                continue;
                            }
                        }
                    }
                }
                if (!parse_string_span(src, len, i, &s_end)) { return 0; }
                // A validated token can match these markers only with a literal or escaped i.
                const uint8_t first = src[i + 1u];
                if (first == 's' && object_key && s_end - i == 7u && depth > 2u && depth < MAX_JSON_NESTING) {
                    const uint32_t cell_end = compact_table_cell_fields_end(src, len, i);
                    if (cell_end != 0u) {
                        state = OBJECT_AFTER_VALUE;
                        i = cell_end;
                        continue;
                    }
                }
                if ((first == 'i' || first == '\\') && media_hint != 0 && *media_hint == 0u &&
                    is_media_marker_at(src, s_end, i)) {
                    *media_hint = 1u;
                }
            }
            if (object_key) {
                if (common_key_kind == COMMON_STRUCTURED_KEY_TAG) {
                    const uint32_t tag_end = common_structured_tag_end(src, len, s_end);
                    if (tag_end != 0u) {
                        const uint8_t term_delim = src[tag_end - 1u];
                        if (term_delim == '}') {
                            if (depth > 2u) {
                                if (normalization_hint != 0 && src[s_end + 1u] == ' ') { *normalization_hint = 1u; }
                                --depth;
                                state = parents[depth - 1u];
                                i = tag_end;
                                while (i < len && depth > 2u) {
                                    const uint8_t close = src[i];
                                    if (close == '}' && state == OBJECT_AFTER_VALUE) {
                                        --depth;
                                        state = parents[depth - 1u];
                                        ++i;
                                    } else if (close == ']' && state == ARRAY_AFTER_VALUE) {
                                        --depth;
                                        state = parents[depth - 1u];
                                        ++i;
                                    } else {
                                        break;
                                    }
                                }
                                if (i < len && src[i] == ',') {
                                    state = state == OBJECT_AFTER_VALUE ? OBJECT_KEY : ARRAY_VALUE;
                                    i = advance_glossary_delimiter(src, len, i, normalization_hint);
                                }
                                continue;
                            }
                        } else {
                            if (depth > 2u && depth <= MAX_JSON_NESTING - 2u && tag_end >= 7u && src[tag_end - 3u] == 'y') {
                                const uint32_t end = spaced_ruby_fields_end(src, len, tag_end - 7u, media_hint);
                                if (end != 0u) {
                                    if (normalization_hint != 0) { *normalization_hint = 1u; }
                                    state = OBJECT_AFTER_VALUE;
                                    i = end;
                                    continue;
                                }
                            }
                            if (normalization_hint != 0 && src[s_end + 1u] == ' ') { *normalization_hint = 1u; }
                            if (validate_top_level_objects && depth == 2u) { glossary_key = 0u; }
                            state = OBJECT_KEY;
                            i = advance_glossary_delimiter(src, len, tag_end - 1u, normalization_hint);
                            if (depth > 2u && depth < MAX_JSON_NESTING && i + 1u < len && src[i] == '"') {
                                if (len - i >= 8u && src[i + 1u] == 't') {
                                    uint64_t kw;
                                    __builtin_memcpy(&kw, src + i, sizeof(kw));
                                    if (kw == UINT64_C(0x3a22656c74697422)) {
                                        const uint32_t av = advance_glossary_delimiter(src, len, i + 7u, normalization_hint);
                                        if (av < len && src[av] == '"') {
                                            uint32_t av_end;
                                            if (!parse_string_span(src, len, av, &av_end)) { return 0; }
                                            const uint8_t afirst = src[av + 1u];
                                            if ((afirst == 'i' || afirst == '\\') && media_hint != 0 && *media_hint == 0u &&
                                                is_media_marker_at(src, av_end, av)) {
                                                *media_hint = 1u;
                                            }
                                            if (av_end < len && src[av_end] == ',') {
                                                i = advance_glossary_delimiter(src, len, av_end, normalization_hint);
                                            } else {
                                                state = OBJECT_AFTER_VALUE;
                                                i = av_end;
                                            }
                                        }
                                    }
                                }
                                if (state == OBJECT_KEY && i + 1u < len && src[i] == '"' && src[i + 1u] == 'l') {
                                    static const char spaced_lang_en[] = "\"lang\": \"en\",";
                                    static const char spaced_lang_ja[] = "\"lang\": \"ja\",";
                                    uint32_t lp = i;
                                    if (consume_glossary_literal(src, len, &lp, spaced_lang_en, sizeof(spaced_lang_en) - 1u) ||
                                        consume_glossary_literal(src, len, &lp, spaced_lang_ja, sizeof(spaced_lang_ja) - 1u)) {
                                        if (normalization_hint != 0) { *normalization_hint = 1u; }
                                        i = advance_glossary_delimiter(src, len, lp - 1u, normalization_hint);
                                    }
                                }
                                if (state == OBJECT_KEY && i + 1u < len && src[i] == '"' && src[i + 1u] == 'h') {
                                    static const char spaced_href[] = "\"href\": ";
                                    uint32_t hp = i;
                                    if (consume_glossary_literal(src, len, &hp, spaced_href, sizeof(spaced_href) - 1u) &&
                                        hp < len && src[hp] == '"') {
                                        uint32_t hv_end = 0u;
                                        if (!parse_string_span(src, len, hp, &hv_end)) { return 0; }
                                        const uint8_t hf = src[hp + 1u];
                                        if ((hf == 'i' || hf == '\\') && media_hint != 0 && *media_hint == 0u &&
                                            is_media_marker_at(src, hv_end, hp)) {
                                            *media_hint = 1u;
                                        }
                                        if (normalization_hint != 0) { *normalization_hint = 1u; }
                                        if (hv_end < len && src[hv_end] == ',') {
                                            i = advance_glossary_delimiter(src, len, hv_end, normalization_hint);
                                        } else {
                                            state = OBJECT_AFTER_VALUE;
                                            i = hv_end;
                                        }
                                    }
                                }
                                if (state == OBJECT_KEY && i + 1u < len && src[i] == '"' && src[i + 1u] == 'd') {
                                    const uint32_t data_end = compact_data_content_field_end(src, len, i);
                                    if (data_end != 0u) {
                                        if (normalization_hint != 0 && src[i + 7u] == ' ') { *normalization_hint = 1u; }
                                        i = advance_glossary_delimiter(src, len, data_end - 1u, normalization_hint);
                                    }
                                }
                                if (state == OBJECT_KEY && len - i >= 10u && src[i] == '"') {
                                    uint64_t next_word;
                                    __builtin_memcpy(&next_word, src + i, sizeof(next_word));
                                    if (next_word == UINT64_C(0x746e65746e6f6322) && src[i + 8u] == '"' && src[i + 9u] == ':') {
                                        const uint32_t v = advance_glossary_delimiter(src, len, i + 9u, normalization_hint);
                                        if (v < len) {
                                            const uint8_t vc = src[v];
                                            if (vc == '[' || vc == '{') {
                                                parents[depth - 1u] = OBJECT_AFTER_VALUE;
                                                ++depth;
                                                state = vc == '[' ? ARRAY_FIRST : OBJECT_FIRST;
                                                i = v + 1u;
                                            } else if (vc == '"') {
                                                uint32_t value_end;
                                                if (!parse_string_span(src, len, v, &value_end)) { return 0; }
                                                const uint8_t vfirst = src[v + 1u];
                                                if ((vfirst == 'i' || vfirst == '\\') && media_hint != 0 && *media_hint == 0u &&
                                                    is_media_marker_at(src, value_end, v)) {
                                                    *media_hint = 1u;
                                                }
                                                state = OBJECT_AFTER_VALUE;
                                                i = value_end;
                                                while (i < len && depth > 2u) {
                                                    const uint8_t close = src[i];
                                                    if (close == '}' && state == OBJECT_AFTER_VALUE) {
                                                        --depth;
                                                        state = parents[depth - 1u];
                                                        ++i;
                                                    } else if (close == ']' && state == ARRAY_AFTER_VALUE) {
                                                        --depth;
                                                        state = parents[depth - 1u];
                                                        ++i;
                                                    } else {
                                                        break;
                                                    }
                                                }
                                                if (i < len && src[i] == ',') {
                                                    state = state == OBJECT_AFTER_VALUE ? OBJECT_KEY : ARRAY_VALUE;
                                                    i = advance_glossary_delimiter(src, len, i, normalization_hint);
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            continue;
                        }
                    }
                }
                if (validate_top_level_objects && depth == 2u) {
                    glossary_key = common_key_kind != COMMON_STRUCTURED_KEY_NONE ?
                        (common_key_kind == COMMON_STRUCTURED_KEY_CONTENT ? GLOSSARY_CONTENT_FIELD : 0u) :
                        json_string_matches_ascii(src, i, s_end, "type", 4u) ? GLOSSARY_TYPE_FIELD :
                        json_string_matches_ascii(src, i, s_end, "text", 4u) ? GLOSSARY_TEXT_FIELD :
                        json_string_matches_ascii(src, i, s_end, "path", 4u) ? GLOSSARY_PATH_FIELD :
                        json_string_matches_ascii(src, i, s_end, "content", 7u) ? GLOSSARY_CONTENT_FIELD : 0u;
                }
                if (
                    common_key_kind == COMMON_STRUCTURED_KEY_NONE &&
                    (src[i + 1u] == 't' || src[i + 1u] == '\\') &&
                    (
                        (normalization_hint != 0 && *normalization_hint == 0u) ||
                        (text_normalization_hint != 0 && *text_normalization_hint == 0u)
                    ) &&
                    type_text_pair_at(src, len, i, s_end)
                ) {
                    if (normalization_hint != 0) { *normalization_hint = 1u; }
                    if (text_normalization_hint != 0) { *text_normalization_hint = 1u; }
                }
                // The key was already validated; consume an adjacent colon
                // without redispatching it through the object state machine.
                if (s_end < len && src[s_end] == ':') {
                    state = OBJECT_VALUE;
                    i = advance_glossary_delimiter(src, len, s_end, normalization_hint);
                    // Nested structured content often stores a plain string under "content".
                    // The delimiter helper already consumed any space and recorded its hint.
                    if (common_key_kind == COMMON_STRUCTURED_KEY_CONTENT &&
                        depth > 2u && i < len && src[i] == '"') {
                        uint32_t value_end;
                        if (!parse_string_span(src, len, i, &value_end)) { return 0; }
                        const uint8_t first = src[i + 1u];
                        if ((first == 'i' || first == '\\') && media_hint != 0 && *media_hint == 0u &&
                            is_media_marker_at(src, value_end, i)) {
                            *media_hint = 1u;
                        }
                        state = OBJECT_AFTER_VALUE;
                        i = value_end;
                        while (i < len && depth > 2u) {
                            const uint8_t close = src[i];
                            if (close == '}' && state == OBJECT_AFTER_VALUE) {
                                --depth;
                                state = parents[depth - 1u];
                                ++i;
                            } else if (close == ']' && state == ARRAY_AFTER_VALUE) {
                                --depth;
                                state = parents[depth - 1u];
                                ++i;
                            } else {
                                break;
                            }
                        }
                        if (i < len && src[i] == ',') {
                            state = state == OBJECT_AFTER_VALUE ? OBJECT_KEY : ARRAY_VALUE;
                            i = advance_glossary_delimiter(src, len, i, normalization_hint);
                        }
                        continue;
                    }
                    if (common_key_kind == COMMON_STRUCTURED_KEY_CONTENT &&
                        i < len && (src[i] == '[' || src[i] == '{')) {
                        if (depth >= MAX_JSON_NESTING) { return 0; }
                        const int first_compact_glossary_ul = validate_top_level_objects &&
                            depth == 2u && src[i] == '[';
                        if (validate_top_level_objects && depth == 2u) {
                            glossary_valid_fields |= GLOSSARY_CONTENT_FIELD;
                        }
                        parents[depth - 1u] = OBJECT_AFTER_VALUE;
                        ++depth;
                        state = src[i] == '[' ? ARRAY_FIRST : OBJECT_FIRST;
                        ++i;
                        if (first_compact_glossary_ul) {
                            uint32_t compact_next = 0u;
                            const CompactGlossaryUlResult compact_result = parse_compact_glossary_ul(
                                src, len, i, &compact_next, media_hint != 0
                            );
                            if (compact_result == COMPACT_GLOSSARY_UL_COMPLETE_OBJECT) {
                                i = compact_next;
                                // Both complete children return to this content array at the same depth.
                                state = ARRAY_AFTER_VALUE;
                                while (i < len && src[i] == ',' && depth + 4u <= MAX_JSON_NESTING) {
                                    // The link and gloss objects occupy the same depth and have
                                    // the same parent states. Continue at the last proven field.
                                    const CompactReferenceResult reference = parse_compact_glossary_reference_sibling(
                                        src, len, i, &i, media_hint
                                    );
                                    if (reference == COMPACT_REFERENCE_INVALID) { return 0; }
                                    if (reference == COMPACT_REFERENCE_COMPLETE) { continue; }
                                    if (reference != COMPACT_REFERENCE_MISS) {
                                        parents[depth - 1u] = ARRAY_AFTER_VALUE;   // top-level content array
                                        parents[depth] = OBJECT_AFTER_VALUE;       // reference ul
                                        parents[depth + 1u] = OBJECT_AFTER_VALUE;  // list item
                                        depth += 3u;
                                        if (reference == COMPACT_REFERENCE_FIRST_LABEL || reference == COMPACT_REFERENCE_AFTER_LABEL) {
                                            state = reference == COMPACT_REFERENCE_FIRST_LABEL ? ARRAY_FIRST : ARRAY_AFTER_VALUE;
                                        } else {
                                            parents[depth - 1u] = ARRAY_AFTER_VALUE;  // list item's content array
                                            ++depth;
                                            state = reference == COMPACT_REFERENCE_VALUE ? OBJECT_VALUE : OBJECT_AFTER_VALUE;
                                        }
                                        break;
                                    }
                                    uint32_t sib_next = 0u;
                                    const CompactGlossaryUlResult sib_ul = parse_compact_glossary_ul(
                                        src, len, i + 1u, &sib_next, media_hint != 0
                                    );
                                    if (sib_ul == COMPACT_GLOSSARY_UL_COMPLETE_OBJECT) {
                                        i = sib_next;
                                        continue;
                                    }
                                    break;
                                }
                            } else if (compact_result == COMPACT_GLOSSARY_UL_CONTENT_PREFIX) {
                                /* The leaf list is validated; continue the ordinary object parser at its suffix. */
                                if (depth >= MAX_JSON_NESTING) { return 0; }
                                parents[depth - 1u] = ARRAY_AFTER_VALUE;
                                ++depth;
                                state = OBJECT_AFTER_VALUE;
                                i = compact_next;
                            }
                        }
                    }
                    continue;
                }
                state = OBJECT_COLON;
            } else if (state == OBJECT_VALUE) {
                if (validate_top_level_objects && depth == 2u) {
                    if (glossary_key == GLOSSARY_TYPE_FIELD) {
                        glossary_object_type =
                            json_string_matches_ascii(src, i, s_end, "text", 4u) ? GLOSSARY_TEXT_FIELD :
                            json_string_matches_ascii(src, i, s_end, "image", 5u) ? GLOSSARY_PATH_FIELD :
                            json_string_matches_ascii(src, i, s_end, "structured-content", 18u) ? GLOSSARY_CONTENT_FIELD : 0u;
                    } else {
                        // Strings satisfy all three required field kinds.
                        glossary_valid_fields |= glossary_key;
                    }
                }
                state = OBJECT_AFTER_VALUE;
            } else if (state == ARRAY_FIRST || state == ARRAY_VALUE) {
                state = ARRAY_AFTER_VALUE;
            } else {
                return 0;
            }
            i = s_end;
            // A validated string value also establishes its comma transition.
            // Keys still require a colon; whitespace retains normal hint handling.
            if (!object_key && i < len && src[i] == ',') {
                state = state == OBJECT_AFTER_VALUE ? OBJECT_KEY : ARRAY_VALUE;
                i = advance_glossary_delimiter(src, len, i, normalization_hint);
            }
            continue;
        }
        if (c == ']' || c == '}') {
            if (c == ']') {
                if (state != ARRAY_FIRST && state != ARRAY_AFTER_VALUE) { return 0; }
            } else {
                if (state != OBJECT_FIRST && state != OBJECT_AFTER_VALUE) { return 0; }
                if (validate_top_level_objects && depth == 2u && (glossary_valid_fields & glossary_object_type) == 0u) { return 0; }
            }
            ++i;
            if (--depth == 0u) {
                *out_end = i;
                return 1;
            }
            state = parents[depth - 1u];
            while (i < len && depth > 2u) {
                const uint8_t close = src[i];
                if (close == '}' && state == OBJECT_AFTER_VALUE) {
                    --depth;
                    state = parents[depth - 1u];
                    ++i;
                } else if (close == ']' && state == ARRAY_AFTER_VALUE) {
                    --depth;
                    state = parents[depth - 1u];
                    ++i;
                } else {
                    break;
                }
            }
            if (i < len && src[i] == ',') {
                state = state == OBJECT_AFTER_VALUE ? OBJECT_KEY : ARRAY_VALUE;
                i = advance_glossary_delimiter(src, len, i, normalization_hint);
            }
            continue;
        }
        if (c == ',') {
            if (state == ARRAY_AFTER_VALUE) { state = ARRAY_VALUE; }
            else if (state == OBJECT_AFTER_VALUE) { state = OBJECT_KEY; }
            else { return 0; }
            i = advance_glossary_delimiter(src, len, i, normalization_hint);
            continue;
        }
        if (c == ':') {
            if (state != OBJECT_COLON) { return 0; }
            state = OBJECT_VALUE;
            i = advance_glossary_delimiter(src, len, i, normalization_hint);
            continue;
        }
        uint8_t next_state;
        if (state == ARRAY_FIRST || state == ARRAY_VALUE) { next_state = ARRAY_AFTER_VALUE; }
        else if (state == OBJECT_VALUE) { next_state = OBJECT_AFTER_VALUE; }
        else { return 0; }
        if (validate_top_level_objects && depth == 2u && state == OBJECT_VALUE) {
            if (glossary_key == GLOSSARY_TYPE_FIELD) {
                glossary_object_type = 0u;
            } else if (glossary_key == GLOSSARY_CONTENT_FIELD && (c == '[' || c == '{')) {
                glossary_valid_fields |= GLOSSARY_CONTENT_FIELD;
            } else {
                // A later nonstring value invalidates earlier text/path values;
                // null and scalar values also invalidate structured content.
                glossary_valid_fields &= ~glossary_key;
            }
        }
        if (c == '[' || c == '{') {
            if (depth >= MAX_JSON_NESTING) { return 0; }
            if (c == '{' && depth > 2u && i + 12u < len && src[i + 1u] == '"') {
                const uint8_t first_key_ch = src[i + 2u];
                if (first_key_ch == 't' && src[i + 7u] == ' ') {
                    const uint8_t tag_ch = src[i + 9u];
                    if (tag_ch == 'r' && src[i + 10u] == 'u' && depth + 2u < MAX_JSON_NESTING) {
                        uint32_t ruby_end = 0u;
                        if (try_consume_spaced_ruby(src, len, i, &ruby_end, media_hint)) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            i = ruby_end;
                            state = next_state;
                            if (state == ARRAY_AFTER_VALUE && i < len && src[i] == ',') {
                                state = ARRAY_VALUE;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            } else if (state == OBJECT_AFTER_VALUE && i < len && src[i] == ',') {
                                state = OBJECT_KEY;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            }
                            continue;
                        }
                    } else if (tag_ch == 's' && depth + 1u < MAX_JSON_NESTING) {
                        uint32_t span_end = 0u;
                        if (
                            (depth + 2u <= MAX_JSON_NESTING && len - i > 17u && src[i + 17u] == 's' && try_consume_spaced_styled_leaf(src, len, i, &span_end, media_hint)) ||
                            try_consume_spaced_leaf_span(src, len, i, &span_end, media_hint)
                        ) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            i = span_end;
                            state = next_state;
                            if (state == ARRAY_AFTER_VALUE && i < len && src[i] == ',') {
                                state = ARRAY_VALUE;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            } else if (state == OBJECT_AFTER_VALUE && i < len && src[i] == ',') {
                                state = OBJECT_KEY;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            }
                            continue;
                        }
                    } else if (
                        tag_ch == 'd' &&
                        (state == ARRAY_FIRST || state == ARRAY_VALUE) &&
                        depth + 2u <= MAX_JSON_NESTING &&
                        len - i >= 88u &&
                        src[i + 36u] == 'a'
                    ) {
                        uint32_t attr_end = 0u;
                        if (try_consume_spaced_attribution_footer(src, len, i, &attr_end, media_hint)) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            i = attr_end;
                            state = next_state;
                            if (i < len && src[i] == ',') {
                                state = ARRAY_VALUE;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            }
                            continue;
                        }
                    } else if (tag_ch == 'i' && depth + 1u < MAX_JSON_NESTING) {
                        uint32_t img_end = 0u;
                        if (try_consume_spaced_img_object(src, len, i, &img_end, media_hint, 0, 0)) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            i = img_end;
                            state = next_state;
                            if (state == ARRAY_AFTER_VALUE && i < len && src[i] == ',') {
                                state = ARRAY_VALUE;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            } else if (state == OBJECT_AFTER_VALUE && i < len && src[i] == ',') {
                                state = OBJECT_KEY;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            }
                            continue;
                        }
                    } else if ((tag_ch == 'd' || tag_ch == 'u') && depth + 1u < MAX_JSON_NESTING) {
                        if (tag_ch == 'd' && depth + 2u <= MAX_JSON_NESTING && len - i > 16u && src[i + 16u] == 's') {
                            uint32_t leaf_end = 0u;
                            if (try_consume_spaced_styled_leaf(src, len, i, &leaf_end, media_hint)) {
                                if (normalization_hint != 0) { *normalization_hint = 1u; }
                                i = leaf_end;
                                state = next_state;
                                if (state == ARRAY_AFTER_VALUE && i < len && src[i] == ',') {
                                    state = ARRAY_VALUE;
                                    i = advance_glossary_delimiter(src, len, i, normalization_hint);
                                } else if (state == OBJECT_AFTER_VALUE && i < len && src[i] == ',') {
                                    state = OBJECT_KEY;
                                    i = advance_glossary_delimiter(src, len, i, normalization_hint);
                                }
                                continue;
                            }
                        }
                        uint32_t value_start = 0u;
                        if (try_consume_spaced_div_or_ul_prefix(src, len, i, &value_start, media_hint)) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            parents[depth - 1u] = next_state;
                            ++depth;
                            state = OBJECT_VALUE;
                            i = value_start;
                            continue;
                        }
                        if (tag_ch == 'u') {
                            static const char spaced_ul_content[] = "{\"tag\": \"ul\", \"content\": ";
                            uint32_t up = i;
                            if (consume_glossary_literal(src, len, &up, spaced_ul_content, sizeof(spaced_ul_content) - 1u) &&
                                up < len && (src[up] == '[' || src[up] == '{')) {
                                if (normalization_hint != 0) { *normalization_hint = 1u; }
                                parents[depth - 1u] = next_state;
                                ++depth;
                                state = OBJECT_VALUE;
                                i = up;
                                continue;
                            }
                        } else if (tag_ch == 'd') {
                            static const char spaced_div_content[] = "{\"tag\": \"div\", \"content\": ";
                            uint32_t dp = i;
                            if (consume_glossary_literal(src, len, &dp, spaced_div_content, sizeof(spaced_div_content) - 1u) &&
                                dp < len && (src[dp] == '{' || src[dp] == '[')) {
                                if (normalization_hint != 0) { *normalization_hint = 1u; }
                                parents[depth - 1u] = next_state;
                                ++depth;
                                state = OBJECT_VALUE;
                                i = dp;
                                continue;
                            }
                        }
                    } else if ((tag_ch == 'o' || tag_ch == 't') && depth + 1u < MAX_JSON_NESTING) {
                        uint32_t cp = i;
                        const int matched_container = (tag_ch == 'o') ?
                            consume_glossary_literal(src, len, &cp, "{\"tag\": \"ol\", \"content\": ", 25u) :
                            (consume_glossary_literal(src, len, &cp, "{\"tag\": \"tr\", \"content\": ", 25u) ||
                                (cp = i, consume_glossary_literal(src, len, &cp, "{\"tag\": \"table\", \"content\": ", 28u)));
                        if (matched_container && cp < len && (src[cp] == '[' || src[cp] == '{')) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            parents[depth - 1u] = next_state;
                            ++depth;
                            state = OBJECT_VALUE;
                            i = cp;
                            continue;
                        }
                    } else if (tag_ch == 'a' && depth + 1u < MAX_JSON_NESTING) {
                        static const char spaced_a_href[] = "{\"tag\": \"a\", \"href\": ";
                        static const char spaced_a_content[] = ", \"content\": ";
                        uint32_t p = i;
                        if (consume_glossary_literal(src, len, &p, spaced_a_href, sizeof(spaced_a_href) - 1u) &&
                            p < len && src[p] == '"') {
                            uint32_t he = 0u;
                            if (parse_string_span(src, len, p, &he)) {
                                uint32_t cp = he;
                                if (consume_glossary_literal(src, len, &cp, spaced_a_content, sizeof(spaced_a_content) - 1u)) {
                                    const uint8_t hf = src[p + 1u];
                                    if ((hf == 'i' || hf == '\\') && media_hint != 0 && *media_hint == 0u &&
                                        is_media_marker_at(src, he, p)) {
                                        *media_hint = 1u;
                                    }
                                    if (normalization_hint != 0) { *normalization_hint = 1u; }
                                    parents[depth - 1u] = next_state;
                                    ++depth;
                                    state = OBJECT_VALUE;
                                    i = cp;
                                    continue;
                                }
                            }
                        }
                    } else if (tag_ch == 'l') {
                        static const char spaced_li_open[] = "{\"tag\": \"li\", \"content\": ";
                        uint32_t p = i;
                        if (consume_glossary_literal(src, len, &p, spaced_li_open, sizeof(spaced_li_open) - 1u) &&
                            p < len && src[p] == '"') {
                            uint32_t s_end;
                            if (!parse_string_span(src, len, p, &s_end)) { return 0; }
                            if (s_end < len && src[s_end] == '}') {
                                const uint8_t vfirst = src[p + 1u];
                                if ((vfirst == 'i' || vfirst == '\\') && media_hint != 0 && *media_hint == 0u &&
                                    is_media_marker_at(src, s_end, p)) {
                                    *media_hint = 1u;
                                }
                                if (normalization_hint != 0) { *normalization_hint = 1u; }
                                i = s_end + 1u;
                                state = next_state;
                                if (state == ARRAY_AFTER_VALUE) {
                                    while (i < len && src[i] == ',') {
                                        uint32_t np = advance_glossary_delimiter(src, len, i, normalization_hint);
                                        uint32_t vp = np;
                                        if (!consume_glossary_literal(src, len, &vp, spaced_li_open, sizeof(spaced_li_open) - 1u) ||
                                            vp >= len || src[vp] != '"') {
                                            state = ARRAY_VALUE;
                                            i = np;
                                            break;
                                        }
                                        uint32_t ve;
                                        if (!parse_string_span(src, len, vp, &ve)) { return 0; }
                                        if (ve >= len || src[ve] != '}') {
                                            state = ARRAY_VALUE;
                                            i = np;
                                            break;
                                        }
                                        const uint8_t nf = src[vp + 1u];
                                        if ((nf == 'i' || nf == '\\') && media_hint != 0 && *media_hint == 0u &&
                                            is_media_marker_at(src, ve, vp)) {
                                            *media_hint = 1u;
                                        }
                                        i = ve + 1u;
                                    }
                                } else if (i < len && src[i] == ',') {
                                    state = OBJECT_KEY;
                                    i = advance_glossary_delimiter(src, len, i, normalization_hint);
                                }
                                continue;
                            }
                        }
                    }
                } else if (first_key_ch == 'c') {
                    static const char compact_li_open[] = "{\"content\":";
                    static const char compact_li_close[] = ",\"tag\":\"li\"}";
                    uint32_t p = i;
                    if (consume_glossary_literal(src, len, &p, compact_li_open, sizeof(compact_li_open) - 1u) &&
                        p < len && src[p] == '"') {
                        uint32_t s_end;
                        if (!parse_string_span(src, len, p, &s_end)) { return 0; }
                        uint32_t ce = s_end;
                        if (consume_glossary_literal(src, len, &ce, compact_li_close, sizeof(compact_li_close) - 1u)) {
                            const uint8_t vfirst = src[p + 1u];
                            if ((vfirst == 'i' || vfirst == '\\') && media_hint != 0 && *media_hint == 0u &&
                                is_media_marker_at(src, s_end, p)) {
                                *media_hint = 1u;
                            }
                            i = ce;
                            state = next_state;
                            if (state == ARRAY_AFTER_VALUE) {
                                while (i < len && src[i] == ',') {
                                    uint32_t np = advance_glossary_delimiter(src, len, i, normalization_hint);
                                    uint32_t vp = np;
                                    if (!consume_glossary_literal(src, len, &vp, compact_li_open, sizeof(compact_li_open) - 1u) ||
                                        vp >= len || src[vp] != '"') {
                                        state = ARRAY_VALUE;
                                        i = np;
                                        break;
                                    }
                                    uint32_t ve;
                                    if (!parse_string_span(src, len, vp, &ve)) { return 0; }
                                    uint32_t nce = ve;
                                    if (!consume_glossary_literal(src, len, &nce, compact_li_close, sizeof(compact_li_close) - 1u)) {
                                        state = ARRAY_VALUE;
                                        i = np;
                                        break;
                                    }
                                    const uint8_t nf = src[vp + 1u];
                                    if ((nf == 'i' || nf == '\\') && media_hint != 0 && *media_hint == 0u &&
                                        is_media_marker_at(src, ve, vp)) {
                                        *media_hint = 1u;
                                    }
                                    i = nce;
                                }
                            } else if (i < len && src[i] == ',') {
                                state = OBJECT_KEY;
                                i = advance_glossary_delimiter(src, len, i, normalization_hint);
                            }
                            continue;
                        }
                    }
                } else if (first_key_ch == 't' && i + 13u < len && src[i + 7u] == '"' &&
                           depth + 1u < MAX_JSON_NESTING) {
                    uint32_t tag_pos = 0u;
                    const CompactTagResult tag_result = try_consume_compact_tag_object(
                        src, len, i, &tag_pos, media_hint
                    );
                    if (tag_result == COMPACT_TAG_LEAF) {
                        i = tag_pos;
                        state = next_state;
                        while (i < len && depth > 2u) {
                            const uint8_t close = src[i];
                            if (close == '}' && state == OBJECT_AFTER_VALUE) {
                                --depth;
                                state = parents[depth - 1u];
                                ++i;
                            } else if (close == ']' && state == ARRAY_AFTER_VALUE) {
                                --depth;
                                state = parents[depth - 1u];
                                ++i;
                            } else {
                                break;
                            }
                        }
                        if (i < len && src[i] == ',') {
                            state = state == OBJECT_AFTER_VALUE ? OBJECT_KEY : ARRAY_VALUE;
                            i = advance_glossary_delimiter(src, len, i, normalization_hint);
                        }
                        continue;
                    }
                    if (tag_result == COMPACT_TAG_CONTAINER) {
                        if (src[tag_pos] == '[') {
                            parents[depth - 1u] = next_state;
                            parents[depth] = OBJECT_AFTER_VALUE;
                            depth += 2u;
                            state = ARRAY_FIRST;
                            i = tag_pos + 1u;
                        } else {
                            parents[depth - 1u] = next_state;
                            ++depth;
                            state = OBJECT_VALUE;
                            i = tag_pos;
                        }
                        continue;
                    }
                }
            }
            if (validate_top_level_objects && depth == 1u && c == '{') {
                glossary_object_type = 0u;
                glossary_valid_fields = 0u;
                glossary_key = 0u;
            }
            parents[depth - 1u] = next_state;
            ++depth;
            state = c == '[' ? ARRAY_FIRST : OBJECT_FIRST;
            ++i;
            continue;
        }
        uint32_t scalar_end = 0u;
        if (!parse_scalar_span(src, len, i, &scalar_end)) { return 0; }
        state = next_state;
        i = scalar_end;
    }
    return 0;
}

static int parse_composite_span(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end) {
    return parse_composite_span_impl(src, len, start, out_end, 0, 0, 0, 0);
}

static int token_equals_bytes(const uint8_t* src, uint32_t start, uint32_t end, const char* expected, uint32_t expected_length) {
    if (end - start != expected_length) { return 0; }
    for (uint32_t i = 0u; i < expected_length; ++i) {
        if (src[start + i] != (uint8_t)expected[i]) { return 0; }
    }
    return 1;
}

static int is_valid_json_number(const uint8_t* src, uint32_t start, uint32_t end) {
    uint32_t i = start;
    if (i < end && src[i] == '-') { ++i; }
    if (i >= end) { return 0; }
    if (src[i] == '0') {
        ++i;
        if (i < end && src[i] >= '0' && src[i] <= '9') { return 0; }
    } else {
        if (src[i] < '1' || src[i] > '9') { return 0; }
        do { ++i; } while (i < end && src[i] >= '0' && src[i] <= '9');
    }
    if (i < end && src[i] == '.') {
        ++i;
        const uint32_t fraction_start = i;
        while (i < end && src[i] >= '0' && src[i] <= '9') { ++i; }
        if (i == fraction_start) { return 0; }
    }
    if (i < end && (src[i] == 'e' || src[i] == 'E')) {
        ++i;
        if (i < end && (src[i] == '+' || src[i] == '-')) { ++i; }
        const uint32_t exponent_start = i;
        while (i < end && src[i] >= '0' && src[i] <= '9') { ++i; }
        if (i == exponent_start) { return 0; }
    }
    return i == end;
}

static int parse_scalar_span(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end) {
    uint32_t i = 0u;
    if (!scan_scalar_span(src, len, start, &i)) { return 0; }
    int valid = 0;
    switch (src[start]) {
        case 't': valid = token_equals_bytes(src, start, i, "true", 4u); break;
        case 'f': valid = token_equals_bytes(src, start, i, "false", 5u); break;
        case 'n': valid = token_equals_bytes(src, start, i, "null", 4u); break;
        default: valid = is_valid_json_number(src, start, i); break;
    }
    if (!valid) { return 0; }
    *out_end = i;
    return 1;
}

static int parse_value_span(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end) {
    if (start >= len) { return 0; }
    uint8_t c = src[start];
    if (c == '"') { return parse_string_span(src, len, start, out_end); }
    if (c == '[' || c == '{') { return parse_composite_span(src, len, start, out_end); }
    return parse_scalar_span(src, len, start, out_end);
}

typedef struct {
    uint32_t count;
    uint32_t start;
    uint32_t length;
} GlossaryImagePath;

enum { MEDIA_GLOSSARY, MEDIA_GLOSSARY_ITEM, MEDIA_STRUCTURED_CONTENT };

/* Project the same semantic edges as the JavaScript image collector. Objects
 * retain only their last content/path/type/tag value. A later image selector
 * replaces child paths, while an ordinary structured tag retains its content.
 * Count saturates at two: multiple paths keep the general JavaScript path. */
static __attribute__((always_inline)) inline uint32_t project_skip_ws(const uint8_t* src, uint32_t len, uint32_t i) {
    if (i < len) {
        const uint8_t c = src[i];
        if (!is_ws(c)) { return i; }
        if (c == ' ' && (i + 1u >= len || !is_ws(src[i + 1u]))) { return i + 1u; }
        return skip_ws(src, len, i + 1u);
    }
    return i;
}

static inline int project_skip_value(const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end) {
    if (start >= len) { return 0; }
    const uint8_t c = src[start];
    if (c == '"') { return parse_string_span(src, len, start, out_end); }
    if (c == '{') {
        uint32_t i = project_skip_ws(src, len, start + 1u);
        if (i < len && src[i] == '}') { *out_end = i + 1u; return 1; }
        while (i < len && src[i] == '"') {
            uint32_t ke;
            if (!parse_string_span(src, len, i, &ke)) { return 0; }
            i = ke < len && src[ke] == ':' ? ke : project_skip_ws(src, len, ke);
            if (i >= len || src[i] != ':') { return 0; }
            uint32_t vs = project_skip_ws(src, len, i + 1u);
            if (vs >= len || src[vs] != '"') {
                return parse_composite_span(src, len, start, out_end);
            }
            uint32_t ve;
            if (!parse_string_span(src, len, vs, &ve)) { return 0; }
            i = project_skip_ws(src, len, ve);
            if (i >= len) { return 0; }
            if (src[i] == '}') { *out_end = i + 1u; return 1; }
            if (src[i] != ',') { return 0; }
            i = project_skip_ws(src, len, i + 1u);
            if (i >= len || src[i] == '}') { return 0; }
        }
        return parse_composite_span(src, len, start, out_end);
    }
    if (c == '[') { return parse_composite_span(src, len, start, out_end); }
    if (c == 'f' && len - start >= 5u && short_bytes_equal(src + start, (const uint8_t*)"false", 5u) &&
        (start + 5u == len || src[start + 5u] == ',' || src[start + 5u] == '}' || src[start + 5u] == ']' || is_ws(src[start + 5u]))) {
        *out_end = start + 5u;
        return 1;
    }
    if (c == 't' && len - start >= 4u && short_bytes_equal(src + start, (const uint8_t*)"true", 4u) &&
        (start + 4u == len || src[start + 4u] == ',' || src[start + 4u] == '}' || src[start + 4u] == ']' || is_ws(src[start + 4u]))) {
        *out_end = start + 4u;
        return 1;
    }
    if (c >= '1' && c <= '9') {
        uint32_t i = start + 1u;
        while (i < len && src[i] >= '0' && src[i] <= '9') { ++i; }
        if (i == len || src[i] == ',' || src[i] == '}' || src[i] == ']' || is_ws(src[i])) {
            *out_end = i;
            return 1;
        }
    }
    return parse_scalar_span(src, len, start, out_end);
}

static int project_glossary_image_value(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t role,
    uint32_t depth, uint32_t* out_end, GlossaryImagePath* out, uint32_t* has_unsafe
) {
    *out = (GlossaryImagePath){0u, 0u, 0u};
    if (start >= len) { return 0; }
    const uint8_t first = src[start];
    if (first != '[' && first != '{') {
        if (has_unsafe != 0 && role == MEDIA_GLOSSARY_ITEM && first != '"') {
            *has_unsafe = 1u;
        }
        return project_skip_value(src, len, start, out_end);
    }
    if (depth >= MAX_JSON_NESTING) { return 0; }
    if (first == '[') {
        if (role == MEDIA_GLOSSARY_ITEM) {
            if (has_unsafe != 0) { *has_unsafe = 1u; }
            return parse_composite_span(src, len, start, out_end);
        }
        uint32_t i = project_skip_ws(src, len, start + 1u);
        if (i < len && src[i] == ']') { *out_end = i + 1u; return 1; }
        while (i < len) {
            uint32_t end;
            GlossaryImagePath item;
            if (!project_glossary_image_value(src, len, i,
                role == MEDIA_GLOSSARY ? MEDIA_GLOSSARY_ITEM : MEDIA_STRUCTURED_CONTENT,
                depth + 1u, &end, &item, has_unsafe)) { return 0; }
            if (item.count != 0u) {
                if (out->count == 0u) { *out = item; }
                else { out->count = 2u; }
            }
            i = project_skip_ws(src, len, end);
            if (i >= len) { return 0; }
            if (src[i] == ']') { *out_end = i + 1u; return 1; }
            if (src[i] != ',') { return 0; }
            i = project_skip_ws(src, len, i + 1u);
            if (i >= len || src[i] == ']') { return 0; }
        }
        return 0;
    }
    if (role == MEDIA_GLOSSARY) { return 0; }
    if (
        role == MEDIA_STRUCTURED_CONTENT &&
        start + 12u < len &&
        src[start + 1u] == '"' &&
        src[start + 2u] == 't'
    ) {
        if (src[start + 7u] == ' ') {
            const uint8_t tag_ch = src[start + 9u];
            if ((tag_ch == 'd' || tag_ch == 's') && depth + 2u <= MAX_JSON_NESTING) {
                uint32_t leaf_end = 0u;
                if (
                    try_consume_spaced_styled_leaf(src, len, start, &leaf_end, 0) ||
                    (tag_ch == 's' && try_consume_spaced_leaf_span(src, len, start, &leaf_end, 0))
                ) {
                    *out = (GlossaryImagePath){0u, 0u, 0u};
                    *out_end = leaf_end;
                    return 1;
                }
            } else if (tag_ch == 'r' && depth + 2u <= MAX_JSON_NESTING) {
                uint32_t ruby_end = 0u;
                if (try_consume_spaced_ruby(src, len, start, &ruby_end, 0)) {
                    *out = (GlossaryImagePath){0u, 0u, 0u};
                    *out_end = ruby_end;
                    return 1;
                }
            } else if (tag_ch == 'l') {
                static const char spaced_li_open[] = "{\"tag\": \"li\", \"content\": ";
                uint32_t p = start;
                if (consume_glossary_literal(src, len, &p, spaced_li_open, sizeof(spaced_li_open) - 1u) &&
                    p < len && src[p] == '"') {
                    uint32_t s_end = 0u;
                    if (parse_string_span(src, len, p, &s_end) && s_end < len && src[s_end] == '}') {
                        *out = (GlossaryImagePath){0u, 0u, 0u};
                        *out_end = s_end + 1u;
                        return 1;
                    }
                }
            } else if (tag_ch == 'i' && depth + 1u <= MAX_JSON_NESTING) {
                uint32_t img_end = 0u;
                uint32_t path_start = 0u;
                uint32_t path_len = 0u;
                if (try_consume_spaced_img_object(src, len, start, &img_end, 0, &path_start, &path_len)) {
                    *out = (GlossaryImagePath){1u, path_start, path_len};
                    *out_end = img_end;
                    return 1;
                }
            }
            if ((tag_ch == 'd' || tag_ch == 'u') && depth + 1u <= MAX_JSON_NESTING) {
                uint32_t value_start = 0u;
                if (try_consume_spaced_div_or_ul_prefix(src, len, start, &value_start, 0)) {
                    uint32_t value_end = 0u;
                    GlossaryImagePath child = {0u, 0u, 0u};
                    uint32_t child_unsafe = 0u;
                    if (value_start < len && src[value_start] == '"') {
                        if (parse_string_span(src, len, value_start, &value_end) &&
                            value_end < len && src[value_end] == '}') {
                            *out = (GlossaryImagePath){0u, 0u, 0u};
                            *out_end = value_end + 1u;
                            return 1;
                        }
                    } else if (
                        project_glossary_image_value(src, len, value_start, MEDIA_STRUCTURED_CONTENT,
                            depth + 1u, &value_end, &child, has_unsafe != 0 ? &child_unsafe : 0) &&
                        value_end < len && src[value_end] == '}'
                    ) {
                        if (has_unsafe != 0 && child_unsafe != 0u) { *has_unsafe = 1u; }
                        *out = child;
                        *out_end = value_end + 1u;
                        return 1;
                    }
                    /* Fall through to the general object parser for trailing whitespace or extra keys. */
                }
            }
        } else if (src[start + 7u] == '"' && src[start + 8u] == 'i' && depth + 1u <= MAX_JSON_NESTING) {
            uint32_t img_end = 0u;
            uint32_t path_start = 0u;
            uint32_t path_len = 0u;
            if (try_consume_compact_img_object(src, len, start, &img_end, &path_start, &path_len)) {
                *out = (GlossaryImagePath){1u, path_start, path_len};
                *out_end = img_end;
                return 1;
            }
        }
    }
    uint32_t selector = 0u;
    GlossaryImagePath path = {0u, 0u, 0u};
    GlossaryImagePath content = {0u, 0u, 0u};
    uint32_t i = project_skip_ws(src, len, start + 1u);
    if (i < len && src[i] == '}') {
        if (has_unsafe != 0 && role == MEDIA_GLOSSARY_ITEM) { *has_unsafe = 1u; }
        *out_end = i + 1u;
        return 1;
    }
    while (i < len) {
        const uint32_t key_start = i;
        uint32_t key_end;
        const int common_key = parse_common_structured_key_span(src, len, key_start, &key_end);
        int content_key = 0;
        int path_key = 0;
        int selector_key = 0;
        if (common_key == COMMON_STRUCTURED_KEY_CONTENT) {
            content_key = 1;
        } else if (common_key == COMMON_STRUCTURED_KEY_TAG) {
            selector_key = role != MEDIA_GLOSSARY_ITEM;
        } else if (key_start + 7u <= len && src[key_start] == '"' && src[key_start + 1u] == 's' &&
            short_bytes_equal(src + key_start, (const uint8_t*)"\"style\"", 7u)) {
            key_end = key_start + 7u;
        } else if (key_start + 6u <= len && src[key_start] == '"' && src[key_start + 1u] == 'p' &&
            short_bytes_equal(src + key_start, (const uint8_t*)"\"path\"", 6u)) {
            key_end = key_start + 6u;
            path_key = 1;
        } else if (key_start + 6u <= len && src[key_start] == '"' && src[key_start + 1u] == 't' &&
            short_bytes_equal(src + key_start, (const uint8_t*)"\"type\"", 6u)) {
            key_end = key_start + 6u;
            selector_key = role == MEDIA_GLOSSARY_ITEM;
        } else {
            if (!parse_string_span(src, len, key_start, &key_end)) { return 0; }
            const uint8_t kfirst = src[key_start + 1u];
            if (kfirst == 'p' || kfirst == '\\') {
                path_key = json_string_matches_ascii(src, key_start, key_end, "path", 4u);
            }
            if (kfirst == 'c' || kfirst == '\\') {
                content_key = json_string_matches_ascii(src, key_start, key_end, "content", 7u);
            }
            if (kfirst == 't' || kfirst == '\\') {
                selector_key = role == MEDIA_GLOSSARY_ITEM ?
                    json_string_matches_ascii(src, key_start, key_end, "type", 4u) :
                    json_string_matches_ascii(src, key_start, key_end, "tag", 3u);
            }
        }
        i = key_end < len && src[key_end] == ':' ? key_end : project_skip_ws(src, len, key_end);
        if (i >= len || src[i] != ':') { return 0; }
        const uint32_t value_start = project_skip_ws(src, len, i + 1u);
        uint32_t value_end;
        if (content_key) {
            if (value_start < len && src[value_start] == '"') {
                if (!parse_string_span(src, len, value_start, &value_end)) { return 0; }
                content = (GlossaryImagePath){0u, 0u, 0u};
            } else if (!project_glossary_image_value(src, len, value_start, MEDIA_STRUCTURED_CONTENT,
                depth + 1u, &value_end, &content, has_unsafe)) { return 0; }
        } else {
            if (!project_skip_value(src, len, value_start, &value_end)) { return 0; }
        }
        if (path_key) {
            path = src[value_start] == '"' ?
                (GlossaryImagePath){1u, value_start, value_end - value_start} :
                (GlossaryImagePath){0u, 0u, 0u};
        }
        if (selector_key) {
            if (role == MEDIA_GLOSSARY_ITEM) {
                selector = json_string_matches_ascii(src, value_start, value_end, "image", 5u) ? 1u :
                    json_string_matches_ascii(src, value_start, value_end, "structured-content", 18u) ? 2u :
                    json_string_matches_ascii(src, value_start, value_end, "text", 4u) ? 3u : 4u;
            } else {
                selector = json_string_matches_ascii(src, value_start, value_end, "img", 3u) ? 1u : 0u;
            }
        }
        i = project_skip_ws(src, len, value_end);
        if (i >= len) { return 0; }
        if (src[i] == '}') {
            if (has_unsafe != 0) {
                if (role == MEDIA_GLOSSARY_ITEM) {
                    if (selector == 0u || selector == 4u || (selector == 1u && path.count == 0u)) {
                        *has_unsafe = 1u;
                    }
                } else if (selector == 1u && path.count == 0u) {
                    *has_unsafe = 1u;
                }
            }
            *out = selector == 1u ? path :
                (role == MEDIA_STRUCTURED_CONTENT || selector == 2u ? content : (GlossaryImagePath){0u, 0u, 0u});
            *out_end = i + 1u;
            return 1;
        }
        if (src[i] != ',') { return 0; }
        i = project_skip_ws(src, len, i + 1u);
        if (i >= len || src[i] == '}') { return 0; }
    }
    return 0;
}

/* No arena allocation or row metadata is needed for the common single-image
 * result. The caller decodes only this quoted token before parser memory can
 * be reused. Empty, multiple-path, malformed and unsupported spans fall back. */
__attribute__((visibility("default")))
uint64_t project_single_glossary_image_path(uint32_t source_ptr, uint32_t source_length) {
    const uint64_t memory_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if ((uint64_t)source_ptr + source_length > memory_bytes) { return 0u; }
    const uint8_t* src = (const uint8_t*)(uintptr_t)source_ptr;
    const uint32_t start = skip_ws(src, source_length, 0u);
    if (start >= source_length || src[start] != '[') { return 0u; }
    GlossaryImagePath path;
    uint32_t end;
    if (!project_glossary_image_value(src, source_length, start, MEDIA_GLOSSARY, 0u, &end, &path, 0) ||
        skip_ws(src, source_length, end) != source_length || path.count != 1u) { return 0u; }
    return ((uint64_t)path.start << 32u) | path.length;
}

#define MEDIA_BATCH_MAX_ROWS 4096u
static uint32_t g_media_batch_rows[MEDIA_BATCH_MAX_ROWS];
static uint32_t g_media_batch_spans[MEDIA_BATCH_MAX_ROWS * 2u];

__attribute__((visibility("default")))
uint32_t get_media_batch_rows_ptr(void) {
    return (uint32_t)(uintptr_t)g_media_batch_rows;
}

__attribute__((visibility("default")))
uint32_t get_media_batch_spans_ptr(void) {
    return (uint32_t)(uintptr_t)g_media_batch_spans;
}

/* Batch single-image path projection for fused media representative rows.
 * Writes (abs_token_start, token_len | MEDIA_SPAN_FLAG_UNESCAPED) into out_spans[2*i..2*i+1].
 * Bit 31 (MEDIA_SPAN_FLAG_UNESCAPED) is set when the quoted JSON string contains no
 * backslashes (direct UTF-8 inner bytes at start+1..start+len-1).
 * Sentinel length words:
 *   MEDIA_SPAN_NO_IMAGE (0x40000000): validated zero-image glossary (skip without JS fallback)
 *   MEDIA_SPAN_UNSUPPORTED (0x20000000): malformed/unsafe row (abort batch, fall back to JS)
 *   0: multi-image or oversized path (JS single-row fallback). */
enum {
    MEDIA_HINT_BIT = 0x1u,
    MEDIA_PASS1_SINGLE_UNESCAPED_BIT = 0x2u,
    MEDIA_PASS1_OFF_SHIFT = 2u,
    MEDIA_PASS1_OFF_MASK = 0xffffu,
    MEDIA_PASS1_LEN_SHIFT = 18u,
    MEDIA_PASS1_LEN_MASK = 0x3fffu,
    SPACED_IMG_TAIL_LEN = 112u,
};
enum {
    MEDIA_SPAN_FLAG_UNESCAPED = 0x80000000u,
    MEDIA_SPAN_NO_IMAGE = 0x40000000u,
    MEDIA_SPAN_UNSUPPORTED = 0x20000000u,
};
__attribute__((visibility("default")))
uint32_t project_glossary_image_paths_batch(
    uint32_t json_ptr,
    uint32_t json_length,
    uint32_t metas_ptr,
    uint32_t row_count,
    uint32_t rows_ptr,
    uint32_t rows_count,
    uint32_t out_spans_ptr
) {
    const uint64_t memory_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if (
        (uint64_t)json_ptr + json_length > memory_bytes ||
        (uint64_t)metas_ptr + (uint64_t)row_count * sizeof(TermRowMeta) > memory_bytes ||
        (uint64_t)rows_ptr + (uint64_t)rows_count * 4u > memory_bytes ||
        (uint64_t)out_spans_ptr + (uint64_t)rows_count * 8u > memory_bytes
    ) {
        return 0u;
    }
    const uint8_t* const json = (const uint8_t*)(uintptr_t)json_ptr;
    const TermRowMeta* const metas = (const TermRowMeta*)(uintptr_t)metas_ptr;
    const uint32_t* const rows = (const uint32_t*)(uintptr_t)rows_ptr;
    uint32_t* const out_spans = (uint32_t*)(uintptr_t)out_spans_ptr;
    for (uint32_t i = 0u; i < rows_count; ++i) {
        const uint32_t row_idx = rows[i];
        if (row_idx >= row_count) {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = MEDIA_SPAN_UNSUPPORTED;
            continue;
        }
        const uint32_t g_start = metas[row_idx].glossary_start;
        const uint32_t g_len = metas[row_idx].glossary_length;
        if (g_len == 0u || g_start > json_length || g_len > json_length - g_start) {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = MEDIA_SPAN_UNSUPPORTED;
            continue;
        }
        const uint32_t mhint = metas[row_idx].glossary_may_contain_media;
        if ((mhint & MEDIA_PASS1_SINGLE_UNESCAPED_BIT) != 0u) {
            const uint32_t rel_off = (mhint >> MEDIA_PASS1_OFF_SHIFT) & MEDIA_PASS1_OFF_MASK;
            const uint32_t tok_len = (mhint >> MEDIA_PASS1_LEN_SHIFT) & MEDIA_PASS1_LEN_MASK;
            if (tok_len >= 3u && rel_off <= g_len && tok_len <= g_len - rel_off) {
                out_spans[i * 2u] = g_start + rel_off;
                out_spans[i * 2u + 1u] = tok_len | MEDIA_SPAN_FLAG_UNESCAPED;
                continue;
            }
        }
        const uint8_t* const g = json + g_start;
        const uint32_t start = skip_ws(g, g_len, 0u);
        if (start >= g_len || g[start] != '[') {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = MEDIA_SPAN_UNSUPPORTED;
            continue;
        }
        GlossaryImagePath path;
        uint32_t end;
        uint32_t has_unsafe = 0u;
        if (!project_glossary_image_value(g, g_len, start, MEDIA_GLOSSARY, 0u, &end, &path, &has_unsafe) ||
            skip_ws(g, g_len, end) != g_len || has_unsafe != 0u) {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = MEDIA_SPAN_UNSUPPORTED;
            continue;
        }
        if (path.count == 0u) {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = MEDIA_SPAN_NO_IMAGE;
            continue;
        }
        if (path.count != 1u || path.length < 2u || path.length >= MEDIA_SPAN_UNSUPPORTED) {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = 0u;
            continue;
        }
        uint32_t unescaped = MEDIA_SPAN_FLAG_UNESCAPED;
        const uint8_t* const p_bytes = g + path.start + 1u;
        const uint32_t inner_len = path.length - 2u;
        for (uint32_t j = 0u; j < inner_len; ++j) {
            if (p_bytes[j] == '\\' || p_bytes[j] == 0u) {
                unescaped = 0u;
                break;
            }
        }
        out_spans[i * 2u] = g_start + path.start;
        out_spans[i * 2u + 1u] = path.length | unescaped;
    }
    return 1u;
}

__attribute__((visibility("default")))
int32_t pack_media_diagnostic_keys(
    uint32_t row_indexes_ptr,
    uint32_t projected_count,
    uint32_t row_count,
    uint32_t expr_idx_ptr,
    uint32_t read_idx_ptr,
    uint32_t read_eq_ptr,
    uint32_t str_offsets_ptr,
    uint32_t str_lengths_ptr,
    uint32_t key_count,
    uint32_t strings_ptr,
    uint32_t strings_len,
    uint32_t out_bytes_ptr,
    uint32_t out_bytes_cap,
    uint32_t out_spans_ptr
) {
    if (
        projected_count == 0u ||
        row_indexes_ptr == 0u || expr_idx_ptr == 0u || read_idx_ptr == 0u || read_eq_ptr == 0u ||
        str_offsets_ptr == 0u || str_lengths_ptr == 0u || strings_ptr == 0u ||
        out_bytes_ptr == 0u || out_spans_ptr == 0u
    ) {
        return -1;
    }
    const uint32_t* const row_indexes = (const uint32_t*)(uintptr_t)row_indexes_ptr;
    const uint32_t* const expr_idx = (const uint32_t*)(uintptr_t)expr_idx_ptr;
    const uint32_t* const read_idx = (const uint32_t*)(uintptr_t)read_idx_ptr;
    const uint8_t* const read_eq = (const uint8_t*)(uintptr_t)read_eq_ptr;
    const uint32_t* const str_offsets = (const uint32_t*)(uintptr_t)str_offsets_ptr;
    const uint16_t* const str_lengths = (const uint16_t*)(uintptr_t)str_lengths_ptr;
    const uint8_t* const strings = (const uint8_t*)(uintptr_t)strings_ptr;
    uint8_t* const out_bytes = (uint8_t*)(uintptr_t)out_bytes_ptr;
    uint32_t* const out_spans = (uint32_t*)(uintptr_t)out_spans_ptr;
    uint32_t diag_offset = 0u;

    for (uint32_t pi = 0u; pi < projected_count; ++pi) {
        const uint32_t row_index = row_indexes[pi];
        if (row_index >= row_count) { return -1; }
        const uint32_t e_key = expr_idx[row_index];
        if (e_key >= key_count) { return -1; }
        const uint32_t e_off = str_offsets[e_key];
        const uint32_t e_len = (uint32_t)str_lengths[e_key];
        if (e_off > strings_len || e_len > strings_len - e_off || e_len > out_bytes_cap - diag_offset) {
            return -1;
        }
        const uint32_t expr_out_off = diag_offset;
        if (e_len > 0u) {
            __builtin_memcpy(out_bytes + diag_offset, strings + e_off, e_len);
        }
        diag_offset += e_len;
        const int r_eq = read_eq[row_index] == 1u;
        uint32_t read_out_off = expr_out_off;
        uint32_t r_len = e_len;
        if (!r_eq) {
            const uint32_t r_key = read_idx[row_index];
            if (r_key >= key_count) { return -1; }
            const uint32_t r_off = str_offsets[r_key];
            r_len = (uint32_t)str_lengths[r_key];
            if (r_off > strings_len || r_len > strings_len - r_off || r_len > out_bytes_cap - diag_offset) {
                return -1;
            }
            read_out_off = diag_offset;
            if (r_len > 0u) {
                __builtin_memcpy(out_bytes + diag_offset, strings + r_off, r_len);
            }
            diag_offset += r_len;
        }
        const uint32_t si = pi * 4u;
        out_spans[si] = expr_out_off;
        out_spans[si + 1u] = e_len;
        out_spans[si + 2u] = read_out_off;
        out_spans[si + 3u] = r_len;
    }
    return (int32_t)diag_offset;
}

static int parse_value_span_with_glossary_hints(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    uint32_t* media_hint,
    uint32_t* normalization_hint,
    uint32_t* text_normalization_hint,
    int validate_glossary_types
) {
    if (start >= len) { return 0; }
    uint8_t c = src[start];
    if (c == '[' || c == '{') {
        return parse_composite_span_impl(src, len, start, out_end, media_hint, normalization_hint, text_normalization_hint, validate_glossary_types);
    }
    return parse_value_span(src, len, start, out_end);
}

static int is_null_token(const uint8_t* src, uint32_t start, uint32_t length);

static int parse_int32_token(
    const uint8_t* src,
    uint32_t start,
    uint32_t end,
    int32_t null_value,
    int32_t* out_value
) {
    if (end - start == 4u && is_null_token(src, start, 4u)) {
        *out_value = null_value;
        return 1;
    }
    uint32_t i = start;
    int negative = 0;
    if (i < end && src[i] == '-') {
        negative = 1;
        ++i;
    }
    if (i >= end || src[i] < '0' || src[i] > '9') { return 0; }
    if (src[i] == '0' && i + 1u < end) { return 0; }
    uint32_t value = 0u;
    const uint32_t limit = negative ? 0x80000000u : 0x7fffffffu;
    for (; i < end; ++i) {
        const uint8_t c = src[i];
        if (c < '0' || c > '9') { return 0; }
        const uint32_t digit = (uint32_t)(c - '0');
        if (value > (limit - digit) / 10u) { return 0; }
        value = value * 10u + digit;
    }
    *out_value = negative ? (int32_t)(0u - value) : (int32_t)value;
    return 1;
}

static int set_field(const uint8_t* src, TermRowMeta* meta, uint32_t field_index, uint32_t start, uint32_t end) {
    uint32_t length = end > start ? (end - start) : 0u;
    const int string_token = length >= 2u && src[start] == '"' && src[end - 1u] == '"';
    switch (field_index) {
        case 0:
            if (!string_token) { return 0; }
            meta->expression_start = start; meta->expression_length = length; break;
        case 1:
            if (!string_token) { return 0; }
            meta->reading_start = start; meta->reading_length = length; break;
        case 2:
            if (!string_token && !is_null_token(src, start, length)) { return 0; }
            meta->definition_tags_start = start; meta->definition_tags_length = length; break;
        case 3:
            if (!string_token) { return 0; }
            meta->rules_start = start; meta->rules_length = length; break;
        case 4:
            if (!is_valid_json_number(src, start, end)) { return 0; }
            meta->score_start = start; break;
        case 5: meta->glossary_start = start; meta->glossary_length = length; break;
        case 6:
            if (is_null_token(src, start, length)) { meta->sequence_start = 0xffffffffu; break; }
            if (!is_valid_json_number(src, start, end)) { return 0; }
            meta->sequence_start = start; break;
        case 7:
            if (!string_token) { return 0; }
            meta->term_tags_start = start; meta->term_tags_length = length; break;
        default: break;
    }
    return 1;
}

static void clear_term_row_meta(TermRowMeta* meta) {
    meta->expression_start = 0u; meta->expression_length = 0u;
    meta->reading_start = 0u; meta->reading_length = 0u;
    meta->definition_tags_start = 0u; meta->definition_tags_length = 0u;
    meta->rules_start = 0u; meta->rules_length = 0u;
    meta->score_start = 0u;
    meta->glossary_start = 0u; meta->glossary_length = 0u;
    meta->sequence_start = 0xffffffffu;
    meta->term_tags_start = 0u; meta->term_tags_length = 0u;
    meta->glossary_may_contain_media = 0u;
    meta->glossary_requires_normalization = 0u;
    meta->glossary_requires_text_normalization = 0u;
}

/* A span is [offset, length] in one immutable arena. All row metadata retains
 * arena-relative offsets, so interning/deduplication survives bank transitions.
 * The same cursor is used by the non-fused fallback: an early capacity/escaped
 * key fallback must not accidentally turn malformed separate banks into valid
 * concatenated JSON. */
typedef struct {
    const uint8_t* src;
    const uint32_t* spans;
    uint32_t length;
    uint32_t count;
    uint32_t next_bank;
    uint32_t end;
    uint32_t position;
} TermBankCursor;

static int next_term_bank(TermBankCursor* cursor) {
    while (cursor->next_bank < cursor->count) {
        const uint32_t bank = cursor->next_bank++;
        const uint32_t start = cursor->spans != 0 ? cursor->spans[bank * 2u] : 0u;
        const uint32_t length = cursor->spans != 0 ? cursor->spans[bank * 2u + 1u] : cursor->length;
        if (start < cursor->end || start > cursor->length || length > cursor->length - start) { return -1; }
        cursor->end = start + length;
        uint32_t i = skip_ws(cursor->src, cursor->end, start);
        if (i >= cursor->end || cursor->src[i] != '[') { return -1; }
        i = skip_ws(cursor->src, cursor->end, i + 1u);
        if (i >= cursor->end) { return -1; }
        if (cursor->src[i] != ']') {
            cursor->position = i;
            return 1;
        }
        if (skip_ws(cursor->src, cursor->end, i + 1u) != cursor->end) { return -1; }
    }
    return 0;
}

static inline int next_term_row(TermBankCursor* cursor, uint32_t row_end) {
    const uint8_t* const src = cursor->src;
    const uint32_t end = cursor->end;
    if (row_end + 1u < end && src[row_end] == ',') {
        const uint8_t c1 = src[row_end + 1u];
        if (c1 == '[') {
            cursor->position = row_end + 1u;
            return 1;
        }
        if (c1 == ' ' && row_end + 2u < end && src[row_end + 2u] == '[') {
            cursor->position = row_end + 2u;
            return 1;
        }
    }
    uint32_t i = skip_ws(src, end, row_end);
    if (i >= end) { return -1; }
    if (src[i] == ']') {
        if (skip_ws(src, end, i + 1u) != end) { return -1; }
        return next_term_bank(cursor);
    }
    if (src[i] != ',') { return -1; }
    i = skip_ws(src, end, i + 1u);
    if (i >= end || src[i] == ']') { return -1; }
    cursor->position = i;
    return 1;
}

static int content_bytes_equal_between(const uint8_t*, uint32_t, const uint8_t*, uint32_t, uint32_t);

/* Samples only reject candidates. Only full equality with a successful earlier
 * row of THIS parse grants grammar/hint reuse. Nothing survives heap reset.
 * A witness also lets content dedup avoid comparing this same glossary twice. */
static int reuse_validated_glossary(
    const uint8_t* src, uint32_t end, uint32_t start,
    const TermRowMeta* rows, uint32_t row_count,
    TermRowMeta* meta, uint32_t* value_end, uint32_t* witness, uint32_t lookback
) {
    if (start >= end || (src[start] != '[' && src[start] != '{')) { return 0; }
    const uint32_t first = row_count > lookback ? row_count - lookback : 0u;
    for (uint32_t k = row_count; k > first;) {
        const TermRowMeta* prior = &rows[--k];
        const uint32_t n = prior->glossary_length;
        const uint32_t p = prior->glossary_start;
        if (n == 0u || n > end - start || src[start] != src[p]) { continue; }
        if (n >= 8u) {
            uint64_t tail_a;
            uint64_t tail_b;
            __builtin_memcpy(&tail_a, src + start + n - 8u, sizeof(tail_a));
            __builtin_memcpy(&tail_b, src + p + n - 8u, sizeof(tail_b));
            if (tail_a != tail_b) { continue; }
            if (k + 1u < row_count && src[start + (n >> 1u)] != src[p + (n >> 1u)]) { continue; }
        }
        if (!content_bytes_equal_between(src, start, src, p, n >= 8u ? n - 8u : n)) { continue; }
        meta->glossary_may_contain_media = prior->glossary_may_contain_media;
        meta->glossary_requires_normalization = prior->glossary_requires_normalization;
        meta->glossary_requires_text_normalization = prior->glossary_requires_text_normalization;
        *value_end = start + n;
        *witness = k;
        return 1;
    }
    return 0;
}

static __attribute__((always_inline)) inline int next_format3_field(const uint8_t* src, uint32_t len, uint32_t* position) {
    uint32_t i = *position;
    if (__builtin_expect(i + 1u < len && src[i] == ',' && src[i + 1u] > 0x20u, 1)) {
        *position = i + 1u;
        return 1;
    }
    if (i + 2u < len && src[i] == ',' && src[i + 1u] == ' ' && src[i + 2u] > 0x20u) {
        *position = i + 2u;
        return 1;
    }
    i = skip_ws(src, len, i);
    if (i >= len || src[i] != ',') { return 0; }
    i = skip_ws(src, len, i + 1u);
    if (i >= len) { return 0; }
    *position = i;
    return 1;
}

/* Recognize one compact structured-content list. A change in key order, list
 * structure or styling returns control to the general JSON parser with its
 * cursor and hints intact. Only leaf text varies; it uses the JSON string
 * validator, including for escapes. */
static __attribute__((always_inline)) inline int consume_glossary_literal(
    const uint8_t* src, uint32_t len, uint32_t* pos, const char* literal, uint32_t size
) {
    const uint32_t start = *pos;
    if (size > len - start) { return 0; }
    if (size <= 16u) {
        if (!short_bytes_equal(src + start, (const uint8_t*)literal, size)) { return 0; }
    } else if (size <= 24u) {
        uint64_t a0, b0, a1, b1, a2, b2;
        __builtin_memcpy(&a0, src + start, sizeof(a0));
        __builtin_memcpy(&b0, literal, sizeof(b0));
        __builtin_memcpy(&a1, src + start + 8u, sizeof(a1));
        __builtin_memcpy(&b1, literal + 8u, sizeof(b1));
        __builtin_memcpy(&a2, src + start + size - 8u, sizeof(a2));
        __builtin_memcpy(&b2, literal + size - 8u, sizeof(b2));
        if (((a0 ^ b0) | (a1 ^ b1) | (a2 ^ b2)) != 0u) { return 0; }
    } else if (size <= 32u) {
        uint64_t a0, b0, a1, b1, a2, b2, a3, b3;
        __builtin_memcpy(&a0, src + start, sizeof(a0));
        __builtin_memcpy(&b0, literal, sizeof(b0));
        __builtin_memcpy(&a1, src + start + 8u, sizeof(a1));
        __builtin_memcpy(&b1, literal + 8u, sizeof(b1));
        __builtin_memcpy(&a2, src + start + 16u, sizeof(a2));
        __builtin_memcpy(&b2, literal + 16u, sizeof(b2));
        __builtin_memcpy(&a3, src + start + size - 8u, sizeof(a3));
        __builtin_memcpy(&b3, literal + size - 8u, sizeof(b3));
        if (((a0 ^ b0) | (a1 ^ b1) | (a2 ^ b2) | (a3 ^ b3)) != 0u) { return 0; }
    } else if (!content_bytes_equal_between(src, start, (const uint8_t*)literal, 0u, size)) {
        return 0;
    }
    *pos = start + size;
    return 1;
}

static int parse_compact_plain_string_array(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    uint32_t* media_hint
) {
    uint32_t p = start + 1u;
    uint32_t local_media = 0u;
    for (;;) {
        uint32_t s_end = 0u;
        if (!parse_string_span(src, len, p, &s_end)) { return 0; }
        const uint8_t first = src[p + 1u];
        if ((first == 'i' || first == '\\') && media_hint != 0 && *media_hint == 0u &&
            is_media_marker_at(src, s_end, p)) {
            local_media = 1u;
        }
        if (s_end < len && src[s_end] == ',') {
            if (s_end + 1u < len && src[s_end + 1u] == '"') {
                p = s_end + 1u;
                continue;
            }
            return 0;
        }
        if (s_end < len && src[s_end] == ']') {
            if (local_media != 0u && media_hint != 0) { *media_hint = 1u; }
            *out_end = s_end + 1u;
            return 1;
        }
        return 0;
    }
}

static inline int consume_compact_ul_suffix(
    const uint8_t* src, uint32_t len, uint32_t* pos_ptr, int media_hints
) {
    static const char circle_suffix[] =
        ",\"data\":{\"content\":\"glossary\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"circle\"},"
        "\"tag\":\"ul\"}";
    static const char data_open[] = ",\"data\":{\"content\":";
    static const char lang_style_open[] = "},\"lang\":\"en\",\"style\":{\"listStyleType\":";
    static const char ul_close[] = "},\"tag\":\"ul\"}";
    uint32_t pos = *pos_ptr;
    if (consume_glossary_literal(src, len, &pos, circle_suffix, sizeof(circle_suffix) - 1u)) {
        *pos_ptr = pos;
        return 1;
    }
    if (!consume_glossary_literal(src, len, &pos, data_open, sizeof(data_open) - 1u)) { return 0; }
    const uint32_t data_str = pos;
    if (!parse_string_span(src, len, data_str, &pos)) { return 0; }
    const uint8_t df = src[data_str + 1u];
    if (media_hints && (df == 'i' || df == '\\') && is_media_marker_at(src, pos, data_str)) { return 0; }
    if (!consume_glossary_literal(src, len, &pos, lang_style_open, sizeof(lang_style_open) - 1u)) { return 0; }
    const uint32_t style_str = pos;
    if (!parse_string_span(src, len, style_str, &pos)) { return 0; }
    const uint8_t sf = src[style_str + 1u];
    if (media_hints && (sf == 'i' || sf == '\\') && is_media_marker_at(src, pos, style_str)) { return 0; }
    if (!consume_glossary_literal(src, len, &pos, ul_close, sizeof(ul_close) - 1u)) { return 0; }
    *pos_ptr = pos;
    return 1;
}

static int parse_compact_forms_table(
    const uint8_t* src, uint32_t len, uint32_t pos, uint32_t* out_end, int media_hints
) {
    static const char row_open[] = "{\"content\":[";
    static const char cell_open[] = "{\"content\":";
    static const char row_close[] = "],\"tag\":\"tr\"}";
    static const char table_close[] =
        "],\"data\":{\"content\":\"formsTable\"},\"tag\":\"table\"},\"type\":\"structured-content\"}]";
    for (;;) {
        if (!consume_glossary_literal(src, len, &pos, row_open, sizeof(row_open) - 1u)) { return 0; }
        for (;;) {
            if (!consume_glossary_literal(src, len, &pos, cell_open, sizeof(cell_open) - 1u)) { return 0; }
            const uint32_t text = pos;
            if (!parse_string_span(src, len, text, &pos)) { return 0; }
            const uint8_t tf = src[text + 1u];
            if (media_hints && (tf == 'i' || tf == '\\') && is_media_marker_at(src, pos, text)) { return 0; }
            if (pos >= len || src[pos] != ',') { return 0; }
            ++pos;
            if (pos < len && src[pos] == '"' && pos + 1u < len && src[pos + 1u] == 's') {
                const uint32_t cell_end = compact_table_cell_fields_end(src, len, pos);
                if (cell_end == 0u || cell_end >= len || src[cell_end] != '}') { return 0; }
                pos = cell_end + 1u;
            } else {
                static const char tag_prefix[] = "\"tag\":\"t";
                if (!consume_glossary_literal(src, len, &pos, tag_prefix, sizeof(tag_prefix) - 1u) ||
                    len - pos < 3u || (src[pos] != 'h' && src[pos] != 'd') ||
                    src[pos + 1u] != '"' || src[pos + 2u] != '}') {
                    return 0;
                }
                pos += 3u;
            }
            if (pos >= len) { return 0; }
            if (src[pos] == ',') {
                ++pos;
                continue;
            }
            break;
        }
        if (!consume_glossary_literal(src, len, &pos, row_close, sizeof(row_close) - 1u)) { return 0; }
        if (pos >= len) { return 0; }
        if (src[pos] == ',') {
            ++pos;
            continue;
        }
        break;
    }
    if (!consume_glossary_literal(src, len, &pos, table_close, sizeof(table_close) - 1u)) { return 0; }
    *out_end = pos;
    return 1;
}

static int parse_compact_glossary_list(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end, int media_hints
) {
    static const char opening[] = "[{\"content\":{\"content\":";
    static const char leaf_open[] = "{\"content\":";
    static const char leaf_close[] = ",\"tag\":\"li\"}";
    static const char outer_close[] = ",\"type\":\"structured-content\"}]";
    uint32_t pos = start;
    if (!consume_glossary_literal(src, len, &pos, opening, sizeof(opening) - 1u)) { return 0; }
    const int multiple = pos < len && src[pos] == '[';
    if (multiple) {
        ++pos;
        if (len - pos >= 12u && src[pos + 11u] == '[') {
            return parse_compact_forms_table(src, len, pos, out_end, media_hints);
        }
    }
    for (;;) {
        if (!consume_glossary_literal(src, len, &pos, leaf_open, sizeof(leaf_open) - 1u)) { return 0; }
        const uint32_t text = pos;
        if (!parse_string_span(src, len, text, &pos)) { return 0; }
        const uint8_t leaf_first = src[text + 1u];
        if (media_hints && (leaf_first == 'i' || leaf_first == '\\') && is_media_marker_at(src, pos, text)) { return 0; }
        if (!consume_glossary_literal(src, len, &pos, leaf_close, sizeof(leaf_close) - 1u)) { return 0; }
        if (!multiple) { break; }
        if (pos >= len) { return 0; }
        const uint8_t delimiter = src[pos++];
        if (delimiter == ']') { break; }
        if (delimiter != ',') { return 0; }
    }
    if (!consume_compact_ul_suffix(src, len, &pos, media_hints)) { return 0; }
    if (!consume_glossary_literal(src, len, &pos, outer_close, sizeof(outer_close) - 1u)) { return 0; }
    *out_end = pos;
    return 1;
}

/* Recognize the existing exact plain-text circle-list ul shape independently
 * so it can be consumed as the first child of a structured glossary array. */
static CompactGlossaryUlResult parse_compact_glossary_ul(
    const uint8_t* src, uint32_t len, uint32_t start,
    uint32_t* out_next, int media_hints
) {
    static const char opening[] = "{\"content\":";
    static const char leaf_open[] = "{\"content\":";
    static const char leaf_close[] = ",\"tag\":\"li\"}";
    uint32_t pos = start;
    if (!consume_glossary_literal(src, len, &pos, opening, sizeof(opening) - 1u)) { return COMPACT_GLOSSARY_UL_NO_MATCH; }
    const int multiple = pos < len && src[pos] == '[';
    if (multiple) { ++pos; }
    for (;;) {
        if (!consume_glossary_literal(src, len, &pos, leaf_open, sizeof(leaf_open) - 1u)) { return COMPACT_GLOSSARY_UL_NO_MATCH; }
        const uint32_t text = pos;
        if (!parse_string_span(src, len, text, &pos)) { return COMPACT_GLOSSARY_UL_NO_MATCH; }
        // Defer image-marker leaves to the general scanner so it preserves the
        // same media hint used by the existing full-glossary fast path.
        const uint8_t leaf_first = src[text + 1u];
        if (media_hints && (leaf_first == 'i' || leaf_first == '\\') && is_media_marker_at(src, pos, text)) { return COMPACT_GLOSSARY_UL_NO_MATCH; }
        if (!consume_glossary_literal(src, len, &pos, leaf_close, sizeof(leaf_close) - 1u)) { return COMPACT_GLOSSARY_UL_NO_MATCH; }
        if (!multiple) { break; }
        if (pos >= len) { return COMPACT_GLOSSARY_UL_NO_MATCH; }
        const uint8_t delimiter = src[pos++];
        if (delimiter == ']') { break; }
        if (delimiter != ',') { return COMPACT_GLOSSARY_UL_NO_MATCH; }
    }
    const uint32_t content_end = pos;
    if (!consume_compact_ul_suffix(src, len, &pos, media_hints)) {
        *out_next = content_end;
        return COMPACT_GLOSSARY_UL_CONTENT_PREFIX;
    }
    *out_next = pos;
    return COMPACT_GLOSSARY_UL_COMPLETE_OBJECT;
}

/* Once the exact opening has established the containing object, consume
 * each string once. On a different field or value the general parser resumes
 * at the last validated boundary, including when a string is unusually long. */
static CompactReferenceResult parse_compact_glossary_reference_sibling(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end, uint32_t* media_hint
) {
    static const char opening[] = ",{\"content\":{\"content\":[";
    static const char link[] = ",{\"content\":";
    static const char href[] = ",\"href\":";
    static const char gloss[] = ",\"lang\":\"ja\",\"tag\":\"a\"},{\"content\":";
    static const char closing[] =
        ",\"data\":{\"content\":\"refGlosses\"},\"style\":{\"fontSize\":\"65%\",\"verticalAlign\":\"middle\"},"
        "\"tag\":\"span\"}],\"tag\":\"li\"},\"data\":{\"content\":\"references\"},\"lang\":\"en\","
        "\"style\":{\"listStyleType\":\"'➡️ '\"},\"tag\":\"ul\"}";
    static const char short_closing[] =
        ",\"lang\":\"ja\",\"tag\":\"a\"}],\"tag\":\"li\"},\"data\":{\"content\":\"references\"},\"lang\":\"en\","
        "\"style\":{\"listStyleType\":\"'➡️ '\"},\"tag\":\"ul\"}";
    uint32_t pos = start;
    if (!consume_glossary_literal(src, len, &pos, opening, sizeof(opening) - 1u)) {
        return COMPACT_REFERENCE_MISS;
    }
    static const struct { const char* bytes; uint32_t length; } after_string[] = {
        {link, sizeof(link) - 1u},
        {href, sizeof(href) - 1u},
        {gloss, sizeof(gloss) - 1u},
        {closing, sizeof(closing) - 1u},
    };
    for (uint32_t field = 0u; field < 4u; ++field) {
        if (pos >= len || src[pos] != '"') {
            *out_end = pos;
            return field == 0u ? COMPACT_REFERENCE_FIRST_LABEL : COMPACT_REFERENCE_VALUE;
        }
        const uint32_t token = pos;
        if (!parse_string_span(src, len, token, &pos)) { return COMPACT_REFERENCE_INVALID; }
        const uint8_t first = src[token + 1u];
        if (media_hint != 0 && *media_hint == 0u && (first == 'i' || first == '\\') &&
            is_media_marker_at(src, pos, token)) {
            *media_hint = 1u;
        }
        if (!consume_glossary_literal(src, len, &pos, after_string[field].bytes, after_string[field].length)) {
            if (field == 2u && consume_glossary_literal(src, len, &pos, short_closing, sizeof(short_closing) - 1u)) {
                *out_end = pos;
                return COMPACT_REFERENCE_COMPLETE;
            }
            *out_end = pos;
            return field == 0u ? COMPACT_REFERENCE_AFTER_LABEL : COMPACT_REFERENCE_AFTER_VALUE;
        }
    }
    *out_end = pos;
    return COMPACT_REFERENCE_COMPLETE;
}

/* Strict source validation has exactly eight fields with known token types.
 * Keep its grammar explicit instead of dispatching each field twice through
 * the permissive row parser and set_field. Every metadata word is assigned
 * before success; failed rows are never published. */
static inline int scan_fast_int32_token(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_end,
    int32_t* out_value,
    int* out_is_int32
) {
    if (start >= len) { return 0; }
    uint32_t i = start;
    const uint8_t first = src[i];
    if (first == '0') {
        const uint32_t next = i + 1u;
        if (next < len && (src[next] == ',' || src[next] == ']' || src[next] == '}' || is_ws(src[next]))) {
            *out_end = next;
            if (out_value != 0) { *out_value = 0; }
            if (out_is_int32 != 0) { *out_is_int32 = 1; }
            return 1;
        }
    } else if (first >= '1' && first <= '9') {
        uint32_t value = (uint32_t)(first - '0');
        ++i;
        uint32_t digits = 1u;
        while (digits <= 5u && len - i >= 4u) {
            uint32_t w;
            __builtin_memcpy(&w, src + i, 4u);
            if ((((w - 0x30303030u) | (0x39393939u - w)) & 0x80808080u) != 0u) { break; }
            const uint32_t d = w - 0x30303030u;
            const uint32_t t = ((d & 0x00ff00ffu) * 10u) + ((d >> 8u) & 0x00ff00ffu);
            const uint32_t val4 = (t & 0xffffu) * 100u + (t >> 16u);
            value = value * 10000u + val4;
            digits += 4u;
            i += 4u;
        }
        while (i < len) {
            const uint8_t c = src[i];
            if (c >= '0' && c <= '9') {
                if (digits >= 9u) { break; }
                value = value * 10u + (uint32_t)(c - '0');
                ++digits;
                ++i;
                continue;
            }
            if (c == ',' || c == ']' || c == '}' || is_ws(c)) {
                *out_end = i;
                if (out_value != 0) { *out_value = (int32_t)value; }
                if (out_is_int32 != 0) { *out_is_int32 = 1; }
                return 1;
            }
            break;
        }
    } else if (first == '-' && i + 1u < len && src[i + 1u] >= '1' && src[i + 1u] <= '9') {
        ++i;
        uint32_t value = (uint32_t)(src[i] - '0');
        ++i;
        uint32_t digits = 1u;
        while (i < len) {
            const uint8_t c = src[i];
            if (c >= '0' && c <= '9') {
                if (digits >= 9u) { break; }
                value = value * 10u + (uint32_t)(c - '0');
                ++digits;
                ++i;
                continue;
            }
            if (c == ',' || c == ']' || c == '}' || is_ws(c)) {
                *out_end = i;
                if (out_value != 0) { *out_value = -(int32_t)value; }
                if (out_is_int32 != 0) { *out_is_int32 = 1; }
                return 1;
            }
            break;
        }
    }
    if (!scan_scalar_span(src, len, start, out_end) || !is_valid_json_number(src, start, *out_end)) {
        return 0;
    }
    if (out_is_int32 != 0) { *out_is_int32 = 0; }
    return 1;
}

// A distinct success code lets the fused caller reuse already decoded numbers.
#define FORMAT3_REUSED_TAIL 2

static inline __attribute__((always_inline)) int parse_and_copy_compact_plain_string_array(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    uint32_t* media_hint, uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
);
static int parse_and_encode_compact_glossary_list(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint, uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
);
static int parse_and_encode_spaced_sc_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint, uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
);
static __attribute__((noinline)) int parse_and_encode_inflection_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static int parse_and_encode_wty_sc_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static __attribute__((noinline)) int try_parse_and_encode_wty_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static __attribute__((noinline)) uint32_t try_encode_wty_sc_glossary_row(
    const uint8_t* glossary_src, uint32_t glossary_len, uint8_t* dst,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static __attribute__((noinline)) uint32_t try_encode_inflection_glossary_row(
    const uint8_t* glossary_src, uint32_t glossary_len, uint8_t* dst,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static __attribute__((noinline)) void extract_unescaped_expression_slice(
    const uint8_t* src, const TermRowMeta* meta, const uint8_t** out_ptr, uint32_t* out_len
) {
    *out_ptr = 0;
    *out_len = 0u;
    if (meta == 0 || meta->expression_length < 4u) { return; }
    const uint32_t es = meta->expression_start;
    const uint32_t el = meta->expression_length;
    if (src[es] != '"' || src[es + el - 1u] != '"') { return; }
    const uint8_t* const body = src + es + 1u;
    const uint32_t body_len = el - 2u;
    for (uint32_t k = 0u; k < body_len; ++k) {
        if (body[k] == '\\' || body[k] < 0x20u) { return; }
    }
    *out_ptr = body;
    *out_len = body_len;
}
static __attribute__((noinline)) int row_expressions_equal(const uint8_t* src, const TermRowMeta* a, const TermRowMeta* b) {
    const uint32_t len = a->expression_length;
    if (len != b->expression_length) { return 0; }
    const uint8_t* const pa = src + a->expression_start;
    const uint8_t* const pb = src + b->expression_start;
    for (uint32_t k = 0u; k < len; ++k) {
        if (pa[k] != pb[k]) { return 0; }
    }
    return 1;
}
static __attribute__((noinline)) uint8_t mbr6_gloss_marker(const uint8_t* out, uint32_t row_start, uint32_t row_len) {
    if (row_len < 8u) { return 0u; }
    uint32_t p = row_start + 4u;
    const uint32_t end = row_start + row_len;
    uint32_t nuls = 0u;
    while (p < end && nuls < 3u) {
        if (out[p++] == 0u) { ++nuls; }
    }
    return (nuls == 3u && p < end) ? out[p] : 0u;
}
static inline int is_expr_relative_marker(uint8_t marker) {
    return marker == 0x0Cu || marker == 0x0Eu;
}
static __attribute__((noinline)) uint8_t mbr6_expr_relative_marker(const uint8_t* out, uint32_t row_start, uint32_t row_len) {
    const uint8_t marker = mbr6_gloss_marker(out, row_start, row_len);
    return is_expr_relative_marker(marker) ? marker : 0u;
}
static __attribute__((noinline)) int can_dedup_mbr6_candidate(
    const uint8_t* src,
    const TermRowMeta* cur_row,
    const TermRowMeta* cand_row,
    const uint8_t* out,
    uint32_t cand_start,
    uint32_t cand_len
) {
    const uint8_t marker = mbr6_gloss_marker(out, cand_start, cand_len);
    if (marker == 0x0Cu && cand_len < 64u) { return 0; }
    if (is_expr_relative_marker(marker)) { return row_expressions_equal(src, cur_row, cand_row); }
    return 1;
}
static int parse_and_encode_content_first_sc_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint, uint32_t* norm_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
);

/* The last group overlaps a previous comparison when the length is
 * not a multiple of 64. Never read outside either tail. */
static inline __attribute__((always_inline)) int equal_variant_tail(
    const uint8_t* a, const uint8_t* b, uint32_t size
) {
#if defined(__wasm_simd128__)
    if (size >= 64u) {
        const uint32_t last = size - 64u;
        uint32_t off = last;
        for (;;) {
            const v128_t d0 = wasm_v128_xor(wasm_v128_load(a + off), wasm_v128_load(b + off));
            const v128_t d1 = wasm_v128_xor(wasm_v128_load(a + off + 16u), wasm_v128_load(b + off + 16u));
            const v128_t d2 = wasm_v128_xor(wasm_v128_load(a + off + 32u), wasm_v128_load(b + off + 32u));
            const v128_t d3 = wasm_v128_xor(wasm_v128_load(a + off + 48u), wasm_v128_load(b + off + 48u));
            if (wasm_v128_any_true(wasm_v128_or(wasm_v128_or(d0, d1), wasm_v128_or(d2, d3)))) { return 0; }
            if (off == 0u) { return 1; }
            off = off >= 64u ? off - 64u : 0u;
        }
    }
#endif
    return content_bytes_equal_between(a, 0u, b, 0u, size);
}

// Reuse only the exact bytes from definition tags through the closing
// bracket. The previous row may be in an earlier bank. Rebase every span.
static inline __attribute__((always_inline)) uint32_t reuse_format3_tail(
    const uint8_t* src, uint32_t len, uint32_t i, const TermRowMeta* prev, TermRowMeta* meta
) {
    const uint32_t start = prev->definition_tags_start;
    const uint32_t close = prev->term_tags_start + prev->term_tags_length;
    const uint32_t size = close - start + 1u;
    if (src[close] == ']' && size <= len - i &&
        equal_variant_tail(src + i, src + start, size)) {
        const uint32_t delta = i - start;
        meta->definition_tags_start = i;
        meta->definition_tags_length = prev->definition_tags_length;
        meta->rules_start = prev->rules_start + delta;
        meta->rules_length = prev->rules_length;
        meta->score_start = prev->score_start + delta;
        meta->glossary_start = prev->glossary_start + delta;
        meta->glossary_length = prev->glossary_length;
        meta->sequence_start = prev->sequence_start == 0xffffffffu ? 0xffffffffu : prev->sequence_start + delta;
        meta->term_tags_start = prev->term_tags_start + delta;
        meta->term_tags_length = prev->term_tags_length;
        meta->glossary_may_contain_media = prev->glossary_may_contain_media;
        meta->glossary_requires_normalization = prev->glossary_requires_normalization;
        meta->glossary_requires_text_normalization = prev->glossary_requires_text_normalization;
        return i + size;
    }
    return 0u;
}

#if defined(__wasm_simd128__) && RECENT_CONTENT_DEDUP_WINDOW > 0
// Five complete UTF-8 triples per vector. E1..EC followed by two 80..BF
// bytes is always a scalar, never a JSON escape or delimiter. A space
// between scalars starts a new vector. Unsupported input or a partial
// triple goes back to the ordinary parser without consuming the key.
static inline __attribute__((always_inline)) uint32_t variant_key_end(
    const uint8_t* src, uint32_t len, uint32_t start
) {
    if (start >= len || src[start] != '"') { return 0u; }
    const v128_t base = wasm_u8x16_make(
        0xe1, 128, 128, 0xe1, 128, 128, 0xe1, 128, 128, 0xe1, 128, 128, 0xe1, 128, 128, 0);
    const v128_t limit = wasm_u8x16_make(
        11, 63, 63, 11, 63, 63, 11, 63, 63, 11, 63, 63, 11, 63, 63, 0);
    uint32_t i = start + 1u;
    while (len - i >= 16u) {
        const v128_t delta = wasm_i8x16_sub(wasm_v128_load(src + i), base);
        const uint32_t mask = wasm_i8x16_bitmask(wasm_u8x16_gt(delta, limit)) & 0x7fffu;
        if (mask == 0u) { i += 15u; continue; }
        const uint32_t n = (uint32_t)__builtin_ctz(mask);
        if (n % 3u != 0u) { return 0u; }
        i += n;
        const uint8_t b = src[i];
        if (b == '"') { return i + 1u; }
        if (b >= 0x20u && b < 0x7fu && b != '\\') {
            ++i;
            while (i < len) {
                const uint8_t c = src[i];
                if (c < 0x20u || c >= 0x7fu || c == '\\') { break; }
                if (c == '"') { return i + 1u; }
                ++i;
            }
            continue;
        }
        return 0u;
    }
    return 0u;
}

static inline __attribute__((always_inline)) uint32_t parse_adjacent_variant(
    const uint8_t* src, uint32_t len, uint32_t start, TermRowMeta* meta
) {
    if (start >= len || src[start] != '[') { return 0u; }
    const uint32_t expression = start + 1u;
    const uint32_t expression_end = variant_key_end(src, len, expression);
    if (!expression_end || expression_end >= len || src[expression_end] != ',') { return 0u; }
    uint32_t reading = expression_end + 1u;
    if (reading < len && src[reading] == ' ') { ++reading; }
    const uint32_t reading_end = variant_key_end(src, len, reading);
    if (!reading_end || reading_end >= len || src[reading_end] != ',') { return 0u; }
    uint32_t tail = reading_end + 1u;
    if (tail < len && src[tail] == ' ') { ++tail; }
    const uint32_t next = reuse_format3_tail(src, len, tail, meta - 1, meta);
    if (next == 0u) { return 0u; }
    meta->expression_start = expression;
    meta->expression_length = expression_end - expression;
    meta->reading_start = reading;
    meta->reading_length = reading_end - reading;
    return next;
}
#endif

static int parse_format3_row(
    const uint8_t* src,
    uint32_t len,
    uint32_t row_start,
    TermRowMeta* meta,
    int media_hints,
    uint32_t* out_next,
    const TermRowMeta* prior_rows,
    uint32_t prior_count,
    uint32_t* glossary_witness,
    uint32_t glossary_lookback,
    uint32_t* key_escape_mask,
    uint32_t* score_token_end,
    uint32_t* sequence_token_end,
    int32_t* score_fast_value,
    int* score_fast_valid,
    int32_t* sequence_fast_value,
    int* sequence_fast_valid,
    uint8_t* pre_out,
    uint32_t pre_out_cursor,
    uint32_t pre_out_capacity,
    uint32_t* out_pre_gloss_off,
    uint32_t* out_pre_gloss_len
) {
    const int media_hints_enabled = (media_hints & 1) != 0;
    const int prev_row_expr_relative = (media_hints & 2) != 0;
    if (out_pre_gloss_off != 0) { *out_pre_gloss_off = 0u; }
    if (out_pre_gloss_len != 0) { *out_pre_gloss_len = 0u; }
    if (row_start >= len || src[row_start] != '[') { return 0; }
    uint32_t i = skip_ws(src, len, row_start + 1u);
    uint32_t end = 0u;
    uint32_t expression_escaped = 0u;
    uint32_t expression_non_ascii = 0u;
    uint32_t reading_escaped = 0u;
    uint32_t reading_non_ascii = 0u;
    uint32_t reading_known_equal = 0u;

    if (!parse_string_span_with_flags(src, len, i, &end, &expression_escaped, &expression_non_ascii)) { return 0; }
    meta->expression_start = i;
    meta->expression_length = end - i;
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (i + 1u < len && src[i] == '"' && src[i + 1u] == '"') {
        end = i + 2u;
        reading_known_equal = 1u;
    } else if (
        meta->expression_length <= len - i &&
        short_bytes_equal(src + i, src + meta->expression_start, meta->expression_length)
    ) {
        end = i + meta->expression_length;
        reading_escaped = expression_escaped;
        reading_non_ascii = expression_non_ascii;
        reading_known_equal = 1u;
    } else if (!parse_string_span_with_flags(src, len, i, &end, &reading_escaped, &reading_non_ascii)) {
        return 0;
    }
    meta->reading_start = i;
    meta->reading_length = end - i;
    if (key_escape_mask != 0) {
        *key_escape_mask = expression_escaped | (reading_escaped << 1u) | (expression_non_ascii << 2u) | (reading_non_ascii << 3u) | (reading_known_equal << 4u);
    }
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (prior_count > 0u) {
        const TermRowMeta* prev = &prior_rows[prior_count - 1u];
        // Variant runs can differ only in their first two strings. Require
        // an exact match through the closing bracket of a validated row,
        // bounded by this bank even if the previous row was in another bank.
        if (glossary_witness != 0 && prev->glossary_length >= VALIDATED_GLOSSARY_REUSE_MIN_PREVIOUS_BYTES &&
            (!prev_row_expr_relative || row_expressions_equal(src, meta, prev))) {
            const uint32_t next = reuse_format3_tail(src, len, i, prev, meta);
            if (next != 0u) {
                *glossary_witness = prior_count - 1u;
                *out_next = next;
                return FORMAT3_REUSED_TAIL;
            }
        }
        const uint32_t prev_len = prev->definition_tags_length;
        if (prev_len <= 16u && prev_len <= len - i &&
            short_bytes_equal(src + i, src + prev->definition_tags_start, prev_len)) {
            end = i + prev_len;
        } else if (src[i] == 'n') {
            if (len - i < 4u || !is_null_token(src, i, 4u)) { return 0; }
            end = i + 4u;
        } else if (!parse_string_span(src, len, i, &end)) {
            return 0;
        }
    } else if (src[i] == 'n') {
        if (len - i < 4u || !is_null_token(src, i, 4u)) { return 0; }
        end = i + 4u;
    } else if (!parse_string_span(src, len, i, &end)) {
        return 0;
    }
    meta->definition_tags_start = i;
    meta->definition_tags_length = end - i;
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (src[i] == '"' && i + 1u < len && src[i + 1u] == '"') {
        end = i + 2u;
    } else if (!parse_string_span(src, len, i, &end)) { return 0; }
    meta->rules_start = i;
    meta->rules_length = end - i;
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (!scan_fast_int32_token(src, len, i, &end, score_fast_value, score_fast_valid)) { return 0; }
    meta->score_start = i;
    if (score_token_end != 0) { *score_token_end = end; }
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (src[i] != '[') { return 0; }
    meta->glossary_may_contain_media = 0u;
    meta->glossary_requires_normalization = 0u;
    meta->glossary_requires_text_normalization = 0u;
    const uint8_t glossary_second = i + 1u < len ? src[i + 1u] : 0u;
    int glossary_parsed = 0;
    if (glossary_witness != 0 && reuse_validated_glossary(
        src, len, i, prior_rows, prior_count, meta, &end, glossary_witness, glossary_lookback
    )) {
        glossary_parsed = 1;
    }
    if (!glossary_parsed && pre_out != 0 && out_pre_gloss_off != 0 && out_pre_gloss_len != 0) {
        const uint32_t rules_out_len = (meta->rules_length > 0u && !is_null_token(src, meta->rules_start, meta->rules_length)) ? meta->rules_length : 2u;
        const uint32_t def_out_len = (meta->definition_tags_length > 0u && !is_null_token(src, meta->definition_tags_start, meta->definition_tags_length)) ? meta->definition_tags_length : 2u;
        const uint32_t assumed_hdr = 4u + rules_out_len + 1u + def_out_len + 1u + 2u + 1u;
        if (assumed_hdr < pre_out_capacity && pre_out_cursor < pre_out_capacity - assumed_hdr) {
            const uint32_t target_off = pre_out_cursor + assumed_hdr;
            const uint32_t target_cap = pre_out_capacity - target_off;
            if (target_cap >= 64u) {
                uint32_t pre_len = 0u;
                if (glossary_second == '"') {
                    if (parse_and_copy_compact_plain_string_array(
                        src, len, i, &end, media_hints_enabled ? &meta->glossary_may_contain_media : 0,
                        pre_out + target_off, target_cap, &pre_len
                    )) {
                        *out_pre_gloss_off = target_off;
                        *out_pre_gloss_len = pre_len;
                        glossary_parsed = 1;
                    }
                } else if (glossary_second == '{' && len - i >= 64u) {
                    uint32_t lp = i;
                    if (src[i + 2u] == '"' && src[i + 3u] == 'c' &&
                        consume_glossary_literal(src, len, &lp, "[{\"content\":", 12u) &&
                        (src[i + 12u] == '{' || src[i + 12u] == '[')) {
                        if (src[i + 12u] == '{' && parse_and_encode_compact_glossary_list(
                            src, len, i, &end, media_hints_enabled,
                            media_hints_enabled ? &meta->glossary_may_contain_media : 0,
                            pre_out + target_off, target_cap, &pre_len
                        )) {
                            *out_pre_gloss_off = target_off;
                            *out_pre_gloss_len = end - i >= 64u ? pre_len : 0u;
                            glossary_parsed = 1;
                        } else if (parse_and_encode_content_first_sc_glossary(
                            src, len, i, &end, media_hints_enabled,
                            media_hints_enabled ? &meta->glossary_may_contain_media : 0,
                            &meta->glossary_requires_normalization,
                            pre_out + target_off, target_cap, &pre_len
                        )) {
                            *out_pre_gloss_off = target_off;
                            *out_pre_gloss_len = end - i >= 64u ? pre_len : 0u;
                            glossary_parsed = 1;
                        }
                    } else if (src[i + 2u] == '"' && src[i + 3u] == 't' &&
                        consume_glossary_literal(src, len, &lp, "[{\"type\": \"structured-content\", \"content\": ", 43u)) {
                        if (parse_and_encode_spaced_sc_glossary(
                            src, len, i, &end, media_hints_enabled,
                            media_hints_enabled ? &meta->glossary_may_contain_media : 0,
                            pre_out + target_off, target_cap, &pre_len
                        )) {
                            meta->glossary_requires_normalization = 1u;
                            *out_pre_gloss_off = target_off;
                            *out_pre_gloss_len = end - i >= 64u ? pre_len : 0u;
                            glossary_parsed = 1;
                        }
                    }
                }
                if (!glossary_parsed && (
                    glossary_second == '[' ||
                    (glossary_second == '{' && len - i >= 30u && src[i + 2u] == '"' && src[i + 3u] == 't' && src[i + 9u] == '"')
                )) {
                    const uint8_t* expr_ptr = 0;
                    uint32_t expr_len = 0u;
                    if (!expression_escaped && meta->expression_length >= 4u) {
                        expr_ptr = src + meta->expression_start + 1u;
                        expr_len = meta->expression_length - 2u;
                    }
                    if (try_parse_and_encode_wty_glossary(
                        src, len, i, &end, media_hints_enabled,
                        media_hints_enabled ? &meta->glossary_may_contain_media : 0,
                        pre_out + target_off, target_cap, &pre_len,
                        expr_ptr, expr_len
                    )) {
                        *out_pre_gloss_off = target_off;
                        *out_pre_gloss_len = (pre_len > 0u && is_expr_relative_marker(pre_out[target_off])) ?
                            (pre_len | 0x80000000u) :
                            pre_len;
                        glossary_parsed = 1;
                    }
                }
            }
        }
    }
    if (!glossary_parsed &&
        !(glossary_second == '{' && parse_compact_glossary_list(src, len, i, &end, media_hints_enabled)) &&
        !(glossary_second == '"' && parse_compact_plain_string_array(
            src, len, i, &end, media_hints_enabled ? &meta->glossary_may_contain_media : 0
        )) &&
        !parse_value_span_with_glossary_hints(
            src, len, i, &end,
            media_hints_enabled ? &meta->glossary_may_contain_media : 0,
            &meta->glossary_requires_normalization,
            &meta->glossary_requires_text_normalization,
            1
        )) { return 0; }
    meta->glossary_start = i;
    meta->glossary_length = end - i;
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (src[i] == 'n' && len - i >= 4u && is_null_token(src, i, 4u) &&
        (i + 4u < len && (src[i + 4u] == ',' || src[i + 4u] == ']' || src[i + 4u] == '}' || is_ws(src[i + 4u])))) {
        end = i + 4u;
        meta->sequence_start = 0xffffffffu;
        if (sequence_fast_value != 0) { *sequence_fast_value = -1; }
        if (sequence_fast_valid != 0) { *sequence_fast_valid = 1; }
    } else {
        if (!scan_fast_int32_token(src, len, i, &end, sequence_fast_value, sequence_fast_valid)) { return 0; }
        meta->sequence_start = i;
        if (sequence_token_end != 0) { *sequence_token_end = end; }
    }
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (src[i] == '"' && i + 1u < len && src[i + 1u] == '"') {
        end = i + 2u;
    } else if (!parse_string_span(src, len, i, &end)) { return 0; }
    meta->term_tags_start = i;
    meta->term_tags_length = end - i;
    i = skip_ws(src, len, end);
    if (i >= len || src[i] != ']') { return 0; }
    *out_next = i + 1u;
    return 1;
}

static int parse_row_single_pass(
    const uint8_t* src,
    uint32_t len,
    uint32_t row_start,
    TermRowMeta* out_meta,
    int media_hints,
    uint32_t* out_next,
    const TermRowMeta* prior_rows,
    uint32_t prior_count,
    uint32_t* glossary_witness,
    uint32_t glossary_lookback,
    int validate_glossary_types,
    uint32_t* key_escape_mask,
    uint32_t* score_token_end,
    uint32_t* sequence_token_end,
    int32_t* score_fast_value,
    int* score_fast_valid,
    int32_t* sequence_fast_value,
    int* sequence_fast_valid,
    uint8_t* pre_out,
    uint32_t pre_out_cursor,
    uint32_t pre_out_capacity,
    uint32_t* out_pre_gloss_off,
    uint32_t* out_pre_gloss_len
) {
    if (score_fast_valid != 0) { *score_fast_valid = 0; }
    if (sequence_fast_valid != 0) { *sequence_fast_valid = 0; }
    if (out_pre_gloss_off != 0) { *out_pre_gloss_off = 0u; }
    if (out_pre_gloss_len != 0) { *out_pre_gloss_len = 0u; }
    if (validate_glossary_types) {
        return parse_format3_row(
            src, len, row_start, out_meta, media_hints, out_next,
            prior_rows, prior_count, glossary_witness, glossary_lookback, key_escape_mask,
            score_token_end, sequence_token_end,
            score_fast_value, score_fast_valid, sequence_fast_value, sequence_fast_valid,
            pre_out, pre_out_cursor, pre_out_capacity, out_pre_gloss_off, out_pre_gloss_len
        );
    }
    if (row_start >= len || src[row_start] != '[') { return 0; }
    clear_term_row_meta(out_meta);
    // Missing generic keys remain conservative; only validated literal keys
    // clear a bit. The fused caller consumes this mask before the next row.
    if (key_escape_mask != 0) { *key_escape_mask = 0x0fu; }

    uint32_t i = row_start + 1u;
    uint32_t field_index = 0u;
    while (i < len) {
        i = skip_ws(src, len, i);
        if (i >= len) { return 0; }
        if (src[i] == ']') {
            *out_next = i + 1u;
            return out_meta->expression_length > 0u && (!validate_glossary_types || field_index == 8u);
        }
        // Source validation is format 3-specific. Generic parser callers can
        // retain their existing permissive row/glossary contract.
        if (validate_glossary_types && field_index >= 8u) { return 0; }
        uint32_t value_end = 0u;
        if (key_escape_mask != 0 && field_index < 2u) {
            uint32_t has_escape = 0u;
            if (!parse_string_span_with_escape(src, len, i, &value_end, &has_escape)) { return 0; }
            if (has_escape == 0u) { *key_escape_mask &= ~(1u << field_index); }
        } else if (field_index == 4u || field_index == 6u) {
            if (!scan_scalar_span(src, len, i, &value_end)) { return 0; }
            if (field_index == 4u && score_token_end != 0) { *score_token_end = value_end; }
            if (field_index == 6u && sequence_token_end != 0) { *sequence_token_end = value_end; }
        } else if (field_index == 5u) {
            if (validate_glossary_types && src[i] != '[') { return 0; }
            uint32_t* media_hint = (media_hints & 1) ? &out_meta->glossary_may_contain_media : 0;
            if (
                !(glossary_witness != 0 && reuse_validated_glossary(
                    src, len, i, prior_rows, prior_count, out_meta, &value_end, glossary_witness, glossary_lookback
                )) &&
                !parse_value_span_with_glossary_hints(
                    src,
                    len,
                    i,
                    &value_end,
                    media_hint,
                    &out_meta->glossary_requires_normalization,
                    &out_meta->glossary_requires_text_normalization,
                    validate_glossary_types
                )) { return 0; }
        } else if (!parse_value_span(src, len, i, &value_end)) {
            return 0;
        }
        if (field_index < 8u) {
            if (!set_field(src, out_meta, field_index, i, value_end)) { return 0; }
        }
        ++field_index;
        i = skip_ws(src, len, value_end);
        if (i >= len) { return 0; }
        if (src[i] == ']') {
            *out_next = i + 1u;
            return out_meta->expression_length > 0u && (!validate_glossary_types || field_index == 8u);
        }
        if (src[i] != ',') { return 0; }
        i = skip_ws(src, len, i + 1u);
        if (i >= len || src[i] == ']') { return 0; }
    }
    return 0;
}

static int is_null_token(const uint8_t* src, uint32_t start, uint32_t length) {
    return length == 4u &&
        src[start] == 'n' &&
        src[start + 1u] == 'u' &&
        src[start + 2u] == 'l' &&
        src[start + 3u] == 'l';
}

static inline uint32_t rotl32(uint32_t value, uint32_t amount) {
    return (uint32_t)((value << amount) | (value >> (32u - amount)));
}

static inline uint32_t xxh32_round(uint32_t acc, uint32_t input) {
    acc += input * 2246822519u;
    acc = rotl32(acc, 13u);
    acc *= 2654435761u;
    return acc;
}

static uint32_t hash_content_xxh32(const uint8_t* src, uint32_t length, uint32_t seed) {
    const uint8_t* p = src;
    const uint8_t* const end = src + length;
    uint32_t h32;
    if (length >= 16u) {
        const uint8_t* const limit = end - 16u;
        uint32_t v1 = seed + 2654435761u + 2246822519u;
        uint32_t v2 = seed + 2246822519u;
        uint32_t v3 = seed;
        uint32_t v4 = seed - 2654435761u;
        while ((end - p) >= 32) {
            v1 = xxh32_round(v1, read_u32_le(p));
            v2 = xxh32_round(v2, read_u32_le(p + 4u));
            v3 = xxh32_round(v3, read_u32_le(p + 8u));
            v4 = xxh32_round(v4, read_u32_le(p + 12u));
            v1 = xxh32_round(v1, read_u32_le(p + 16u));
            v2 = xxh32_round(v2, read_u32_le(p + 20u));
            v3 = xxh32_round(v3, read_u32_le(p + 24u));
            v4 = xxh32_round(v4, read_u32_le(p + 28u));
            p += 32u;
        }
        while (p <= limit) {
            v1 = xxh32_round(v1, read_u32_le(p)); p += 4u;
            v2 = xxh32_round(v2, read_u32_le(p)); p += 4u;
            v3 = xxh32_round(v3, read_u32_le(p)); p += 4u;
            v4 = xxh32_round(v4, read_u32_le(p)); p += 4u;
        }
        h32 = rotl32(v1, 1u) + rotl32(v2, 7u) + rotl32(v3, 12u) + rotl32(v4, 18u);
    } else {
        h32 = seed + 374761393u;
    }
    h32 += length;
    while ((p + 4u) <= end) {
        h32 += read_u32_le(p) * 3266489917u;
        h32 = rotl32(h32, 17u) * 668265263u;
        p += 4u;
    }
    while (p < end) {
        h32 += ((uint32_t)(*p)) * 374761393u;
        h32 = rotl32(h32, 11u) * 2654435761u;
        ++p;
    }
    h32 ^= h32 >> 15u;
    h32 *= 2246822519u;
    h32 ^= h32 >> 13u;
    h32 *= 3266489917u;
    h32 ^= h32 >> 16u;
    return h32;
}

// Capture the persisted XXH32 while the encoded lookup section is still in
// the parser's private output arena. The writer reuses these two hashes.
__attribute__((visibility("default")))
uint32_t hash_term_lookup_index_section(uint32_t bytes_ptr, uint32_t length) {
    return hash_content_xxh32((const uint8_t*)(uintptr_t)bytes_ptr, length, FNV1A_OFFSET);
}

static inline __attribute__((always_inline)) uint32_t xxh32_finalize(uint32_t h32) {
    h32 ^= h32 >> 15u;
    h32 *= 2246822519u;
    h32 ^= h32 >> 13u;
    h32 *= 3266489917u;
    h32 ^= h32 >> 16u;
    return h32;
}

static inline __attribute__((always_inline)) uint32_t hash_short_xxh32_inline(const uint8_t* src, uint32_t length, uint32_t seed) {
    if (__builtin_expect(length < 16u, 1)) {
        uint32_t h32 = seed + 374761393u + length;
        const uint8_t* p = src;
        const uint8_t* const end = src + length;
        while (p + 4u <= end) {
            h32 += read_u32_le(p) * 3266489917u;
            h32 = rotl32(h32, 17u) * 668265263u;
            p += 4u;
        }
        while (p < end) {
            h32 += ((uint32_t)(*p)) * 374761393u;
            h32 = rotl32(h32, 11u) * 2654435761u;
            ++p;
        }
        return xxh32_finalize(h32);
    }
    return hash_content_xxh32(src, length, seed);
}

static void hash_content_xxh32_pair(const uint8_t* src, uint32_t length, uint32_t seed1, uint32_t seed2, uint32_t* out1, uint32_t* out2) {
    const uint8_t* p = src;
    const uint8_t* const end = src + length;
    uint32_t h1;
    uint32_t h2;
#if defined(__wasm_simd128__)
    // Keep persisted hashes identical. Larger SIMD inputs regress on Chromium.
    if (length >= 16u && length <= 512u) {
        const uint8_t* const limit = end - 16u;
        const v128_t prime1 = wasm_i32x4_splat((int32_t)2654435761u);
        const v128_t prime2 = wasm_i32x4_splat((int32_t)2246822519u);
        v128_t first = wasm_u32x4_make(seed1 + 2654435761u + 2246822519u, seed1 + 2246822519u, seed1, seed1 - 2654435761u);
        v128_t second = wasm_u32x4_make(seed2 + 2654435761u + 2246822519u, seed2 + 2246822519u, seed2, seed2 - 2654435761u);
        do {
            const v128_t input = wasm_i32x4_mul(wasm_v128_load(p), prime2);
            first = wasm_i32x4_add(first, input);
            second = wasm_i32x4_add(second, input);
            first = wasm_v128_or(wasm_i32x4_shl(first, 13), wasm_u32x4_shr(first, 19));
            second = wasm_v128_or(wasm_i32x4_shl(second, 13), wasm_u32x4_shr(second, 19));
            first = wasm_i32x4_mul(first, prime1);
            second = wasm_i32x4_mul(second, prime1);
            p += 16u;
        } while (p <= limit);
        h1 = rotl32(wasm_u32x4_extract_lane(first, 0), 1u) + rotl32(wasm_u32x4_extract_lane(first, 1), 7u) +
            rotl32(wasm_u32x4_extract_lane(first, 2), 12u) + rotl32(wasm_u32x4_extract_lane(first, 3), 18u);
        h2 = rotl32(wasm_u32x4_extract_lane(second, 0), 1u) + rotl32(wasm_u32x4_extract_lane(second, 1), 7u) +
            rotl32(wasm_u32x4_extract_lane(second, 2), 12u) + rotl32(wasm_u32x4_extract_lane(second, 3), 18u);
    } else
#endif
    if (length >= 16u) {
        const uint8_t* const limit = end - 16u;
        uint32_t a1 = seed1 + 2654435761u + 2246822519u;
        uint32_t b1 = seed1 + 2246822519u;
        uint32_t c1 = seed1;
        uint32_t d1 = seed1 - 2654435761u;
        uint32_t a2 = seed2 + 2654435761u + 2246822519u;
        uint32_t b2 = seed2 + 2246822519u;
        uint32_t c2 = seed2;
        uint32_t d2 = seed2 - 2654435761u;
        while ((end - p) >= 32) {
            uint64_t w0, w1, w2, w3;
            __builtin_memcpy(&w0, p, sizeof(w0));
            __builtin_memcpy(&w1, p + 8u, sizeof(w1));
            __builtin_memcpy(&w2, p + 16u, sizeof(w2));
            __builtin_memcpy(&w3, p + 24u, sizeof(w3));
            uint32_t m0 = (uint32_t)w0 * 2246822519u;
            uint32_t m1 = (uint32_t)(w0 >> 32u) * 2246822519u;
            uint32_t m2 = (uint32_t)w1 * 2246822519u;
            uint32_t m3 = (uint32_t)(w1 >> 32u) * 2246822519u;
            a1 = rotl32(a1 + m0, 13u) * 2654435761u;
            a2 = rotl32(a2 + m0, 13u) * 2654435761u;
            b1 = rotl32(b1 + m1, 13u) * 2654435761u;
            b2 = rotl32(b2 + m1, 13u) * 2654435761u;
            c1 = rotl32(c1 + m2, 13u) * 2654435761u;
            c2 = rotl32(c2 + m2, 13u) * 2654435761u;
            d1 = rotl32(d1 + m3, 13u) * 2654435761u;
            d2 = rotl32(d2 + m3, 13u) * 2654435761u;
            m0 = (uint32_t)w2 * 2246822519u;
            m1 = (uint32_t)(w2 >> 32u) * 2246822519u;
            m2 = (uint32_t)w3 * 2246822519u;
            m3 = (uint32_t)(w3 >> 32u) * 2246822519u;
            a1 = rotl32(a1 + m0, 13u) * 2654435761u;
            a2 = rotl32(a2 + m0, 13u) * 2654435761u;
            b1 = rotl32(b1 + m1, 13u) * 2654435761u;
            b2 = rotl32(b2 + m1, 13u) * 2654435761u;
            c1 = rotl32(c1 + m2, 13u) * 2654435761u;
            c2 = rotl32(c2 + m2, 13u) * 2654435761u;
            d1 = rotl32(d1 + m3, 13u) * 2654435761u;
            d2 = rotl32(d2 + m3, 13u) * 2654435761u;
            p += 32u;
        }
        while (p <= limit) {
            const uint32_t m0 = read_u32_le(p) * 2246822519u;
            const uint32_t m1 = read_u32_le(p + 4u) * 2246822519u;
            const uint32_t m2 = read_u32_le(p + 8u) * 2246822519u;
            const uint32_t m3 = read_u32_le(p + 12u) * 2246822519u;
            a1 = rotl32(a1 + m0, 13u) * 2654435761u;
            a2 = rotl32(a2 + m0, 13u) * 2654435761u;
            b1 = rotl32(b1 + m1, 13u) * 2654435761u;
            b2 = rotl32(b2 + m1, 13u) * 2654435761u;
            c1 = rotl32(c1 + m2, 13u) * 2654435761u;
            c2 = rotl32(c2 + m2, 13u) * 2654435761u;
            d1 = rotl32(d1 + m3, 13u) * 2654435761u;
            d2 = rotl32(d2 + m3, 13u) * 2654435761u;
            p += 16u;
        }
        h1 = rotl32(a1, 1u) + rotl32(b1, 7u) + rotl32(c1, 12u) + rotl32(d1, 18u);
        h2 = rotl32(a2, 1u) + rotl32(b2, 7u) + rotl32(c2, 12u) + rotl32(d2, 18u);
    } else {
        h1 = seed1 + 374761393u;
        h2 = seed2 + 374761393u;
    }
    h1 += length;
    h2 += length;
    while ((p + 4u) <= end) {
        const uint32_t value = read_u32_le(p);
        h1 += value * 3266489917u;
        h1 = rotl32(h1, 17u) * 668265263u;
        h2 += value * 3266489917u;
        h2 = rotl32(h2, 17u) * 668265263u;
        p += 4u;
    }
    while (p < end) {
        const uint32_t value = (uint32_t)(*p);
        h1 += value * 374761393u;
        h1 = rotl32(h1, 11u) * 2654435761u;
        h2 += value * 374761393u;
        h2 = rotl32(h2, 11u) * 2654435761u;
        ++p;
    }
    *out1 = xxh32_finalize(h1);
    *out2 = xxh32_finalize(h2);
}

static inline int write_content_byte(
    uint8_t* out,
    uint32_t out_capacity,
    uint32_t* cursor,
    uint8_t value
) {
    if (*cursor >= out_capacity) { return 0; }
    out[*cursor] = value;
    *cursor += 1u;
    return 1;
}

static inline int write_content_bytes(
    uint8_t* out,
    uint32_t out_capacity,
    uint32_t* cursor,
    const uint8_t* src,
    uint32_t length
) {
    const uint32_t start = *cursor;
    const uint32_t end = start + length;
    if (end < start || end > out_capacity) { return 0; }
    __builtin_memcpy(out + start, src, length);
    *cursor = end;
    return 1;
}

static int glossary_object_try_extract_text_value(
    const uint8_t* src,
    uint32_t src_len,
    uint32_t start,
    uint32_t end,
    uint32_t* out_text_start,
    uint32_t* out_text_length
) {
    if (start >= end || end > src_len || src[start] != '{') { return 0; }
    uint32_t i = skip_ws(src, end, start + 1u);
    int has_type_text = 0;
    int has_text_value = 0;
    uint32_t text_start = 0u;
    uint32_t text_length = 0u;
    while (i < end) {
        if (src[i] == '}') {
            if (!(has_type_text && has_text_value)) { return 0; }
            *out_text_start = text_start;
            *out_text_length = text_length;
            return 1;
        }
        uint32_t key_end = 0u;
        if (!parse_string_span(src, end, i, &key_end)) { return 0; }
        const int is_type = json_string_matches_ascii(src, i, key_end, "type", 4u);
        const int is_text = json_string_matches_ascii(src, i, key_end, "text", 4u);
        /* Schema-valid text objects contain only these keys. Reject other
         * shapes before walking large structured-content values again. */
        if (!is_type && !is_text) { return 0; }
        i = skip_ws(src, end, key_end);
        if (i >= end || src[i] != ':') { return 0; }
        i = skip_ws(src, end, i + 1u);
        uint32_t value_end = 0u;
        if (!parse_value_span(src, end, i, &value_end)) { return 0; }
        /* JSON.parse keeps the last occurrence, including a later value that
         * invalidates an earlier match. Never return before the object ends. */
        if (is_type) {
            has_type_text = json_string_matches_ascii(src, i, value_end, "text", 4u);
        } else {
            has_text_value = i < value_end && src[i] == '"';
            text_start = i;
            text_length = value_end - i;
        }
        i = skip_ws(src, end, value_end);
        if (i >= end) { return 0; }
        if (src[i] == ',') {
            i = skip_ws(src, end, i + 1u);
        } else if (src[i] != '}') {
            return 0;
        }
    }
    return 0;
}

static int glossary_text_object_try_extract_fast(
    const uint8_t* src,
    uint32_t src_len,
    uint32_t start,
    uint32_t limit,
    uint32_t* out_end,
    uint32_t* out_text_start,
    uint32_t* out_text_length
) {
    if (start >= limit || src[start] != '{') { return 0; }
    uint32_t i = skip_ws(src, src_len, start + 1u);
    int has_type_text = 0;
    int has_text_value = 0;
    uint32_t text_start = 0u;
    uint32_t text_length = 0u;
    uint32_t field_count = 0u;
    while (i < limit) {
        i = skip_ws(src, src_len, i);
        if (i >= limit) { return 0; }
        if (src[i] == '}') {
            if (field_count != 2u || !has_type_text || !has_text_value) { return 0; }
            *out_end = i + 1u;
            *out_text_start = text_start;
            *out_text_length = text_length;
            return 1;
        }
        if (field_count >= 2u || src[i] != '"') { return 0; }
        uint32_t key_end = 0u;
        if (!parse_string_span(src, src_len, i, &key_end)) { return 0; }
        const uint32_t key_start = i;
        const int is_type = json_string_matches_ascii(src, key_start, key_end, "type", 4u);
        const int is_text = json_string_matches_ascii(src, key_start, key_end, "text", 4u);
        if (!is_type && !is_text) { return 0; }
        i = skip_ws(src, src_len, key_end);
        if (i >= limit || src[i] != ':') { return 0; }
        i = skip_ws(src, src_len, i + 1u);
        uint32_t value_end = 0u;
        if (!parse_value_span(src, src_len, i, &value_end) || value_end > limit) { return 0; }
        if (is_type) {
            if (!json_string_matches_ascii(src, i, value_end, "text", 4u)) { return 0; }
            has_type_text = 1;
        } else {
            if (i >= value_end || src[i] != '"') { return 0; }
            has_text_value = 1;
            text_start = i;
            text_length = value_end - i;
        }
        ++field_count;
        i = skip_ws(src, src_len, value_end);
        if (i < limit && src[i] == ',') { ++i; }
    }
    return 0;
}

/*
 * Fast path for the overwhelmingly common normalized glossary shape: a
 * top-level array containing scalar/string values and schema-valid
 * {"type":"text","text":...} objects. Any nested/general structured content
 * falls back to the complete recursive normalizer. Partial output is rolled
 * back, so this is byte-identical or a no-op.
 */
static int write_fast_top_level_glossary(
    const uint8_t* src,
    uint32_t src_len,
    uint32_t value_start,
    uint32_t value_end,
    uint8_t* out,
    uint32_t out_capacity,
    uint32_t* cursor
) {
    if (value_start >= value_end || src[value_start] != '[') { return 0; }
    const uint32_t original_cursor = *cursor;
    if (!write_content_byte(out, out_capacity, cursor, '[')) { goto fail; }
    uint32_t i = value_start + 1u;
    int first = 1;
    while (i < value_end) {
        i = skip_ws(src, src_len, i);
        if (i >= value_end) { goto fail; }
        if (src[i] == ']') {
            if (!write_content_byte(out, out_capacity, cursor, ']')) { goto fail; }
            return 1;
        }
        uint32_t element_end = 0u;
        uint32_t text_start = 0u;
        uint32_t text_length = 0u;
        const int text_object = src[i] == '{' && glossary_text_object_try_extract_fast(
            src, src_len, i, value_end, &element_end, &text_start, &text_length
        );
        if (src[i] == '{' && !text_object) { goto fail; }
        if (src[i] == '[') { goto fail; }
        if (!text_object && (!parse_value_span(src, src_len, i, &element_end) || element_end > value_end)) { goto fail; }
        if (!first && !write_content_byte(out, out_capacity, cursor, ',')) { goto fail; }
        if (text_object) {
            if (!write_content_bytes(out, out_capacity, cursor, src + text_start, text_length)) { goto fail; }
        } else if (!write_content_bytes(out, out_capacity, cursor, src + i, element_end - i)) {
            goto fail;
        }
        first = 0;
        i = skip_ws(src, src_len, element_end);
        if (i < value_end && src[i] == ',') { ++i; }
    }
fail:
    *cursor = original_cursor;
    return 0;
}

static int write_normalized_glossary_value(
    const uint8_t* src,
    uint32_t src_len,
    uint32_t value_start,
    uint32_t value_end,
    uint8_t* out,
    uint32_t out_capacity,
    uint32_t* cursor
) {
    if (value_start >= value_end) { return 0; }
    const uint8_t c = src[value_start];
    if (c == '[') {
        if (!write_content_byte(out, out_capacity, cursor, '[')) { return 0; }
        uint32_t i = value_start + 1u;
        int first = 1;
        while (i < value_end) {
            i = skip_ws(src, src_len, i);
            if (i >= value_end) { return 0; }
            if (src[i] == ']') { break; }

            uint32_t element_end = 0u;
            if (!parse_value_span(src, src_len, i, &element_end)) { return 0; }
            if (!first) {
                if (!write_content_byte(out, out_capacity, cursor, ',')) { return 0; }
            }
            if (!write_normalized_glossary_value(src, src_len, i, element_end, out, out_capacity, cursor)) {
                return 0;
            }
            first = 0;
            i = skip_ws(src, src_len, element_end);
            if (i < value_end && src[i] == ',') {
                i += 1u;
            }
        }
        if (!write_content_byte(out, out_capacity, cursor, ']')) { return 0; }
        return 1;
    }

    if (c == '{') {
        uint32_t text_start = 0u;
        uint32_t text_length = 0u;
        if (glossary_object_try_extract_text_value(src, src_len, value_start, value_end, &text_start, &text_length)) {
            return write_content_bytes(out, out_capacity, cursor, src + text_start, text_length);
        }
    }

    return write_content_bytes(out, out_capacity, cursor, src + value_start, value_end - value_start);
}

static int encode_term_content_row(
    const uint8_t* src,
    const TermRowMeta* row,
    uint8_t* out,
    uint32_t out_capacity,
    uint32_t* cursor,
    uint32_t* out_h1,
    uint32_t* out_h2,
    int compute_hashes
) {
    static const uint8_t PREFIX_RULES[] = "{\"rules\":";
    static const uint8_t PREFIX_DEFINITION_TAGS[] = ",\"definitionTags\":";
    static const uint8_t PREFIX_TERM_TAGS[] = ",\"termTags\":";
    static const uint8_t PREFIX_GLOSSARY[] = ",\"glossary\":";
    static const uint8_t SUFFIX[] = "}";
    static const uint8_t EMPTY_QUOTED[] = "\"\"";

    const uint32_t row_start = *cursor;
    uint32_t h1 = 0u;
    uint32_t h2 = 0u;

    if (!write_content_bytes(out, out_capacity, cursor, PREFIX_RULES, sizeof(PREFIX_RULES) - 1u)) { return 0; }
    if (row->rules_length > 0u && !is_null_token(src, row->rules_start, row->rules_length)) {
        if (!write_content_bytes(out, out_capacity, cursor, src + row->rules_start, row->rules_length)) { return 0; }
    } else {
        if (!write_content_bytes(out, out_capacity, cursor, EMPTY_QUOTED, sizeof(EMPTY_QUOTED) - 1u)) { return 0; }
    }

    if (!write_content_bytes(out, out_capacity, cursor, PREFIX_DEFINITION_TAGS, sizeof(PREFIX_DEFINITION_TAGS) - 1u)) { return 0; }
    if (row->definition_tags_length > 0u && !is_null_token(src, row->definition_tags_start, row->definition_tags_length)) {
        if (!write_content_bytes(out, out_capacity, cursor, src + row->definition_tags_start, row->definition_tags_length)) { return 0; }
    } else {
        if (!write_content_bytes(out, out_capacity, cursor, EMPTY_QUOTED, sizeof(EMPTY_QUOTED) - 1u)) { return 0; }
    }

    if (!write_content_bytes(out, out_capacity, cursor, PREFIX_TERM_TAGS, sizeof(PREFIX_TERM_TAGS) - 1u)) { return 0; }
    if (row->term_tags_length > 0u && !is_null_token(src, row->term_tags_start, row->term_tags_length)) {
        if (!write_content_bytes(out, out_capacity, cursor, src + row->term_tags_start, row->term_tags_length)) { return 0; }
    } else {
        if (!write_content_bytes(out, out_capacity, cursor, EMPTY_QUOTED, sizeof(EMPTY_QUOTED) - 1u)) { return 0; }
    }

    if (!write_content_bytes(out, out_capacity, cursor, PREFIX_GLOSSARY, sizeof(PREFIX_GLOSSARY) - 1u)) { return 0; }
    if (row->glossary_length > 0u && row->glossary_requires_normalization == 0u) {
        if (!write_content_bytes(
                out,
                out_capacity,
                cursor,
                src + row->glossary_start,
                row->glossary_length
            )) { return 0; }
    } else if (row->glossary_length > 0u) {
        if (!write_normalized_glossary_value(
            src,
            row->glossary_start + row->glossary_length,
            row->glossary_start,
            row->glossary_start + row->glossary_length,
            out,
            out_capacity,
            cursor
        )) { return 0; }
    } else {
        static const uint8_t EMPTY_ARRAY[] = "[]";
        if (!write_content_bytes(out, out_capacity, cursor, EMPTY_ARRAY, sizeof(EMPTY_ARRAY) - 1u)) { return 0; }
    }

    if (!write_content_bytes(out, out_capacity, cursor, SUFFIX, sizeof(SUFFIX) - 1u)) { return 0; }

    if (compute_hashes) {
        const uint32_t row_length = *cursor - row_start;
        hash_content_xxh32_pair(out + row_start, row_length, FNV1A_OFFSET, MIX_OFFSET, &h1, &h2);
        if ((h1 | h2) == 0u) {
            h1 = 1u;
        }
    }
    *out_h1 = h1;
    *out_h2 = h2;
    return 1;
}

static inline __attribute__((always_inline)) uint32_t load_u32_unaligned(const uint8_t* const p) {
    uint32_t v;
    __builtin_memcpy(&v, p, 4u);
    return v;
}

static inline __attribute__((always_inline)) uint64_t load_u64_unaligned(const uint8_t* const p) {
    uint64_t v;
    __builtin_memcpy(&v, p, 8u);
    return v;
}

static inline __attribute__((always_inline)) int bytes_equal_lit(const uint8_t* const a, const char* const b, const uint32_t len) {
    uint32_t k = 0u;
    while (k + 8u <= len) {
        uint64_t va;
        uint64_t vb;
        __builtin_memcpy(&va, a + k, 8u);
        __builtin_memcpy(&vb, b + k, 8u);
        if (va != vb) { return 0; }
        k += 8u;
    }
    if (k + 4u <= len) {
        uint32_t va;
        uint32_t vb;
        __builtin_memcpy(&va, a + k, 4u);
        __builtin_memcpy(&vb, b + k, 4u);
        if (va != vb) { return 0; }
        k += 4u;
    }
    while (k < len) {
        if (a[k] != (uint8_t)b[k]) { return 0; }
        ++k;
    }
    return 1;
}

/* Matches extended compact structured-content tokens (0x05 table, triggered
 * ONLY on '{' and '}' so SIMD scan speed matches 0x01 with zero comma hits).
 * 1-byte codes: 0x01..0x08, 0x0B, 0x0C, 0x0E..0x1E.
 * 2-byte escape codes: 0x1F followed by 0x20..0x5E (all printable ASCII). */
#define MATCH_CE1(c1, lit) \
    do { \
        if (rem >= (sizeof(lit) - 1u) && bytes_equal_lit(p + 8u, (lit) + 8u, sizeof(lit) - 9u)) { \
            *out_code1 = (c1); \
            *out_code2 = 0u; \
            return (uint32_t)(sizeof(lit) - 1u); \
        } \
    } while (0)
#define MATCH_CE2(c2, lit) \
    do { \
        if (rem >= (sizeof(lit) - 1u) && bytes_equal_lit(p + 8u, (lit) + 8u, sizeof(lit) - 9u)) { \
            *out_code1 = 0x1Fu; \
            *out_code2 = (c2); \
            return (uint32_t)(sizeof(lit) - 1u); \
        } \
    } while (0)

static __attribute__((noinline)) uint32_t match_compact_ext_tag_slow(
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code1,
    uint8_t* const out_code2
) {
    const uint8_t t = p[8];
    if (t == 'd') {
        const uint8_t t1 = p[9];
        if (t1 == 'i') {
            const uint8_t k = p[14];
            if (k == 'd') {
                if (rem >= 32u && p[23] == 'o') {
                    const uint8_t c0 = rem > 32u ? p[32] : 0u;
                    if (c0 == 'e') {
                        MATCH_CE1(0x03u, "{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                        MATCH_CE1(0x0Eu, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                        MATCH_CE2(0x26u, "{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[");
                        MATCH_CE2(0x27u, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-c\"},\"lang\":\"en\",\"content\":\"");
                        MATCH_CE2(0x28u, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":\"");
                    } else if (c0 == 'p') {
                        MATCH_CE1(0x04u, "{\"tag\":\"div\",\"data\":{\"content\":\"preamble\"},\"content\":[{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-Grammar\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"Grammar\"},{\"tag\":\"div\",\"data\":{\"content\":\"Grammar-content\"},\"content\":\"");
                        MATCH_CE2(0x29u, "{\"tag\":\"div\",\"data\":{\"content\":\"preamble\"},\"content\":[");
                    } else if (c0 == 'b') {
                        MATCH_CE1(0x0Cu, "{\"tag\":\"div\",\"data\":{\"content\":\"backlink\"},\"content\":[{\"tag\":\"a\",\"href\":\"https://en.wiktionary.org/wiki/");
                    } else if (c0 == 't') {
                        MATCH_CE2(0x2Au, "{\"tag\":\"div\",\"data\":{\"content\":\"tags\"},\"content\":[");
                    } else if (c0 == 'r') {
                        MATCH_CE2(0x2Bu, "{\"tag\":\"div\",\"data\":{\"content\":\"related-words\"},\"lang\":\"en\",\"content\":[");
                    } else if (c0 == 's') {
                        MATCH_CE2(0x2Cu, "{\"tag\":\"div\",\"data\":{\"content\":\"synonyms\"},\"content\":{\"tag\":\"ul\",\"data\":{\"content\":\"synonyms-list\"},\"content\":[");
                    } else if (c0 == 'a') {
                        MATCH_CE2(0x2Du, "{\"tag\":\"div\",\"data\":{\"content\":\"antonyms\"},\"content\":{\"tag\":\"ul\",\"data\":{\"content\":\"antonyms-list\"},\"content\":[");
                    }
                    MATCH_CE1(0x14u, "{\"tag\":\"div\",\"data\":{\"content\":\"");
                } else if (rem >= 30u && p[23] == 'l') {
                    MATCH_CE2(0x3Du, "{\"tag\":\"div\",\"data\":{\"class\":\"");
                } else if (rem >= 29u && p[23] == 'a') {
                    MATCH_CE2(0x4Du, "{\"tag\":\"div\",\"data\":{\"name\":\"\xE8\xA7\xA3\xE8\xAA\xAC\xE9\x83\xA8\"},\"content\":{\"tag\":\"div\",\"data\":{\"name\":\"\xE5\xA4\xA7\xE8\xAA\x9E\xE7\xBE\xA9\"},\"content\":{\"tag\":\"div\",\"data\":{\"name\":\"\xE6\xBA\x96\xE5\xA4\xA7\xE8\xAA\x9E\xE7\xBE\xA9\"},\"content\":{\"tag\":\"div\",\"data\":{\"name\":\"\xE4\xB8\xAD\xE8\xAA\x9E\xE7\xBE\xA9\"},\"content\":");
                    MATCH_CE2(0x4Eu, "{\"tag\":\"div\",\"data\":{\"name\":\"\xE8\xAA\x9E\xE7\xBE\xA9G\"},\"content\":");
                    MATCH_CE2(0x4Fu, "{\"tag\":\"div\",\"data\":{\"name\":\"\xE6\xBA\x96\xE5\xA4\xA7\xE8\xAA\x9E\xE7\xBE\xA9\"},\"content\":");
                    MATCH_CE2(0x50u, "{\"tag\":\"div\",\"data\":{\"name\":\"\xE4\xB8\xAD\xE8\xAA\x9E\xE7\xBE\xA9\"},\"content\":");
                    MATCH_CE2(0x51u, "{\"tag\":\"div\",\"data\":{\"name\":\"\xE5\xA4\xA7\xE8\xAA\x9E\xE7\xBE\xA9\"},\"content\":");
                    MATCH_CE2(0x52u, "{\"tag\":\"div\",\"data\":{\"name\":\"\xE8\xA7\xA3\xE8\xAA\xAC\xE9\x83\xA8\"},\"content\":");
                    MATCH_CE2(0x53u, "{\"tag\":\"div\",\"data\":{\"name\":\"\xE7\x94\xA8\xE4\xBE\x8B\"},\"content\":");
                    MATCH_CE2(0x54u, "{\"tag\":\"div\",\"data\":{\"name\":\"");
                }
            } else if (k == 'c') {
                MATCH_CE1(0x08u, "{\"tag\":\"div\",\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"tags\"},\"content\":[");
                MATCH_CE1(0x11u, "{\"tag\":\"div\",\"content\":[");
            } else if (k == 's') {
                MATCH_CE2(0x38u, "{\"tag\":\"div\",\"style\":{\"fontWeight\":\"bold\",\"fontSize\":\"1.2em\"},\"content\":\"");
                MATCH_CE2(0x39u, "{\"tag\":\"div\",\"style\":{\"fontStyle\":\"italic\",\"color\":\"#666\",\"marginBottom\":\"8px\"},\"content\":\"");
                MATCH_CE1(0x1Du, "{\"tag\":\"div\",\"style\":{");
            } else if (k == 'l') {
                MATCH_CE2(0x3Eu, "{\"tag\":\"div\",\"lang\":\"");
            }
        } else if (t1 == 'e') {
            if (rem >= 50u && p[49] == '-') {
                const uint8_t d0 = rem > 50u ? p[50] : 0u;
                if (d0 == 'e') {
                    MATCH_CE1(0x06u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"1 example\"},{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                    MATCH_CE2(0x20u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"2 examples\"},{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                    MATCH_CE2(0x21u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"3 examples\"},{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                    MATCH_CE2(0x23u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"");
                } else if (d0 == 'E') {
                    MATCH_CE1(0x05u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-Etymology\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"Etymology\"},{\"tag\":\"div\",\"data\":{\"content\":\"Etymology-content\"},\"content\":\"");
                } else if (d0 == 'G') {
                    MATCH_CE2(0x22u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-Grammar\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"Grammar\"},{\"tag\":\"div\",\"data\":{\"content\":\"Grammar-content\"},\"content\":\"");
                }
            }
            MATCH_CE2(0x24u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-");
        }
    } else if (t == 's') {
        const uint8_t t1 = p[9];
        if (t1 == 'p') {
            const uint8_t k = p[15];
            if (k == 't') {
                MATCH_CE1(0x10u, "{\"tag\":\"span\",\"title\":\"");
            } else if (k == 'd') {
                if (rem >= 30u && p[24] == 'a') {
                    MATCH_CE2(0x55u, "{\"tag\":\"span\",\"data\":{\"name\":\"\xE3\x82\xA2\xE3\x82\xAF\xE3\x82\xBB\xE3\x83\xB3\xE3\x83\x88\"},\"content\":{\"tag\":\"span\",\"data\":{\"name\":\"accent\"},\"content\":\"");
                    MATCH_CE2(0x56u, "{\"tag\":\"span\",\"data\":{\"name\":\"\xE8\xA6\x8B\xE5\x87\xBA\xE9\x83\xA8\"},\"content\":");
                    MATCH_CE2(0x57u, "{\"tag\":\"span\",\"data\":{\"name\":\"\xE8\xAA\x9E\xE9\x87\x88\"},\"content\":\"");
                    MATCH_CE2(0x58u, "{\"tag\":\"span\",\"data\":{\"name\":\"\xE8\xA1\xA8\xE8\xA8\x98G\"},\"content\":");
                    MATCH_CE2(0x59u, "{\"tag\":\"span\",\"data\":{\"name\":\"\xE6\xA8\x99\xE6\xBA\x96\xE8\xA1\xA8\xE8\xA8\x98\"},\"content\":");
                    MATCH_CE2(0x5Au, "{\"tag\":\"span\",\"data\":{\"name\":\"");
                }
                MATCH_CE1(0x0Fu, "{\"tag\":\"span\",\"data\":{\"content\":\"bold-text\"},\"content\":\"");
                MATCH_CE1(0x15u, "{\"tag\":\"span\",\"data\":{\"content\":\"");
            } else if (k == 's') {
                if (rem >= 25u) {
                    const uint8_t s0 = p[24];
                    if (s0 == 'b') {
                        MATCH_CE2(0x4Au, "{\"tag\":\"span\",\"style\":{\"background\":\"#2196F3\",\"color\":\"white\",\"padding\":\"2px 6px\",\"borderRadius\":\"3px\",\"fontSize\":\"0.85em\",\"marginTop\":\"4px\"},\"content\":\"");
                        MATCH_CE2(0x4Bu, "{\"tag\":\"span\",\"style\":{\"background\":\"#FF9800\",\"color\":\"white\",\"padding\":\"2px 6px\",\"borderRadius\":\"3px\",\"fontSize\":\"0.85em\",\"marginTop\":\"4px\"},\"content\":\"");
                        MATCH_CE2(0x4Cu, "{\"tag\":\"span\",\"style\":{\"background\":\"#4CAF50\",\"color\":\"white\",\"padding\":\"2px 6px\",\"borderRadius\":\"3px\",\"fontSize\":\"0.85em\",\"marginTop\":\"4px\"},\"content\":\"");
                    } else if (s0 == 'f') {
                        MATCH_CE2(0x5Bu, "{\"tag\":\"span\",\"style\":{\"fontSize\":\"0.7em\",\"verticalAlign\":\"super\",\"marginRight\":0.25,\"marginLeft\":0.25},\"data\":{\"name\":\"\xE3\x82\xA2\xE3\x82\xAF\xE3\x82\xBB\xE3\x83\xB3\xE3\x83\x88G\"},\"content\":");
                        MATCH_CE2(0x5Cu, "{\"tag\":\"span\",\"style\":{\"fontWeight\":\"bold\"},\"data\":{\"name\":\"\xE8\xA6\x8B\xE5\x87\xBA\xE4\xBB\xAE\xE5\x90\x8D\"},\"content\":");
                        MATCH_CE2(0x5Du, "{\"tag\":\"span\",\"style\":{\"fontSize\":\"0.6em\"},\"data\":{\"name\":\"\xE6\xAD\xB4\xE5\x8F\xB2\xE4\xBB\xAE\xE5\x90\x8D\"},\"content\":\"");
                        MATCH_CE2(0x5Eu, "{\"tag\":\"span\",\"style\":{\"fontWeight\":\"normal\",\"fontSize\":\"0.6em\",\"verticalAlign\":\"super\"},\"data\":{\"name\":\"\xE3\x83\xAB\xE3\x83\x93G\"},\"content\":\"");
                    }
                }
                MATCH_CE2(0x35u, "{\"tag\":\"span\",\"style\":{");
            } else if (k == 'l') {
                MATCH_CE2(0x36u, "{\"tag\":\"span\",\"lang\":\"");
            } else if (k == 'c') {
                MATCH_CE2(0x37u, "{\"tag\":\"span\",\"content\":");
            }
        } else if (t1 == 'u') {
            MATCH_CE2(0x25u, "{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"");
        }
    } else if (t == 'l') {
        const uint8_t k = p[13];
        if (k == 'c') {
            MATCH_CE1(0x07u, "{\"tag\":\"li\",\"content\":[{\"tag\":\"div\",\"content\":[");
            MATCH_CE1(0x12u, "{\"tag\":\"li\",\"content\":[");
            MATCH_CE1(0x13u, "{\"tag\":\"li\",\"content\":\"");
        } else if (k == 'd') {
            MATCH_CE2(0x2Eu, "{\"tag\":\"li\",\"data\":{\"content\":\"synonym-item\"},\"content\":\"");
            MATCH_CE2(0x2Fu, "{\"tag\":\"li\",\"data\":{\"content\":\"antonym-item\"},\"content\":\"");
        }
    } else if (t == 'o') {
        MATCH_CE1(0x0Bu, "{\"tag\":\"ol\",\"data\":{\"content\":\"glosses\"},\"lang\":\"en\",\"content\":[");
    } else if (t == 'a') {
        MATCH_CE1(0x16u, "{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/");
        MATCH_CE2(0x30u, "{\"tag\":\"a\",\"href\":\"https://en.wiktionary.org/wiki/");
        MATCH_CE1(0x17u, "{\"tag\":\"a\",\"href\":\"");
    } else if (t == 'u') {
        MATCH_CE2(0x31u, "{\"tag\":\"ul\",\"content\":[");
        MATCH_CE2(0x32u, "{\"tag\":\"ul\",\"data\":{\"content\":\"");
    } else if (t == 'r') {
        MATCH_CE2(0x33u, "{\"tag\":\"ruby\",\"content\":[");
        MATCH_CE2(0x34u, "{\"tag\":\"rt\",\"content\":\"");
    } else if (t == 'i') {
        MATCH_CE2(0x3Au, "{\"tag\":\"img\",\"path\":\"");
    } else if (t == 't') {
        const uint8_t t1 = p[9];
        if (t1 == 'h') {
            MATCH_CE2(0x3Bu, "{\"tag\":\"th\",\"content\":\"");
        } else if (t1 == 'd') {
            MATCH_CE2(0x3Cu, "{\"tag\":\"td\",\"data\":{\"class\":\"");
        }
    }
    *out_code1 = 0x1Eu;
    *out_code2 = 0u;
    return 8u;
}

static inline __attribute__((always_inline)) uint32_t match_compact_ext_sc_token(
    const uint8_t ch,
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code1,
    uint8_t* const out_code2
) {
    if (ch == '{') {
        /* "{\"tag\":\"" in little-endian u64 = 0x223a22676174227bULL */
        if (rem >= 8u && load_u64_unaligned(p) == 0x223a22676174227bULL) {
            if (rem >= 19u) {
                const uint8_t t = p[8];
                if (t == 's' && p[9] == 'p') {
                    const uint8_t k = p[15];
                    if (k == 't') {
                        MATCH_CE1(0x10u, "{\"tag\":\"span\",\"title\":\"");
                    } else if (k == 'c') {
                        MATCH_CE2(0x37u, "{\"tag\":\"span\",\"content\":");
                    } else if (k == 'd' && (rem < 25u || p[24] != 'a')) {
                        MATCH_CE1(0x0Fu, "{\"tag\":\"span\",\"data\":{\"content\":\"bold-text\"},\"content\":\"");
                        MATCH_CE1(0x15u, "{\"tag\":\"span\",\"data\":{\"content\":\"");
                    }
                } else if (t == 'l' && p[13] == 'c') {
                    MATCH_CE1(0x07u, "{\"tag\":\"li\",\"content\":[{\"tag\":\"div\",\"content\":[");
                    MATCH_CE1(0x12u, "{\"tag\":\"li\",\"content\":[");
                    MATCH_CE1(0x13u, "{\"tag\":\"li\",\"content\":\"");
                } else if (t == 'd' && p[9] == 'i') {
                    const uint8_t k = p[14];
                    if (k == 'c') {
                        MATCH_CE1(0x08u, "{\"tag\":\"div\",\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"tags\"},\"content\":[");
                        MATCH_CE1(0x11u, "{\"tag\":\"div\",\"content\":[");
                    } else if (k == 'd' && rem >= 32u && p[23] == 'o') {
                        const uint8_t c0 = rem > 32u ? p[32] : 0u;
                        if (c0 == 'e') {
                            MATCH_CE1(0x03u, "{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                            MATCH_CE1(0x0Eu, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                            MATCH_CE2(0x26u, "{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[");
                            MATCH_CE2(0x27u, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-c\"},\"lang\":\"en\",\"content\":\"");
                            MATCH_CE2(0x28u, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":\"");
                        } else if (c0 == 'b') {
                            MATCH_CE1(0x0Cu, "{\"tag\":\"div\",\"data\":{\"content\":\"backlink\"},\"content\":[{\"tag\":\"a\",\"href\":\"https://en.wiktionary.org/wiki/");
                        } else if (c0 == 't') {
                            MATCH_CE2(0x2Au, "{\"tag\":\"div\",\"data\":{\"content\":\"tags\"},\"content\":[");
                        } else if (c0 == 'p') {
                            MATCH_CE1(0x04u, "{\"tag\":\"div\",\"data\":{\"content\":\"preamble\"},\"content\":[{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-Grammar\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"Grammar\"},{\"tag\":\"div\",\"data\":{\"content\":\"Grammar-content\"},\"content\":\"");
                            MATCH_CE2(0x29u, "{\"tag\":\"div\",\"data\":{\"content\":\"preamble\"},\"content\":[");
                        }
                        if (c0 != 'r' && c0 != 's' && c0 != 'a') {
                            MATCH_CE1(0x14u, "{\"tag\":\"div\",\"data\":{\"content\":\"");
                        }
                    }
                } else if (t == 'a') {
                    MATCH_CE1(0x16u, "{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/");
                    MATCH_CE2(0x30u, "{\"tag\":\"a\",\"href\":\"https://en.wiktionary.org/wiki/");
                    MATCH_CE1(0x17u, "{\"tag\":\"a\",\"href\":\"");
                } else if (t == 'o') {
                    MATCH_CE1(0x0Bu, "{\"tag\":\"ol\",\"data\":{\"content\":\"glosses\"},\"lang\":\"en\",\"content\":[");
                }
                return match_compact_ext_tag_slow(p, rem, out_code1, out_code2);
            }
            *out_code1 = 0x1Eu;
            *out_code2 = 0u;
            return 8u;
        }
        return 0u;
    }
    /* ch == '}' : "},\"conte" = 0x65746e6f63222c7dULL, "nt\":" = 0x3a22746eU */
    if (rem >= 12u && load_u64_unaligned(p) == 0x65746e6f63222c7dULL && load_u32_unaligned(p + 8) == 0x3a22746eU) {
        *out_code2 = 0u;
        if (rem >= 13u && p[12] == '"') { *out_code1 = 0x19u; return 13u; }
        if (rem >= 13u && p[12] == '[') { *out_code1 = 0x1Au; return 13u; }
        if (rem >= 13u && p[12] == '{') {
            if (rem >= 20u && bytes_equal_lit(p + 13, "\"tag\":\"", 7u)) {
                *out_code1 = 0x1Cu;
                return 12u;
            }
            *out_code1 = 0x1Bu;
            return 13u;
        }
        *out_code1 = 0x1Cu;
        return 12u;
    }
    /* "},\" | \",{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/" */
    if (rem >= 5u && p[1] == ',' && p[2] == '"' && p[3] == ' ' && p[4] == '|') {
        static const char k_kaikki_sep[] = "},\" | \",{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/";
        const uint32_t k_len = (uint32_t)(sizeof(k_kaikki_sep) - 1u);
        if (rem >= k_len && bytes_equal_lit(p, k_kaikki_sep, k_len)) {
            *out_code1 = 0x18u;
            *out_code2 = 0u;
            return k_len;
        }
    }
    return 0u;
}

static inline void try_emit_compact_ext_followup(
    const uint8_t* const g,
    const uint32_t glossary_len,
    uint32_t* const io_i,
    uint8_t** const io_dst,
    const uint8_t code1
) {
    if (code1 == 0x10u) {
        const uint32_t start = *io_i;
        const uint32_t limit = glossary_len - start > 64u ? start + 64u : glossary_len;
        uint32_t p = start;
        while (p < limit) {
            const uint8_t c = g[p];
            if (c < 0x20u || c == '\\') { return; }
            if (c == '"') { break; }
            ++p;
        }
        if (p >= limit || g[p] != '"') { return; }
        static const char k_tag_cat_prefix[] = "\",\"data\":{\"content\":\"tag\",\"category\":\"";
        const uint32_t plen = (uint32_t)(sizeof(k_tag_cat_prefix) - 1u);
        if (glossary_len - p < plen || !bytes_equal_lit(g + p, k_tag_cat_prefix, plen)) { return; }
        uint8_t* dst = *io_dst;
        const uint32_t title_len = p - start;
        if (title_len > 0u) {
            copy_term_span(dst, g + start, title_len);
            dst += title_len;
        }
        p += plen;
        const uint32_t rem = glossary_len - p;
        uint8_t ext_code = 0x47u;
        if (rem >= 19u) {
            const uint8_t c0 = g[p];
            if (c0 == 't') {
                static const char k_cat[] = "topic\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x3Fu; p += clen; }
            } else if (c0 == 'p') {
                static const char k_cat[] = "partOfSpeech\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x40u; p += clen; }
            } else if (c0 == 'g') {
                static const char k_cat[] = "grammar\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x41u; p += clen; }
            } else if (c0 == 'r') {
                static const char k_cat[] = "register\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x42u; p += clen; }
            } else if (c0 == 'a') {
                static const char k_cat[] = "archaism\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x43u; p += clen; }
            } else if (c0 == 'v') {
                static const char k_cat[] = "variety\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x44u; p += clen; }
            } else if (c0 == 'u') {
                static const char k_cat[] = "usage\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x45u; p += clen; }
            } else if (c0 == 'm') {
                static const char k_cat[] = "morphology\"},\"content\":\"";
                const uint32_t clen = (uint32_t)(sizeof(k_cat) - 1u);
                if (rem >= clen && bytes_equal_lit(g + p, k_cat, clen)) { ext_code = 0x46u; p += clen; }
            }
        }
        *dst++ = 0x1Fu;
        *dst++ = ext_code;
        *io_i = p;
        *io_dst = dst;
        return;
    }
    if (code1 == 0x0Cu) {
        const uint32_t start = *io_i;
        const uint32_t limit = glossary_len - start > 128u ? start + 128u : glossary_len;
        uint32_t p = start;
        while (p < limit) {
            const uint8_t c = g[p];
            if (c < 0x20u || c == '"' || c == '\\') { return; }
            if (c == '#') { break; }
            ++p;
        }
        if (p >= limit || g[p] != '#') { return; }
        static const char k_wikt_kaikki_mid[] =
            "#English\",\"content\":\"Wiktionary\"},\" | \",{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/";
        const uint32_t mlen = (uint32_t)(sizeof(k_wikt_kaikki_mid) - 1u);
        if (glossary_len - p < mlen || !bytes_equal_lit(g + p, k_wikt_kaikki_mid, mlen)) { return; }
        uint8_t* dst = *io_dst;
        const uint32_t slug_len = p - start;
        if (slug_len > 0u) {
            copy_term_span(dst, g + start, slug_len);
            dst += slug_len;
        }
        *dst++ = 0x1Fu;
        *dst++ = 0x48u;
        p += mlen;
        uint32_t next_i = p;
        const uint32_t qlimit = glossary_len - p > 160u ? p + 160u : glossary_len;
        uint32_t q = p;
        while (q < qlimit) {
            const uint8_t c = g[q];
            if (c < 0x20u || c == '\\') { break; }
            if (c == '"') {
                if (q >= p + 5u) {
                    static const char k_kaikki_end[] = ".html\",\"content\":\"Kaikki\"}]}";
                    const uint32_t elen = (uint32_t)(sizeof(k_kaikki_end) - 1u);
                    const uint32_t suffix_pos = q - 5u;
                    if (glossary_len - suffix_pos >= elen && bytes_equal_lit(g + suffix_pos, k_kaikki_end, elen)) {
                        const uint32_t path_len = suffix_pos - p;
                        if (path_len > 0u) {
                            copy_term_span(dst, g + p, path_len);
                            dst += path_len;
                        }
                        *dst++ = 0x1Fu;
                        *dst++ = 0x49u;
                        next_i = suffix_pos + elen;
                    }
                }
                break;
            }
            ++q;
        }
        *io_i = next_i;
        *io_dst = dst;
    }
}

#undef MATCH_CE1
#undef MATCH_CE2

/* Matches extended spaced structured-content tokens (0x04 table, triggered
 * ONLY on '{' and '}' so SIMD scan speed matches 0x02 with zero comma hits).
 * 1-byte codes: 0x01..0x08, 0x0B, 0x0C, 0x0E..0x1E.
 * 2-byte escape codes: 0x1F followed by 0x20..0x42 (all printable ASCII). */
#define MATCH_SE1(c1, lit) \
    do { \
        if (rem >= (sizeof(lit) - 1u) && bytes_equal_lit(p + 9u, (lit) + 9u, sizeof(lit) - 10u)) { \
            *out_code1 = (c1); \
            *out_code2 = 0u; \
            return (uint32_t)(sizeof(lit) - 1u); \
        } \
    } while (0)
#define MATCH_SE2(c2, lit) \
    do { \
        if (rem >= (sizeof(lit) - 1u) && bytes_equal_lit(p + 9u, (lit) + 9u, sizeof(lit) - 10u)) { \
            *out_code1 = 0x1Fu; \
            *out_code2 = (c2); \
            return (uint32_t)(sizeof(lit) - 1u); \
        } \
    } while (0)

static __attribute__((noinline)) uint32_t match_spaced_ext_tag_slow(
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code1,
    uint8_t* const out_code2
) {
    const uint8_t t = p[9];
    if (t == 'd') {
        const uint8_t k = p[16];
        if (k == 'd') {
            if (rem >= 36u && p[26] == 'o') {
                const uint8_t c0 = rem > 36u ? p[36] : 0u;
                if (c0 == 's') {
                    MATCH_SE1(0x06u, "{\"tag\": \"div\", \"data\": {\"content\": \"sense-group\"}, \"content\": [");
                    MATCH_SE1(0x08u, "{\"tag\": \"div\", \"data\": {\"content\": \"sense\"}, \"content\": ");
                } else if (c0 == 'a') {
                    MATCH_SE1(0x07u, "{\"tag\": \"div\", \"data\": {\"content\": \"attribution\"}, \"content\": ");
                } else if (c0 == 'e') {
                    MATCH_SE1(0x0Cu, "{\"tag\": \"div\", \"data\": {\"content\": \"extra-info\"}, \"content\": ");
                    MATCH_SE2(0x4Cu, "{\"tag\": \"div\", \"data\": {\"content\": \"example-sentence-a\"}, \"content\": {\"tag\": \"span\", \"lang\": \"ja\", \"content\": [");
                    MATCH_SE1(0x0Fu, "{\"tag\": \"div\", \"data\": {\"content\": \"example-sentence-a\"}, \"content\": {");
                    MATCH_SE1(0x10u, "{\"tag\": \"div\", \"data\": {\"content\": \"example-sentence-b\"}, \"content\": ");
                } else if (c0 == 'f') {
                    MATCH_SE1(0x0Eu, "{\"tag\": \"div\", \"data\": {\"content\": \"forms\"}, \"content\": [");
                } else if (c0 == 'x') {
                    MATCH_SE2(0x24u, "{\"tag\": \"div\", \"data\": {\"content\": \"xref-glossary\"}, \"content\": \"");
                    MATCH_SE2(0x25u, "{\"tag\": \"div\", \"data\": {\"content\": \"xref-content\"}, \"content\": [");
                }
                MATCH_SE1(0x17u, "{\"tag\": \"div\", \"data\": {\"content\": \"");
            } else if (rem >= 34u && p[26] == 'l') {
                MATCH_SE2(0x26u, "{\"tag\": \"div\", \"data\": {\"class\": \"extra-box\", \"content\": \"xref\"}, \"content\": [");
                MATCH_SE2(0x27u, "{\"tag\": \"div\", \"data\": {\"class\": \"extra-box\", \"content\": \"");
                MATCH_SE2(0x52u, "{\"tag\": \"div\", \"data\": {\"class\": \"extra-label\", \"content\": \"");
                MATCH_SE2(0x53u, "{\"tag\": \"div\", \"data\": {\"class\": \"extra-content\", \"content\": \"");
                MATCH_SE2(0x28u, "{\"tag\": \"div\", \"data\": {\"class\": \"");
            }
        } else if (k == 'c') {
            MATCH_SE2(0x4Au, "{\"tag\": \"div\", \"content\": {\"tag\": \"div\", \"data\": {\"class\": \"extra-box\", \"content\": \"xref\"}, \"content\": [");
            MATCH_SE2(0x4Bu, "{\"tag\": \"div\", \"content\": {\"tag\": \"div\", \"data\": {\"class\": \"extra-box\", \"content\": \"");
            MATCH_SE2(0x29u, "{\"tag\": \"div\", \"content\": [");
            MATCH_SE2(0x2Au, "{\"tag\": \"div\", \"content\": {");
        } else if (k == 's') {
            MATCH_SE2(0x3Cu, "{\"tag\": \"div\", \"style\": {\"fontWeight\": \"bold\", \"fontSize\": \"1.2em\"}, \"content\": \"");
            MATCH_SE2(0x3Du, "{\"tag\": \"div\", \"style\": {\"fontStyle\": \"italic\", \"color\": \"#666\", \"marginBottom\": \"8px\"}, \"content\": \"");
            MATCH_SE2(0x2Bu, "{\"tag\": \"div\", \"style\": {");
        } else if (k == 'l') {
            MATCH_SE2(0x4Du, "{\"tag\": \"div\", \"lang\": \"ja\", \"data\": {\"content\": \"redirect-glossary\"}, \"content\": [\"\xE2\x9F\xB6\", {\"tag\": \"a\", \"href\": \"?query=");
            MATCH_SE2(0x2Cu, "{\"tag\": \"div\", \"lang\": \"");
        }
    } else if (t == 'l') {
        const uint8_t k = p[15];
        if (k == 'c') {
            MATCH_SE2(0x2Du, "{\"tag\": \"li\", \"content\": [");
        } else if (k == 'd') {
            MATCH_SE2(0x2Eu, "{\"tag\": \"li\", \"data\": {\"content\": \"sense-group\"}, \"content\": [");
            MATCH_SE2(0x2Fu, "{\"tag\": \"li\", \"data\": {\"content\": \"forms\"}, \"content\": [");
        } else if (k == 's') {
            MATCH_SE2(0x30u, "{\"tag\": \"li\", \"style\": {\"listStyleType\": \"");
        }
    } else if (t == 's') {
        const uint8_t k = p[17];
        if (k == 't') {
            MATCH_SE2(0x20u, "{\"tag\": \"span\", \"title\": \"noun (common) (futsuumeishi)\", \"data\": {\"class\": \"tag\", \"code\": \"n\", \"content\": \"part-of-speech-info\"}, \"content\": \"noun\"}");
            MATCH_SE2(0x22u, "{\"tag\": \"span\", \"title\": \"spelling and reading variants\", \"data\": {\"class\": \"tag\", \"content\": \"forms-label\"}, \"content\": \"forms\"}");
            MATCH_SE1(0x16u, "{\"tag\": \"span\", \"title\": \"");
        } else if (k == 'd') {
            MATCH_SE1(0x11u, "{\"tag\": \"span\", \"data\": {\"content\": \"example-keyword\"}, \"content\": ");
            MATCH_SE2(0x31u, "{\"tag\": \"span\", \"data\": {\"content\": \"attribution-footnote\"}, \"content\": \"");
            MATCH_SE2(0x59u, "{\"tag\": \"span\", \"data\": {\"class\": \"form-special\"}, \"content\": \"");
            MATCH_SE1(0x18u, "{\"tag\": \"span\", \"data\": {\"content\": \"");
        } else if (k == 'l') {
            MATCH_SE2(0x50u, "{\"tag\": \"span\", \"lang\": \"en\", \"data\": {\"content\": \"reference-label\"}, \"content\": \"");
            MATCH_SE2(0x32u, "{\"tag\": \"span\", \"lang\": \"en\", ");
            MATCH_SE2(0x55u, "{\"tag\": \"span\", \"lang\": \"ja\", \"content\": [");
            MATCH_SE2(0x33u, "{\"tag\": \"span\", \"lang\": \"");
        } else if (k == 'c') {
            MATCH_SE2(0x34u, "{\"tag\": \"span\", \"content\": ");
        } else if (k == 's') {
            if (rem >= 28u && p[27] == 'b') {
                MATCH_SE2(0x3Fu, "{\"tag\": \"span\", \"style\": {\"background\": \"#2196F3\", \"color\": \"white\", \"padding\": \"2px 6px\", \"borderRadius\": \"3px\", \"fontSize\": \"0.85em\", \"marginTop\": \"4px\"}, \"content\": \"");
                MATCH_SE2(0x40u, "{\"tag\": \"span\", \"style\": {\"background\": \"#FF9800\", \"color\": \"white\", \"padding\": \"2px 6px\", \"borderRadius\": \"3px\", \"fontSize\": \"0.85em\", \"marginTop\": \"4px\"}, \"content\": \"");
                MATCH_SE2(0x41u, "{\"tag\": \"span\", \"style\": {\"background\": \"#4CAF50\", \"color\": \"white\", \"padding\": \"2px 6px\", \"borderRadius\": \"3px\", \"fontSize\": \"0.85em\", \"marginTop\": \"4px\"}, \"content\": \"");
            }
            MATCH_SE2(0x35u, "{\"tag\": \"span\", \"style\": {");
        }
    } else if (t == 'a') {
        const uint8_t k = p[14];
        if (k == 'h') {
            MATCH_SE1(0x12u, "{\"tag\": \"a\", \"href\": \"https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=");
            MATCH_SE1(0x13u, "{\"tag\": \"a\", \"href\": \"https://tatoeba.org/en/sentences/show/");
            MATCH_SE1(0x14u, "{\"tag\": \"a\", \"href\": \"?query=");
            MATCH_SE2(0x36u, "{\"tag\": \"a\", \"href\": \"");
        } else if (k == 'l') {
            MATCH_SE2(0x37u, "{\"tag\": \"a\", \"lang\": \"ja\", \"href\": \"?query=");
        }
    } else if (t == 't') {
        const uint8_t t1 = p[10];
        if (t1 == 'h') {
            MATCH_SE1(0x15u, "{\"tag\": \"th\", \"content\": \"");
            MATCH_SE2(0x5Au, "{\"tag\": \"th\", \"data\": {\"content\": \"forms-row-senses\"}, \"content\": ");
        } else if (t1 == 'd') {
            MATCH_SE2(0x21u, "{\"tag\": \"td\", \"data\": {\"class\": \"form-valid\"}, \"content\": {\"tag\": \"span\", \"title\": \"valid form/reading combination\"}}");
            MATCH_SE2(0x23u, "{\"tag\": \"td\", \"data\": {\"class\": \"form-rare\"}, \"content\": {\"tag\": \"span\", \"title\": \"rarely used form\"}}");
            MATCH_SE2(0x38u, "{\"tag\": \"td\", \"data\": {\"class\": \"");
        } else if (t1 == 'r') {
            MATCH_SE2(0x39u, "{\"tag\": \"tr\", \"data\": {\"content\": \"forms-header-row\"}, \"content\": [{\"tag\": \"th\"}, ");
            MATCH_SE2(0x3Au, "{\"tag\": \"tr\", \"content\": [");
        } else if (t1 == 'a') {
            MATCH_SE2(0x3Bu, "{\"tag\": \"table\", \"content\": [");
        }
    } else if (t == 'u') {
        MATCH_SE2(0x51u, "{\"tag\": \"ul\", \"lang\": \"ja\", \"data\": {\"content\": \"sense-groups\"}, \"content\": [");
        MATCH_SE2(0x58u, "{\"tag\": \"ul\", \"lang\": \"ja\", \"data\": {\"content\": \"sense-groups\"}, \"content\": {");
        MATCH_SE1(0x0Bu, "{\"tag\": \"ul\", \"data\": {\"content\": \"glossary\"}, \"content\": ");
        MATCH_SE1(0x1Cu, "{\"tag\": \"ul\", \"content\": [");
    } else if (t == 'o') {
        MATCH_SE1(0x1Du, "{\"tag\": \"ol\", \"content\": [");
    } else if (t == 'i') {
        MATCH_SE2(0x3Eu, "{\"tag\": \"img\", \"path\": \"");
    }
    *out_code1 = 0x1Eu;
    *out_code2 = 0u;
    return 9u;
}

static inline __attribute__((always_inline)) uint32_t match_spaced_ext_sc_token(
    const uint8_t ch,
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code1,
    uint8_t* const out_code2
) {
    if (ch == '{') {
        /* "{\"tag\": " = 0x203a22676174227bULL, p[8] == '"' */
        if (rem >= 9u && load_u64_unaligned(p) == 0x203a22676174227bULL && p[8] == '"') {
            if (rem >= 22u) {
                const uint8_t t = p[9];
                if (t == 'r') {
                    if (rem >= 28u && bytes_equal_lit(p + 9, "ruby\", \"content\": [", 19u)) { *out_code1 = 0x03u; *out_code2 = 0u; return 28u; }
                    if (rem >= 26u && bytes_equal_lit(p + 9, "rt\", \"content\": \"", 17u)) { *out_code1 = 0x05u; *out_code2 = 0u; return 26u; }
                } else if (t == 'l' && p[15] == 'c' && rem >= 26u && bytes_equal_lit(p + 9, "li\", \"content\": \"", 17u)) {
                    *out_code1 = 0x04u;
                    *out_code2 = 0u;
                    return 26u;
                } else if (t == 'd') {
                    const uint8_t k = p[16];
                    if (k == 'd' && rem >= 36u && p[26] == 'o') {
                        if (bytes_equal_lit(p + 9, "div\", \"data\": {\"content\": \"", 27u)) {
                            const uint8_t c0 = rem > 36u ? p[36] : 0u;
                            if (c0 == 's') {
                                if (rem >= 63u && bytes_equal_lit(p + 36, "sense-group\"}, \"content\": [", 27u)) { *out_code1 = 0x06u; *out_code2 = 0u; return 63u; }
                                if (rem >= 56u && bytes_equal_lit(p + 36, "sense\"}, \"content\": ", 20u)) { *out_code1 = 0x08u; *out_code2 = 0u; return 56u; }
                            } else if (c0 == 'e') {
                                if (rem >= 61u && bytes_equal_lit(p + 36, "extra-info\"}, \"content\": ", 25u)) { *out_code1 = 0x0Cu; *out_code2 = 0u; return 61u; }
                                if (rem >= 111u && bytes_equal_lit(p + 36, "example-sentence-a\"}, \"content\": {\"tag\": \"span\", \"lang\": \"ja\", \"content\": [", 75u)) { *out_code1 = 0x1Fu; *out_code2 = 0x4Cu; return 111u; }
                                if (rem >= 70u && bytes_equal_lit(p + 36, "example-sentence-a\"}, \"content\": {", 34u)) { *out_code1 = 0x0Fu; *out_code2 = 0u; return 70u; }
                                if (rem >= 69u && bytes_equal_lit(p + 36, "example-sentence-b\"}, \"content\": ", 33u)) { *out_code1 = 0x10u; *out_code2 = 0u; return 69u; }
                            } else if (c0 == 'f') {
                                if (rem >= 57u && bytes_equal_lit(p + 36, "forms\"}, \"content\": [", 21u)) { *out_code1 = 0x0Eu; *out_code2 = 0u; return 57u; }
                            }
                            if (c0 != 'a' && c0 != 'x') {
                                *out_code1 = 0x17u;
                                *out_code2 = 0u;
                                return 36u;
                            }
                        }
                    } else if (k == 'c') {
                        MATCH_SE2(0x4Au, "{\"tag\": \"div\", \"content\": {\"tag\": \"div\", \"data\": {\"class\": \"extra-box\", \"content\": \"xref\"}, \"content\": [");
                        MATCH_SE2(0x4Bu, "{\"tag\": \"div\", \"content\": {\"tag\": \"div\", \"data\": {\"class\": \"extra-box\", \"content\": \"");
                        MATCH_SE2(0x29u, "{\"tag\": \"div\", \"content\": [");
                    }
                } else if (t == 's') {
                    const uint8_t k = p[17];
                    if (k == 'c') {
                        MATCH_SE2(0x34u, "{\"tag\": \"span\", \"content\": ");
                    } else if (k == 't') {
                        if (rem > 26u && p[26] == 'n') {
                            MATCH_SE2(0x20u, "{\"tag\": \"span\", \"title\": \"noun (common) (futsuumeishi)\", \"data\": {\"class\": \"tag\", \"code\": \"n\", \"content\": \"part-of-speech-info\"}, \"content\": \"noun\"}");
                        } else if (rem > 26u && p[26] == 's') {
                            MATCH_SE2(0x22u, "{\"tag\": \"span\", \"title\": \"spelling and reading variants\", \"data\": {\"class\": \"tag\", \"content\": \"forms-label\"}, \"content\": \"forms\"}");
                        }
                        MATCH_SE1(0x16u, "{\"tag\": \"span\", \"title\": \"");
                    } else if (k == 'l') {
                        if (rem >= 26u && bytes_equal_lit(p + 9, "span\", \"lang\": \"", 16u)) {
                            const uint8_t l0 = p[25];
                            if (l0 == 'e') {
                                if (rem >= 83u && bytes_equal_lit(p + 25, "en\", \"data\": {\"content\": \"reference-label\"}, \"content\": \"", 57u)) { *out_code1 = 0x1Fu; *out_code2 = 0x50u; return 82u; }
                                if (rem >= 31u && bytes_equal_lit(p + 25, "en\", ", 5u)) { *out_code1 = 0x1Fu; *out_code2 = 0x32u; return 30u; }
                            } else if (l0 == 'j') {
                                if (rem >= 42u && bytes_equal_lit(p + 25, "ja\", \"content\": [", 17u)) { *out_code1 = 0x1Fu; *out_code2 = 0x55u; return 42u; }
                            }
                            *out_code1 = 0x1Fu;
                            *out_code2 = 0x33u;
                            return 25u;
                        }
                    } else if (k == 'd') {
                        MATCH_SE1(0x11u, "{\"tag\": \"span\", \"data\": {\"content\": \"example-keyword\"}, \"content\": ");
                        if (rem >= 62u && p[27] == 'l') {
                            MATCH_SE2(0x59u, "{\"tag\": \"span\", \"data\": {\"class\": \"form-special\"}, \"content\": \"");
                        }
                        if (rem > 37u && p[37] != 'a') {
                            MATCH_SE1(0x18u, "{\"tag\": \"span\", \"data\": {\"content\": \"");
                        }
                    }
                } else if (t == 'u') {
                    MATCH_SE1(0x0Bu, "{\"tag\": \"ul\", \"data\": {\"content\": \"glossary\"}, \"content\": ");
                    MATCH_SE1(0x1Cu, "{\"tag\": \"ul\", \"content\": [");
                } else if (t == 'a') {
                    if (p[14] == 'h') {
                        if (rem >= 23u && bytes_equal_lit(p + 9, "a\", \"href\": \"", 13u)) {
                            const uint8_t h0 = p[22];
                            if (h0 == '?' && rem >= 29u && bytes_equal_lit(p + 22, "?query=", 7u)) { *out_code1 = 0x14u; *out_code2 = 0u; return 29u; }
                            if (h0 == 'h') {
                                if (rem >= 72u && bytes_equal_lit(p + 22, "https://www.edrdg.org/jmwsgi/entr.py?svc=jmdict&q=", 50u)) { *out_code1 = 0x12u; *out_code2 = 0u; return 72u; }
                                if (rem >= 60u && bytes_equal_lit(p + 22, "https://tatoeba.org/en/sentences/show/", 38u)) { *out_code1 = 0x13u; *out_code2 = 0u; return 60u; }
                            }
                            *out_code1 = 0x1Fu;
                            *out_code2 = 0x36u;
                            return 22u;
                        }
                    } else if (p[14] == 'l') {
                        MATCH_SE2(0x37u, "{\"tag\": \"a\", \"lang\": \"ja\", \"href\": \"?query=");
                    }
                }
                return match_spaced_ext_tag_slow(p, rem, out_code1, out_code2);
            }
            *out_code1 = 0x1Eu;
            *out_code2 = 0u;
            return 9u;
        }
        return 0u;
    }
    /* ch == '}' : "}, \"cont" = 0x746e6f6322202c7dULL, "ent\": " */
    if (rem >= 14u && load_u64_unaligned(p) == 0x746e6f6322202c7dULL &&
        load_u32_unaligned(p + 8) == 0x22746e65U && p[12] == ':' && p[13] == ' ') {
        *out_code2 = 0u;
        if (rem >= 15u && p[14] == '"') { *out_code1 = 0x19u; return 15u; }
        if (rem >= 15u && p[14] == '[') { *out_code1 = 0x1Au; return 15u; }
        *out_code1 = 0x1Bu;
        return 14u;
    }
    return 0u;
}

/* Followups apply only to unescaped string bodies. Return the limit on a
 * control byte, escape, or missing closing quote. Never load past the probe. */
static inline __attribute__((always_inline)) uint32_t find_spaced_followup_quote(
    const uint8_t* g, uint32_t pos, uint32_t limit
) {
#if defined(__wasm_simd128__)
    const v128_t quote = wasm_i8x16_splat('"');
    const v128_t backslash = wasm_i8x16_splat('\\');
    const v128_t space = wasm_i8x16_splat(0x20);
    while (limit - pos >= 16u) {
        const v128_t bytes = wasm_v128_load(g + pos);
        const v128_t stop = wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(bytes, quote), wasm_i8x16_eq(bytes, backslash)),
            wasm_u8x16_lt(bytes, space)
        );
        const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(stop);
        if (mask != 0u) {
            pos += (uint32_t)__builtin_ctz(mask);
            return g[pos] == '"' ? pos : limit;
        }
        pos += 16u;
    }
#endif
    while (pos < limit) {
        const uint8_t c = g[pos];
        if (c == '"') { return pos; }
        if (c < 0x20u || c == '\\') { return limit; }
        ++pos;
    }
    return limit;
}

static inline int has_spaced_ext_followup(uint8_t code1, uint8_t code2) {
    return code1 == 0x16u || code1 == 0x14u || code1 == 0x12u || code1 == 0x13u ||
        (code1 == 0x1Fu && (code2 == 0x3Eu || code2 == 0x33u || code2 == 0x36u || code2 == 0x37u || code2 == 0x30u || code2 == 0x4Du));
}

static inline void try_emit_spaced_ext_followup(
    const uint8_t* const g,
    const uint32_t glossary_len,
    uint32_t* const io_i,
    uint8_t** const io_dst,
    const uint8_t code1,
    const uint8_t code2
) {
    if (code1 == 0x1Fu && code2 == 0x30u) {
        const uint32_t start = *io_i;
        const uint32_t limit = glossary_len - start > 48u ? start + 48u : glossary_len;
        uint32_t p = start;
        while (p < limit) {
            const uint8_t c = g[p];
            if (c < 0x20u) { return; }
            if (c == '\\') {
                if (p + 1u >= limit || g[p + 1u] != '"') { return; }
                p += 2u;
                continue;
            }
            if (c == '"') { break; }
            ++p;
        }
        if (p >= limit || g[p] != '"') { return; }
        static const char k_sense_prefix[] = "\"}, \"data\": {\"content\": \"sense";
        const uint32_t plen = (uint32_t)(sizeof(k_sense_prefix) - 1u);
        if (glossary_len - p < plen || !bytes_equal_lit(g + p, k_sense_prefix, plen)) { return; }
        const uint32_t after_p = p + plen;
        const uint32_t after_rem = glossary_len - after_p;
        static const char k_sense_grp_rest[] = "-group\"}, \"content\": [";
        static const char k_sense_arr_rest[] = "\"}, \"content\": [";
        const uint32_t glen = (uint32_t)(sizeof(k_sense_grp_rest) - 1u);
        const uint32_t alen = (uint32_t)(sizeof(k_sense_arr_rest) - 1u);
        uint8_t ext_code = 0u;
        uint32_t total_len = 0u;
        if (after_rem >= glen && g[after_p] == '-' && bytes_equal_lit(g + after_p, k_sense_grp_rest, glen)) {
            ext_code = 0x54u;
            total_len = plen + glen;
        } else if (after_rem >= alen && bytes_equal_lit(g + after_p, k_sense_arr_rest, alen - 1u)) {
            const uint8_t opener = g[after_p + alen - 1u];
            if (opener == '[') {
                ext_code = 0x56u;
                total_len = plen + alen;
            } else if (opener == '{') {
                ext_code = 0x57u;
                total_len = plen + alen;
            }
        }
        if (ext_code == 0u) { return; }
        uint8_t* dst = *io_dst;
        const uint32_t val_len = p - start;
        if (val_len > 0u) {
            copy_term_span(dst, g + start, val_len);
            dst += val_len;
        }
        *dst++ = 0x1Fu;
        *dst++ = ext_code;
        *io_i = p + total_len;
        *io_dst = dst;
        return;
    }
    const int is_image = code1 == 0x1Fu && code2 == 0x3Eu;
    const uint32_t start = *io_i;
    const uint32_t probe = is_image ? 64u : 192u;
    const uint32_t limit = glossary_len - start > probe ? start + probe : glossary_len;
    uint32_t p = find_spaced_followup_quote(g, start, limit);
    if (p == limit) { return; }
    const uint32_t rem = glossary_len - p;
    if (is_image) {
        static const char k_img_tail[] = "\", \"width\": 80, \"height\": 100, \"sizeUnits\": \"px\", \"collapsible\": false, \"collapsed\": false, \"background\": false}";
        const uint32_t tlen = (uint32_t)(sizeof(k_img_tail) - 1u);
        if (rem < tlen || !bytes_equal_lit(g + p, k_img_tail, tlen)) { return; }
        uint8_t* dst = *io_dst;
        const uint32_t path_len = p - start;
        if (path_len > 0u) {
            copy_term_span(dst, g + start, path_len);
            dst += path_len;
        }
        *dst++ = 0x1Fu;
        *dst++ = 0x42u;
        *io_i = p + tlen;
        *io_dst = dst;
        return;
    }
    if (code1 == 0x14u || (code1 == 0x1Fu && (code2 == 0x37u || code2 == 0x4Du))) {
        static const char k_wc_pr[] = "&wildcards=off&primary_reading=";
        const uint32_t wlen = (uint32_t)(sizeof(k_wc_pr) - 1u);
        if (p - start >= wlen) {
            const uint32_t scan_end = p - wlen;
            for (uint32_t q = start; q <= scan_end; ++q) {
                if (g[q] == '&' && bytes_equal_lit(g + q, k_wc_pr, wlen)) {
                    uint8_t* dst = *io_dst;
                    const uint32_t qlen = q - start;
                    if (qlen > 0u) {
                        copy_term_span(dst, g + start, qlen);
                        dst += qlen;
                    }
                    *dst++ = 0x1Fu;
                    *dst++ = 0x4Eu;
                    const uint32_t rstart = q + wlen;
                    const uint32_t rlen = p - rstart;
                    if (rlen > 0u) {
                        copy_term_span(dst, g + rstart, rlen);
                        dst += rlen;
                    }
                    if (rem >= 15u && bytes_equal_lit(g + p, "\", \"content\": ", 14u) && (g[p + 14u] == '"' || g[p + 14u] == '[')) {
                        *dst++ = 0x1Fu;
                        *dst++ = g[p + 14u] == '"' ? 0x43u : 0x44u;
                        *io_i = p + 15u;
                    } else {
                        *io_i = p;
                    }
                    *io_dst = dst;
                    return;
                }
            }
        }
    }
    if (code1 == 0x16u) {
        static const char k_tag_code[] = "\", \"data\": {\"class\": \"tag\", \"code\": \"";
        const uint32_t tlen = (uint32_t)(sizeof(k_tag_code) - 1u);
        if (rem >= tlen && bytes_equal_lit(g + p, k_tag_code, tlen)) {
            uint8_t* dst = *io_dst;
            const uint32_t title_len = p - start;
            if (title_len > 0u) {
                copy_term_span(dst, g + start, title_len);
                dst += title_len;
            }
            *dst++ = 0x1Fu;
            *dst++ = 0x45u;
            p += tlen;
            const uint32_t limit2 = glossary_len - p > 32u ? p + 32u : glossary_len;
            const uint32_t p2 = find_spaced_followup_quote(g, p, limit2);
            if (p2 < limit2) {
                const uint32_t rem2 = glossary_len - p2;
                if (rem2 >= 40u) {
                    static const char k_pos_tail[] = "\", \"content\": \"part-of-speech-info\"}, \"content\": \"";
                    static const char k_misc_tail[] = "\", \"content\": \"misc-info\"}, \"content\": \"";
                    static const char k_field_tail[] = "\", \"content\": \"field-info\"}, \"content\": \"";
                    static const char k_dial_tail[] = "\", \"content\": \"dialect-info\"}, \"content\": \"";
                    const uint8_t k2 = g[p2 + 15u];
                    const char* tail = 0;
                    uint32_t tail_len = 0u;
                    uint8_t tail_code = 0u;
                    if (k2 == 'p') {
                        tail = k_pos_tail;
                        tail_len = (uint32_t)(sizeof(k_pos_tail) - 1u);
                        tail_code = 0x46u;
                    } else if (k2 == 'm') {
                        tail = k_misc_tail;
                        tail_len = (uint32_t)(sizeof(k_misc_tail) - 1u);
                        tail_code = 0x47u;
                    } else if (k2 == 'f') {
                        tail = k_field_tail;
                        tail_len = (uint32_t)(sizeof(k_field_tail) - 1u);
                        tail_code = 0x48u;
                    } else if (k2 == 'd') {
                        tail = k_dial_tail;
                        tail_len = (uint32_t)(sizeof(k_dial_tail) - 1u);
                        tail_code = 0x49u;
                    }
                    if (tail_code != 0u && rem2 >= tail_len && bytes_equal_lit(g + p2, tail, tail_len)) {
                        const uint32_t code_len = p2 - p;
                        if (code_len > 0u) {
                            copy_term_span(dst, g + p, code_len);
                            dst += code_len;
                        }
                        *dst++ = 0x1Fu;
                        *dst++ = tail_code;
                        p = p2 + tail_len;
                    }
                }
            }
            *io_i = p;
            *io_dst = dst;
            return;
        }
        static const char k_form_special[] = "\", \"data\": {\"class\": \"form-special\"}, \"content\": \"";
        const uint32_t fslen = (uint32_t)(sizeof(k_form_special) - 1u);
        if (rem >= fslen && bytes_equal_lit(g + p, k_form_special, fslen)) {
            uint8_t* dst = *io_dst;
            const uint32_t title_len = p - start;
            if (title_len > 0u) {
                copy_term_span(dst, g + start, title_len);
                dst += title_len;
            }
            *dst++ = 0x1Fu;
            *dst++ = 0x5Bu;
            *io_i = p + fslen;
            *io_dst = dst;
            return;
        }
    }
    if (code1 == 0x12u) {
        static const char k_jmdict_end[] = "\", \"content\": \"JMdict\"}}]}]";
        const uint32_t jlen = (uint32_t)(sizeof(k_jmdict_end) - 1u);
        if (rem >= jlen && bytes_equal_lit(g + p, k_jmdict_end, jlen)) {
            uint8_t* dst = *io_dst;
            const uint32_t val_len = p - start;
            if (val_len > 0u) {
                copy_term_span(dst, g + start, val_len);
                dst += val_len;
            }
            *dst++ = 0x1Fu;
            *dst++ = 0x4Fu;
            *io_i = p + jlen;
            *io_dst = dst;
            return;
        }
    }
    if (rem >= 15u && bytes_equal_lit(g + p, "\", \"content\": ", 14u) && (g[p + 14u] == '"' || g[p + 14u] == '[')) {
        uint8_t* dst = *io_dst;
        const uint32_t val_len = p - start;
        if (val_len > 0u) {
            copy_term_span(dst, g + start, val_len);
            dst += val_len;
        }
        *dst++ = 0x1Fu;
        *dst++ = g[p + 14u] == '"' ? 0x43u : 0x44u;
        *io_i = p + 15u;
        *io_dst = dst;
    }
}

#undef MATCH_SE1
#undef MATCH_SE2

/* Cold matcher for content-first extended (marker 0x06) tokens starting with ','. */
static __attribute__((noinline)) uint32_t match_content_first_ext_comma_slow(
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code1,
    uint8_t* const out_code2
) {
    *out_code2 = 0u;
    const uint8_t k = p[2];
    if (k == 't') {
        if (load_u64_unaligned(p) == 0x223a22676174222cULL) {
            const uint8_t t = p[8];
            if (t == 'a' && p[9] == '"' && p[10] == '}') { *out_code1 = 0x1Fu; *out_code2 = 0x24u; return 11u; }
            if (rem >= 12u) {
                if (t == 'u' && p[9] == 'l' && p[10] == '"' && p[11] == '}') { *out_code1 = 0x1Du; return 12u; }
                if (t == 't' && p[10] == '"' && p[11] == '}') {
                    const uint8_t t1 = p[9];
                    if (t1 == 'd') { *out_code1 = 0x1Fu; *out_code2 = 0x21u; return 12u; }
                    if (t1 == 'h') { *out_code1 = 0x1Fu; *out_code2 = 0x22u; return 12u; }
                    if (t1 == 'r') { *out_code1 = 0x1Fu; *out_code2 = 0x23u; return 12u; }
                }
                if (t == 's' && rem >= 14u && bytes_equal_lit(p + 8, "span\"}", 6u)) { *out_code1 = 0x1Fu; *out_code2 = 0x20u; return 14u; }
            }
        } else if (rem >= 30u && bytes_equal_lit(p, ",\"type\":\"structured-content\"}]", 30u)) {
            *out_code1 = 0x07u;
            return 30u;
        }
        return 0u;
    }
    if (k == 'd') {
        if (rem >= 20u && bytes_equal_lit(p, ",\"data\":{\"content\":\"", 20u)) {
            const uint8_t d = rem > 20u ? p[20] : 0u;
            if (d == 'g' && rem >= 89u && bytes_equal_lit(p + 20, "glossary\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"circle\"},\"tag\":\"ul\"}", 69u)) {
                *out_code1 = 0x06u;
                return 89u;
            }
            if (d == 'r') {
                if (rem >= 94u && bytes_equal_lit(p + 20, "references\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"'\xE2\x9E\xA1\xEF\xB8\x8F '\"},\"tag\":\"ul\"}", 74u)) {
                    *out_code1 = 0x16u;
                    return 94u;
                }
                if (rem >= 98u && bytes_equal_lit(p + 20, "refGlosses\"},\"style\":{\"fontSize\":\"65%\",\"verticalAlign\":\"middle\"},\"tag\":\"span\"}", 78u)) {
                    *out_code1 = 0x17u;
                    return 98u;
                }
            }
            if (d == 'f' && rem >= 47u && bytes_equal_lit(p + 20, "formsTable\"},\"tag\":\"table\"}", 27u)) {
                *out_code1 = 0x18u;
                return 47u;
            }
            if (d == 'n' && rem >= 87u && bytes_equal_lit(p + 20, "notes\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"'\xF0\x9F\x93\x9D '\"},\"tag\":\"ul\"}", 67u)) {
                *out_code1 = 0x19u;
                return 87u;
            }
            if (d == 's' && rem >= 97u && bytes_equal_lit(p + 20, "sourceLanguages\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"'\xF0\x9F\x8C\x90 '\"},\"tag\":\"ul\"}", 77u)) {
                *out_code1 = 0x1Au;
                return 97u;
            }
            *out_code1 = 0x1Bu;
            return 20u;
        }
        return 0u;
    }
    if (k == 's') {
        if (bytes_equal_lit(p, ",\"style\":{\"", 11u)) {
            const uint8_t s = rem > 11u ? p[11] : 0u;
            if (s == 't') {
                if (rem >= 43u && bytes_equal_lit(p + 11, "textAlign\":\"center\"},\"tag\":\"th\"}", 32u)) { *out_code1 = 0x13u; return 43u; }
                if (rem >= 43u && bytes_equal_lit(p + 11, "textAlign\":\"center\"},\"tag\":\"td\"}", 32u)) { *out_code1 = 0x14u; return 43u; }
                if (rem >= 41u && bytes_equal_lit(p + 11, "textAlign\":\"left\"},\"tag\":\"td\"}", 30u)) { *out_code1 = 0x15u; return 41u; }
                if (rem >= 29u && bytes_equal_lit(p + 11, "textAlign\":\"left\"}", 18u)) { *out_code1 = 0x1Fu; *out_code2 = 0x2Bu; return 29u; }
            }
            if (s == 'f' && rem >= 28u && bytes_equal_lit(p + 11, "fontSize\":\"130%\"}", 17u)) { *out_code1 = 0x1Fu; *out_code2 = 0x25u; return 28u; }
            *out_code1 = 0x1Eu;
            return 11u;
        }
        return 0u;
    }
    if (k == 'l') {
        if (rem >= 23u && bytes_equal_lit(p, ",\"lang\":\"ja\",\"tag\":\"a\"}", 23u)) { *out_code1 = 0x11u; return 23u; }
        if (rem >= 39u && bytes_equal_lit(p, ",\"lang\":\"en\",\"style\":{\"listStyleType\":\"", 39u)) { *out_code1 = 0x1Cu; return 39u; }
        if (rem >= 12u && bytes_equal_lit(p, ",\"lang\":\"", 9u) && p[11] == '"') {
            const uint8_t l0 = p[9];
            const uint8_t l1 = p[10];
            if (l0 == 'j' && l1 == 'a') { *out_code1 = 0x1Fu; *out_code2 = 0x2Cu; return 12u; }
            if (l0 == 'e' && l1 == 'n') { *out_code1 = 0x1Fu; *out_code2 = 0x2Du; return 12u; }
            if (l0 == 'd' && l1 == 'e') { *out_code1 = 0x1Fu; *out_code2 = 0x2Eu; return 12u; }
            if (l0 == 'f' && l1 == 'r') { *out_code1 = 0x1Fu; *out_code2 = 0x2Fu; return 12u; }
        }
        return 0u;
    }
    if (k == 'h') {
        if (rem >= 16u && bytes_equal_lit(p, ",\"href\":\"?query=", 16u)) { *out_code1 = 0x12u; return 16u; }
        return 0u;
    }
    return 0u;
}

/* Matches content-first extended tokens (marker 0x06) starting at '{', ',', '\\', or '&'. */
static inline __attribute__((always_inline)) uint32_t match_content_first_ext_sc_token(
    const uint8_t ch,
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code1,
    uint8_t* const out_code2
) {
    *out_code2 = 0u;
    if (ch == '{') {
        if (rem >= 12u && load_u64_unaligned(p) == 0x6e65746e6f63227bULL &&
            p[8] == 't' && p[9] == '"' && p[10] == ':') {
            const uint8_t next = p[11];
            if (next == '"') { *out_code1 = 0x03u; return 12u; }
            if (next == '{') {
                if (rem >= 43u && bytes_equal_lit(p + 12, "\"content\":[\"see: \",{\"content\":\"", 31u)) {
                    *out_code1 = 0x1Fu;
                    *out_code2 = 0x2Au;
                    return 43u;
                }
                *out_code1 = 0x04u;
                return 12u;
            }
            if (next == '[') {
                if (rem >= 32u && bytes_equal_lit(p + 12, "\"see: \",{\"content\":\"", 20u)) {
                    *out_code1 = 0x1Fu;
                    *out_code2 = 0x29u;
                    return 32u;
                }
                *out_code1 = 0x05u;
                return 12u;
            }
        }
        return 0u;
    }
    if (ch == '\\') {
        if (rem >= 20u && bytes_equal_lit(p, "\\u0026wildcards=off\"", 20u)) {
            if (rem >= 43u && bytes_equal_lit(p + 20, ",\"lang\":\"ja\",\"tag\":\"a\"}", 23u)) {
                *out_code1 = 0x1Fu;
                *out_code2 = 0x27u;
                return 43u;
            }
            *out_code1 = 0x1Fu;
            *out_code2 = 0x28u;
            return 20u;
        }
        return 0u;
    }
    if (ch == '&') {
        if (rem >= 15u && bytes_equal_lit(p, "&wildcards=off\"", 15u)) {
            *out_code1 = 0x1Fu;
            *out_code2 = 0x26u;
            return 15u;
        }
        return 0u;
    }
    /* ch == ',' */
    if (rem < 11u || p[1] != '"') { return 0u; }
    /* Hot inline check for ,\"tag\":\"li\"} plus JMdict compound continuations. */
    if (rem >= 12u && load_u64_unaligned(p) == 0x223a22676174222cULL &&
        load_u32_unaligned(p + 8) == 0x7d22696cU) {
        if (rem >= 25u && p[12] == ',' && p[13] == '{' &&
            bytes_equal_lit(p + 12, ",{\"content\":\"", 13u)) {
            *out_code1 = 0x0Bu;
            return 25u;
        }
        if (rem >= 132u && p[12] == ']' &&
            bytes_equal_lit(p + 12, "],\"data\":{\"content\":\"glossary\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"circle\"},\"tag\":\"ul\"},\"type\":\"structured-content\"}]", 120u)) {
            *out_code1 = 0x0Cu;
            return 132u;
        }
        if (rem >= 131u && p[12] == ',' &&
            bytes_equal_lit(p + 12, ",\"data\":{\"content\":\"glossary\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"circle\"},\"tag\":\"ul\"},\"type\":\"structured-content\"}]", 119u)) {
            *out_code1 = 0x0Eu;
            return 131u;
        }
        *out_code1 = 0x08u;
        return 12u;
    }
    return match_content_first_ext_comma_slow(p, rem, out_code1, out_code2);
}

/* RFC-8259 1-byte structured-content JSON tokenization inside raw-v6.
 * Control bytes 0x01..0x08, 0x0B, 0x0C, 0x0E..0x1F can never appear
 * unescaped in valid RFC-8259 UTF-8 JSON. Marker byte 0x01 selects the
 * compact table, 0x02 selects the spaced table, 0x03 selects content-first,
 * 0x04 selects spaced-ext, 0x05 selects compact-ext, and 0x06 selects
 * content-first-ext. Any disallowed raw control byte aborts tokenization. */
static uint32_t encode_structured_content_glossary_tokens(
    const uint8_t* const g,
    const uint32_t glossary_len,
    uint8_t* const out_start,
    const uint8_t* expr_ptr,
    uint32_t expr_len
) {
    if (glossary_len < 64u || g[0] != '[' || g[1] != '{') {
        return 0u;
    }
    if (glossary_len >= 105u && g[2] == '"' && g[3] == 't' && g[9] == '"') {
        const uint32_t wty_len = try_encode_wty_sc_glossary_row(g, glossary_len, out_start, expr_ptr, expr_len);
        if (wty_len > 0u) { return wty_len; }
    }
    int mode = 0; /* 0 = compact type-first, 1 = spaced type-first, 2 = compact content-first ext */
    uint32_t i = 0u;
    uint8_t* dst = out_start;
    if (bytes_equal_lit(g, "[{\"content\":", 12u) && (g[12] == '{' || g[12] == '[')) {
        mode = 2;
        *dst++ = 0x06u;
        if (g[12] == '{' && glossary_len >= 36u && bytes_equal_lit(g + 12, "{\"content\":[{\"content\":\"", 24u)) {
            *dst++ = 0x01u;
            i = 36u;
        } else if (g[12] == '{' && glossary_len >= 35u && bytes_equal_lit(g + 12, "{\"content\":{\"content\":\"", 23u)) {
            *dst++ = 0x02u;
            i = 35u;
        } else {
            *dst++ = g[12] == '{' ? 0x0Fu : 0x10u;
            i = 13u;
        }
    } else if (bytes_equal_lit(g, "[{\"type\": \"structured-content\", \"content\": ", 43u)) {
        mode = 1;
        *dst++ = 0x04u;
        if (g[43] == '[') {
            *dst++ = 0x01u;
            i = 44u;
        } else {
            *dst++ = 0x02u;
            i = 43u;
        }
    } else if (bytes_equal_lit(g, "[{\"type\":\"structured-content\",\"content\":", 40u)) {
        *dst++ = 0x05u;
        if (g[40] == '[') {
            *dst++ = 0x01u;
            i = 41u;
        } else {
            *dst++ = 0x02u;
            i = 40u;
        }
    } else {
        return 0u;
    }

#if defined(__wasm_simd128__)
    const v128_t v_0x20 = wasm_i8x16_splat(0x20);
    const v128_t v_lbrace = wasm_i8x16_splat('{');
    const v128_t v_rbrace = wasm_i8x16_splat('}');
    const v128_t v_comma = wasm_i8x16_splat(',');
    const v128_t v_quote = wasm_i8x16_splat('"');
    const v128_t v_bslash = wasm_i8x16_splat('\\');

    if (mode == 2) {
        while (i + 17u <= glossary_len) {
            while (i < glossary_len) {
                const uint8_t c0 = g[i];
                if (c0 == '{' || c0 == '\\') {
                    uint8_t code1 = 0u;
                    uint8_t code2 = 0u;
                    const uint32_t consumed = match_content_first_ext_sc_token(c0, g + i, glossary_len - i, &code1, &code2);
                    if (consumed == 0u) { break; }
                    *dst++ = code1;
                    if (code2 != 0u) { *dst++ = code2; }
                    i += consumed;
                    continue;
                }
                if (c0 == ',') {
                    if (i + 1u < glossary_len && g[i + 1u] == '{') {
                        *dst++ = ',';
                        ++i;
                        continue;
                    }
                    uint8_t code1 = 0u;
                    uint8_t code2 = 0u;
                    const uint32_t consumed = match_content_first_ext_sc_token(',', g + i, glossary_len - i, &code1, &code2);
                    if (consumed == 0u) { break; }
                    *dst++ = code1;
                    if (code2 != 0u) { *dst++ = code2; }
                    i += consumed;
                    continue;
                }
                if (c0 == ']' && i + 1u < glossary_len && g[i + 1u] == ',') {
                    *dst++ = ']';
                    ++i;
                    continue;
                }
                break;
            }
            if (i + 17u > glossary_len) { break; }
            const v128_t v = wasm_v128_load(g + i);
            const v128_t v_next1 = wasm_v128_load(g + i + 1u);
            wasm_v128_store(dst, v);
            const v128_t is_hit = wasm_v128_or(
                wasm_v128_or(wasm_u8x16_lt(v, v_0x20), wasm_i8x16_eq(v, v_bslash)),
                wasm_v128_or(
                    wasm_i8x16_eq(v, v_lbrace),
                    wasm_v128_and(wasm_i8x16_eq(v, v_comma), wasm_i8x16_eq(v_next1, v_quote))
                )
            );
            uint32_t mask = (uint32_t)wasm_i8x16_bitmask(is_hit);
            if (mask == 0u) {
                dst += 16u;
                i += 16u;
                continue;
            }
            int matched = 0;
            while (mask != 0u) {
                const uint32_t bit = (uint32_t)__builtin_ctz(mask);
                mask &= mask - 1u;
                const uint8_t ch = g[i + bit];
                if (ch < 0x20u) {
                    if (ch != 0x09u && ch != 0x0Au && ch != 0x0Du) { return 0u; }
                    continue;
                }
                uint8_t code1 = 0u;
                uint8_t code2 = 0u;
                const uint32_t consumed = match_content_first_ext_sc_token(ch, g + i + bit, glossary_len - (i + bit), &code1, &code2);
                if (consumed != 0u) {
                    dst[bit] = code1;
                    if (code2 != 0u) {
                        dst[bit + 1u] = code2;
                        dst += bit + 2u;
                    } else {
                        dst += bit + 1u;
                    }
                    i += bit + consumed;
                    matched = 1;
                    break;
                }
            }
            if (!matched) {
                dst += 16u;
                i += 16u;
            }
        }
    } else if (mode == 1) {
        const v128_t v_t = wasm_i8x16_splat('t');
        const v128_t v_sp = wasm_i8x16_splat(' ');
        while (i + 18u <= glossary_len) {
            while (i < glossary_len) {
                const uint8_t c0 = g[i];
                if (c0 != '{' && c0 != '}') { break; }
                uint8_t code1 = 0u;
                uint8_t code2 = 0u;
                const uint32_t consumed = match_spaced_ext_sc_token(c0, g + i, glossary_len - i, &code1, &code2);
                if (consumed == 0u) { break; }
                *dst++ = code1;
                if (code2 != 0u) { *dst++ = code2; }
                i += consumed;
                if (has_spaced_ext_followup(code1, code2)) {
                    try_emit_spaced_ext_followup(g, glossary_len, &i, &dst, code1, code2);
                }
            }
            if (i + 18u > glossary_len) { break; }
            const v128_t v = wasm_v128_load(g + i);
            const v128_t v_next1 = wasm_v128_load(g + i + 1u);
            const v128_t v_next2 = wasm_v128_load(g + i + 2u);
            wasm_v128_store(dst, v);
            const v128_t is_hit = wasm_v128_or(
                wasm_u8x16_lt(v, v_0x20),
                wasm_v128_or(
                    wasm_v128_and(wasm_v128_and(wasm_i8x16_eq(v, v_lbrace), wasm_i8x16_eq(v_next1, v_quote)), wasm_i8x16_eq(v_next2, v_t)),
                    wasm_v128_and(wasm_v128_and(wasm_i8x16_eq(v, v_rbrace), wasm_i8x16_eq(v_next1, v_comma)), wasm_i8x16_eq(v_next2, v_sp))
                )
            );
            uint32_t mask = (uint32_t)wasm_i8x16_bitmask(is_hit);
            if (mask == 0u) {
                dst += 16u;
                i += 16u;
                continue;
            }
            int matched = 0;
            while (mask != 0u) {
                const uint32_t bit = (uint32_t)__builtin_ctz(mask);
                mask &= mask - 1u;
                const uint8_t ch = g[i + bit];
                if (ch < 0x20u) {
                    if (ch != 0x09u && ch != 0x0Au && ch != 0x0Du) { return 0u; }
                    continue;
                }
                const uint32_t pos = i + bit;
                const uint32_t rem = glossary_len - pos;
                if (ch == '}') {
                    if (rem < 14u || g[pos + 1u] != ',') { continue; }
                } else if (rem < 9u || load_u64_unaligned(g + pos) != 0x203a22676174227bULL) {
                    continue;
                }
                uint8_t code1 = 0u;
                uint8_t code2 = 0u;
                const uint32_t consumed = match_spaced_ext_sc_token(ch, g + pos, rem, &code1, &code2);
                if (consumed != 0u) {
                    dst[bit] = code1;
                    if (code2 != 0u) {
                        dst[bit + 1u] = code2;
                        dst += bit + 2u;
                    } else {
                        dst += bit + 1u;
                    }
                    i += bit + consumed;
                    if (has_spaced_ext_followup(code1, code2)) {
                        try_emit_spaced_ext_followup(g, glossary_len, &i, &dst, code1, code2);
                    }
                    matched = 1;
                    break;
                }
            }
            if (!matched) {
                dst += 16u;
                i += 16u;
            }
        }
    } else {
        while (i + 17u <= glossary_len) {
            while (i < glossary_len) {
                const uint8_t c0 = g[i];
                if (c0 != '{' && c0 != '}') { break; }
                uint8_t code1 = 0u;
                uint8_t code2 = 0u;
                const uint32_t consumed = match_compact_ext_sc_token(c0, g + i, glossary_len - i, &code1, &code2);
                if (consumed == 0u) { break; }
                *dst++ = code1;
                if (code2 != 0u) { *dst++ = code2; }
                i += consumed;
                if (code1 == 0x10u || code1 == 0x0Cu) {
                    try_emit_compact_ext_followup(g, glossary_len, &i, &dst, code1);
                }
            }
            if (i + 17u > glossary_len) { break; }
            const v128_t v = wasm_v128_load(g + i);
            const v128_t v_next1 = wasm_v128_load(g + i + 1u);
            wasm_v128_store(dst, v);
            const v128_t is_hit = wasm_v128_or(
                wasm_u8x16_lt(v, v_0x20),
                wasm_v128_or(
                    wasm_v128_and(wasm_i8x16_eq(v, v_lbrace), wasm_i8x16_eq(v_next1, v_quote)),
                    wasm_v128_and(wasm_i8x16_eq(v, v_rbrace), wasm_i8x16_eq(v_next1, v_comma))
                )
            );
            uint32_t mask = (uint32_t)wasm_i8x16_bitmask(is_hit);
            if (mask == 0u) {
                dst += 16u;
                i += 16u;
                continue;
            }
            int matched = 0;
            while (mask != 0u) {
                const uint32_t bit = (uint32_t)__builtin_ctz(mask);
                mask &= mask - 1u;
                const uint8_t ch = g[i + bit];
                if (ch < 0x20u) {
                    if (ch != 0x09u && ch != 0x0Au && ch != 0x0Du) { return 0u; }
                    continue;
                }
                const uint32_t pos = i + bit;
                const uint32_t rem = glossary_len - pos;
                if (ch == '}') {
                    if (rem < 12u || g[pos + 1u] != ',') { continue; }
                } else if (rem < 8u || load_u64_unaligned(g + pos) != 0x223a22676174227bULL) {
                    continue;
                }
                uint8_t code1 = 0u;
                uint8_t code2 = 0u;
                const uint32_t consumed = match_compact_ext_sc_token(ch, g + pos, rem, &code1, &code2);
                if (consumed != 0u) {
                    dst[bit] = code1;
                    if (code2 != 0u) {
                        dst[bit + 1u] = code2;
                        dst += bit + 2u;
                    } else {
                        dst += bit + 1u;
                    }
                    i += bit + consumed;
                    if (code1 == 0x10u || code1 == 0x0Cu) {
                        try_emit_compact_ext_followup(g, glossary_len, &i, &dst, code1);
                    }
                    matched = 1;
                    break;
                }
            }
            if (!matched) {
                dst += 16u;
                i += 16u;
            }
        }
    }
#endif

    while (i < glossary_len) {
        const uint8_t ch = g[i];
        if (ch < 0x20u) {
            if (ch != 0x09u && ch != 0x0Au && ch != 0x0Du) { return 0u; }
            *dst++ = ch;
            ++i;
            continue;
        }
        if (mode == 2 ? (ch == '{' || ch == ',' || ch == '\\') : (ch == '{' || ch == '}')) {
            if (mode == 2) {
                uint8_t code1 = 0u;
                uint8_t code2 = 0u;
                const uint32_t consumed = match_content_first_ext_sc_token(ch, g + i, glossary_len - i, &code1, &code2);
                if (consumed != 0u) {
                    *dst++ = code1;
                    if (code2 != 0u) { *dst++ = code2; }
                    i += consumed;
                    continue;
                }
            } else {
                uint8_t code1 = 0u;
                uint8_t code2 = 0u;
                const uint32_t consumed = mode == 1 ?
                    match_spaced_ext_sc_token(ch, g + i, glossary_len - i, &code1, &code2) :
                    match_compact_ext_sc_token(ch, g + i, glossary_len - i, &code1, &code2);
                if (consumed != 0u) {
                    *dst++ = code1;
                    if (code2 != 0u) { *dst++ = code2; }
                    i += consumed;
                    if (mode == 0 && (code1 == 0x10u || code1 == 0x0Cu)) {
                        try_emit_compact_ext_followup(g, glossary_len, &i, &dst, code1);
                    } else if (mode == 1 && has_spaced_ext_followup(code1, code2)) {
                        try_emit_spaced_ext_followup(g, glossary_len, &i, &dst, code1, code2);
                    }
                    continue;
                }
            }
        }
        *dst++ = ch;
        ++i;
    }
    return (uint32_t)(dst - out_start);
}

/* Strips insignificant JSON whitespace outside quoted strings for pretty-printed
 * glossaries (e.g. indented multiline structured content) so downstream
 * structured-content tokenization and Zstd block packing work on dense bytes. */
static uint32_t minify_pretty_glossary_json(
    const uint8_t* const src,
    const uint32_t len,
    uint8_t* const out_start,
    int* const out_has_ctrl
) {
    uint8_t* dst = out_start;
    int has_ctrl = 0;
    uint32_t i = 0u;
    while (i < len) {
        const uint8_t c = src[i];
        if (c == '"') {
            *dst++ = '"';
            ++i;
#if defined(__wasm_simd128__)
            const v128_t v_quote = wasm_i8x16_splat('"');
            const v128_t v_bslash = wasm_i8x16_splat('\\');
            const v128_t v_space = wasm_i8x16_splat(0x20);
#endif
            while (i < len) {
#if defined(__wasm_simd128__)
                while (i + 16u <= len) {
                    const uint8_t b0 = src[i];
                    if (b0 == '"' || b0 == '\\' || b0 < 0x20u) { break; }
                    const uint8_t b1 = src[i + 1u];
                    if (b1 == '"' || b1 == '\\' || b1 < 0x20u) { break; }
                    const uint8_t b2 = src[i + 2u];
                    if (b2 == '"' || b2 == '\\' || b2 < 0x20u) { break; }
                    const uint8_t b3 = src[i + 3u];
                    if (b3 == '"' || b3 == '\\' || b3 < 0x20u) { break; }
                    const v128_t v = wasm_v128_load(src + i);
                    const v128_t m = wasm_v128_or(
                        wasm_v128_or(wasm_i8x16_eq(v, v_quote), wasm_i8x16_eq(v, v_bslash)),
                        wasm_u8x16_lt(v, v_space)
                    );
                    if (wasm_v128_any_true(m)) { break; }
                    wasm_v128_store(dst, v);
                    dst += 16u;
                    i += 16u;
                }
                if (i >= len) { break; }
#endif
                const uint8_t sc = src[i];
                if (sc == '"') {
                    *dst++ = '"';
                    ++i;
                    break;
                }
                if (sc == '\\') {
                    *dst++ = '\\';
                    ++i;
                    if (i < len) {
                        const uint8_t esc = src[i];
                        if (esc < 0x20u) { has_ctrl = 1; }
                        *dst++ = esc;
                        ++i;
                    }
                    continue;
                }
                if (sc < 0x20u) { has_ctrl = 1; }
                *dst++ = sc;
                ++i;
            }
            continue;
        }
        if (is_ws(c)) {
            i = skip_ws(src, len, i + 1u);
            continue;
        }
        if (c < 0x20u) { has_ctrl = 1; }
        *dst++ = c;
        ++i;
    }
    *out_has_ctrl = has_ctrl;
    return (uint32_t)(dst - out_start);
}

static int parse_and_copy_json_string_body_slow(
    const uint8_t* src, uint32_t len, uint32_t* io_p,
    uint8_t** io_dst, uint8_t* const dst_end,
    int token_mode
) {
    uint32_t i = *io_p;
    uint8_t* dst = *io_dst;
    while (i < len && dst < dst_end) {
        const uint8_t c = src[i];
        if (c == '"') {
            *dst++ = '"';
            *io_p = i + 1u;
            *io_dst = dst;
            return 1;
        }
        if (c == '\\') {
            if (i + 1u >= len) { return 0; }
            if (token_mode >= 2 && len - i >= 20u && bytes_equal_lit(src + i, "\\u0026wildcards=off\"", 20u)) {
                if (len - i >= 43u && bytes_equal_lit(src + i + 20u, ",\"lang\":\"ja\",\"tag\":\"a\"}", 23u)) {
                    if (token_mode != 3 || (uint32_t)(dst_end - dst) < 2u) { return 0; }
                    dst[0] = 0x1Fu;
                    dst[1] = 0x27u;
                    *io_p = i + 43u;
                    *io_dst = dst + 2u;
                    return 2;
                }
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu;
                dst[1] = 0x28u;
                *io_p = i + 20u;
                *io_dst = dst + 2u;
                return 1;
            }
            const uint8_t escape = src[i + 1u];
            // The bytewise encoder can start a wildcard token at the second
            // byte of an escaped backslash. Preserve its exact bytes and hash.
            if (escape == '\\' && token_mode >= 2 && len - i >= 21u &&
                bytes_equal_lit(src + i + 1u, "\\u0026wildcards=off\"", 20u)) { return 0; }
            if (escape == 'u') {
                if (i + 6u > len || (uint32_t)(dst_end - dst) < 6u) { return 0; }
                for (uint32_t j = i + 2u; j < i + 6u; ++j) {
                    if (!is_hex_digit(src[j])) { return 0; }
                }
                __builtin_memcpy(dst, src + i, 6u);
                dst += 6u;
                i += 6u;
                continue;
            }
            if (
                escape != '"' && escape != '\\' && escape != '/' &&
                escape != 'b' && escape != 'f' && escape != 'n' &&
                escape != 'r' && escape != 't'
            ) { return 0; }
            if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
            dst[0] = '\\';
            dst[1] = escape;
            dst += 2u;
            i += 2u;
            continue;
        }
        if (c < 0x20u) { return 0; }
        if (token_mode == 1) {
            if (c == '{' && len - i >= 9u &&
                load_u64_unaligned(src + i) == 0x203a22676174227bULL && src[i + 8u] == '"') {
                return 0;
            }
            if (c == '}' && len - i >= 14u &&
                load_u64_unaligned(src + i) == 0x746e6f6322202c7dULL &&
                load_u32_unaligned(src + i + 8u) == 0x22746e65U &&
                src[i + 12u] == ':' && src[i + 13u] == ' ') {
                return 0;
            }
        } else if (token_mode >= 2) {
            if (c == '{') {
                uint8_t c1 = 0u, c2 = 0u;
                if (match_content_first_ext_sc_token('{', src + i, len - i, &c1, &c2) != 0u) { return 0; }
            } else if (c == ',' && i + 1u < len && src[i + 1u] == '"') {
                uint8_t c1 = 0u, c2 = 0u;
                if (match_content_first_ext_sc_token(',', src + i, len - i, &c1, &c2) != 0u) { return 0; }
            }
        }
        *dst++ = c;
        ++i;
    }
    return 0;
}

static inline __attribute__((always_inline)) int parse_and_copy_json_string_body(
    const uint8_t* src, uint32_t len, uint32_t* io_p,
    uint8_t** io_dst, uint8_t* const dst_end,
    int token_mode
) {
    uint32_t i = *io_p;
    uint8_t* dst = *io_dst;
#if defined(__wasm_simd128__)
    const v128_t v_quote = wasm_i8x16_splat('"');
    const v128_t v_bslash = wasm_i8x16_splat('\\');
    const v128_t v_space = wasm_i8x16_splat(0x20);
    const v128_t v_lbrace = wasm_i8x16_splat('{');
    const v128_t v_rbrace = wasm_i8x16_splat('}');
    const v128_t v_comma = wasm_i8x16_splat(',');
    while (i + 17u <= len && (uint32_t)(dst_end - dst) >= 16u) {
        const v128_t v = wasm_v128_load(src + i);
        v128_t special = wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(v, v_quote), wasm_i8x16_eq(v, v_bslash)),
            wasm_u8x16_lt(v, v_space)
        );
        if (token_mode == 1) {
            special = wasm_v128_or(special, wasm_v128_or(wasm_i8x16_eq(v, v_lbrace), wasm_i8x16_eq(v, v_rbrace)));
        } else if (token_mode >= 2) {
            const v128_t v_next1 = wasm_v128_load(src + i + 1u);
            special = wasm_v128_or(
                special,
                wasm_v128_or(wasm_i8x16_eq(v, v_lbrace), wasm_v128_and(wasm_i8x16_eq(v, v_comma), wasm_i8x16_eq(v_next1, v_quote)))
            );
        }
        const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(special);
        if (mask != 0u) {
            const uint32_t bit = (uint32_t)__builtin_ctz(mask);
            wasm_v128_store(dst, v);
            i += bit;
            dst += bit;
            if (src[i] == '"') {
                dst[0] = '"';
                *io_p = i + 1u;
                *io_dst = dst + 1u;
                return 1;
            }
            *io_p = i;
            *io_dst = dst;
            return parse_and_copy_json_string_body_slow(src, len, io_p, io_dst, dst_end, token_mode);
        }
        wasm_v128_store(dst, v);
        i += 16u;
        dst += 16u;
    }
#endif
    *io_p = i;
    *io_dst = dst;
    return parse_and_copy_json_string_body_slow(src, len, io_p, io_dst, dst_end, token_mode);
}

static inline __attribute__((always_inline)) int parse_and_copy_json_string_full(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    uint8_t** io_dst, uint8_t* const dst_end,
    int token_mode
) {
    if (start >= len || src[start] != '"' || *io_dst >= dst_end) { return 0; }
    *(*io_dst)++ = '"';
    uint32_t p = start + 1u;
    const int res = parse_and_copy_json_string_body(src, len, &p, io_dst, dst_end, token_mode);
    if (res == 0) { return 0; }
    *out_end = p;
    return res;
}

static inline __attribute__((always_inline)) int parse_and_copy_compact_plain_string_array(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    uint32_t* media_hint, uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
) {
    if (dst_cap < 4u) { return 0; }
    uint8_t* dst = dst_start;
    uint8_t* const dst_end = dst_start + dst_cap;
    *dst++ = '[';
    uint32_t p = start + 1u;
    uint32_t local_media = 0u;
    const int check_media = (media_hint != 0 && *media_hint == 0u);
    for (;;) {
        uint32_t s_end = 0u;
        if (!parse_and_copy_json_string_full(src, len, p, &s_end, &dst, dst_end, 0)) { return 0; }
        if (check_media && local_media == 0u) {
            const uint8_t first = src[p + 1u];
            if ((first == 'i' || first == '\\') && is_media_marker_at(src, s_end, p)) {
                local_media = 1u;
            }
        }
        if (s_end < len && src[s_end] == ']' && dst < dst_end) {
            *dst++ = ']';
            if (local_media != 0u) { *media_hint = 1u; }
            *out_end = s_end + 1u;
            *out_gloss_len = (uint32_t)(dst - dst_start);
            return 1;
        }
        if (s_end + 1u < len && src[s_end] == ',' && src[s_end + 1u] == '"' && dst < dst_end) {
            *dst++ = ',';
            p = s_end + 1u;
            continue;
        }
        return 0;
    }
}

static int parse_and_encode_compact_glossary_list(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint, uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
) {
    static const char arr_open[] = "[{\"content\":{\"content\":[{\"content\":\"";
    static const char obj_open[] = "[{\"content\":{\"content\":{\"content\":\"";
    static const char leaf_next[] = ",\"tag\":\"li\"},{\"content\":\"";
    static const char arr_close[] =
        ",\"tag\":\"li\"}],\"data\":{\"content\":\"glossary\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"circle\"},\"tag\":\"ul\"},\"type\":\"structured-content\"}]";
    static const char obj_close[] =
        ",\"tag\":\"li\"},\"data\":{\"content\":\"glossary\"},\"lang\":\"en\",\"style\":{\"listStyleType\":\"circle\"},\"tag\":\"ul\"},\"type\":\"structured-content\"}]";
    if (dst_cap < 16u || len - start < 64u) { return 0; }
    uint8_t* dst = dst_start;
    uint8_t* const dst_end = dst_start + dst_cap;
    uint32_t p = start;
    int multiple = 0;
    if (bytes_equal_lit(src + p, arr_open, sizeof(arr_open) - 1u)) {
        *dst++ = 0x06u;
        *dst++ = 0x01u;
        p += sizeof(arr_open) - 1u;
        multiple = 1;
    } else if (bytes_equal_lit(src + p, obj_open, sizeof(obj_open) - 1u)) {
        *dst++ = 0x06u;
        *dst++ = 0x02u;
        p += sizeof(obj_open) - 1u;
    } else {
        return 0;
    }
    for (;;) {
        const uint32_t str_open = p - 1u;
        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
        const uint8_t leaf_first = src[str_open + 1u];
        if (media_hints && (leaf_first == 'i' || leaf_first == '\\') && is_media_marker_at(src, p, str_open)) {
            if (media_hint != 0) { *media_hint = 1u; }
            return 0;
        }
        if (multiple) {
            if (len - p >= (sizeof(leaf_next) - 1u) && bytes_equal_lit(src + p, leaf_next, sizeof(leaf_next) - 1u)) {
                if (dst >= dst_end) { return 0; }
                *dst++ = 0x0Bu;
                p += sizeof(leaf_next) - 1u;
                continue;
            }
            if (len - p >= (sizeof(arr_close) - 1u) && bytes_equal_lit(src + p, arr_close, sizeof(arr_close) - 1u)) {
                if (dst >= dst_end) { return 0; }
                *dst++ = 0x0Cu;
                p += sizeof(arr_close) - 1u;
                *out_end = p;
                *out_gloss_len = (uint32_t)(dst - dst_start);
                return 1;
            }
            return 0;
        }
        if (len - p >= (sizeof(obj_close) - 1u) && bytes_equal_lit(src + p, obj_close, sizeof(obj_close) - 1u)) {
            if (dst >= dst_end) { return 0; }
            *dst++ = 0x0Eu;
            p += sizeof(obj_close) - 1u;
            *out_end = p;
            *out_gloss_len = (uint32_t)(dst - dst_start);
            return 1;
        }
        return 0;
    }
}

static int parse_and_encode_spaced_sc_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint, uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
) {
    enum {
        ARRAY_FIRST, ARRAY_AFTER_VALUE, ARRAY_VALUE,
        OBJECT_FIRST, OBJECT_COLON, OBJECT_VALUE, OBJECT_AFTER_VALUE, OBJECT_KEY
    };
    if (dst_cap < 16u || len - start < 64u) { return 0; }
    uint8_t* dst = dst_start;
    uint8_t* const dst_end = dst_start + dst_cap;
    uint8_t parents[MAX_JSON_NESTING];
    parents[0] = ARRAY_AFTER_VALUE;
    parents[1] = OBJECT_AFTER_VALUE;
    uint32_t p = start;
    uint32_t depth;
    uint8_t state;
    *dst++ = 0x04u;
    if (src[start + 43u] == '[') {
        *dst++ = 0x01u;
        p = start + 44u;
        depth = 3u;
        state = ARRAY_FIRST;
    } else if (src[start + 43u] == '{') {
        *dst++ = 0x02u;
        p = start + 43u;
        depth = 2u;
        state = OBJECT_VALUE;
    } else {
        return 0;
    }
    const int root_is_array = (src[start + 43u] == '[');
    uint32_t local_media = 0u;
    uint32_t local_img_count = 0u;
    uint32_t local_img_start = 0u;
    uint32_t local_img_tok_len = 0u;

    while (p < len && (uint32_t)(dst_end - dst) >= 4u) {
        const uint8_t c = src[p];
        if (is_ws(c)) {
            *dst++ = c;
            ++p;
            continue;
        }
        if (c == '{' && (state == ARRAY_FIRST || state == ARRAY_VALUE || state == OBJECT_VALUE)) {
            if (depth == 1u) { return 0; }
            const uint8_t next_state = state == OBJECT_VALUE ? OBJECT_AFTER_VALUE : ARRAY_AFTER_VALUE;
            uint8_t code1 = 0u, code2 = 0u;
            const uint32_t consumed = match_spaced_ext_sc_token('{', src + p, len - p, &code1, &code2);
            if (consumed != 0u) {
                if (depth + 4u >= MAX_JSON_NESTING) { return 0; }
                uint8_t* const tok_dst = dst;
                *dst++ = code1;
                if (code2 != 0u) { *dst++ = code2; }
                p += consumed;
                uint8_t last_c1 = code1;
                uint8_t last_c2 = code2;
                int followup_ran = 0;
                uint32_t f_start = p;
                if (has_spaced_ext_followup(code1, code2) && (uint32_t)(dst_end - dst) >= 256u) {
                    f_start = p;
                    uint8_t* const f_dst = dst;
                    try_emit_spaced_ext_followup(src, len, &p, &dst, code1, code2);
                    if (p != f_start) {
                        followup_ran = 1;
                        if (media_hints && (src[f_start] == 'i' || src[f_start] == '\\') && !(code1 == 0x1Fu && code2 == 0x3Eu)) {
                            const uint32_t flen = (uint32_t)(p - f_start);
                            if (src[f_start] == '\\') {
                                if (local_img_count == 1u) { local_img_count = 2u; }
                            } else if ((flen >= 3u && src[f_start + 1u] == 'm' && src[f_start + 2u] == 'g' && (flen == 3u || src[f_start + 3u] == '"')) ||
                                (flen >= 5u && src[f_start + 1u] == 'm' && src[f_start + 2u] == 'a' && src[f_start + 3u] == 'g' && src[f_start + 4u] == 'e' && (flen == 5u || src[f_start + 5u] == '"'))) {
                                local_media = 1u;
                                local_img_count = 2u;
                            }
                        }
                        if ((uint32_t)(dst - f_dst) >= 2u && dst[-2] == 0x1Fu) {
                            last_c1 = 0x1Fu;
                            last_c2 = dst[-1];
                        }
                    }
                }
                if (code1 == 0x1Fu && code2 == 0x3Eu) {
                    if (last_c1 == 0x1Fu && last_c2 == 0x42u &&
                        local_media == 0u && local_img_count == 0u &&
                        followup_ran &&
                        ((root_is_array && depth == 3u && (state == ARRAY_FIRST || state == ARRAY_VALUE)) ||
                         (!root_is_array && depth == 2u && state == OBJECT_VALUE))) {
                        const uint32_t path_end = p - SPACED_IMG_TAIL_LEN;
                        if (path_end > f_start && src[f_start - 1u] == '"' && src[path_end] == '"') {
                            const uint32_t path_len = path_end - f_start;
                            local_img_count = 1u;
                            local_img_start = f_start - 1u;
                            local_img_tok_len = path_len + 2u;
                        } else {
                            local_img_count = 2u;
                        }
                    } else {
                        local_img_count = 2u;
                    }
                    local_media = 1u;
                    if (last_c1 == 0x1Fu && last_c2 == 0x42u) {
                        state = next_state;
                        continue;
                    }
                    if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                    parents[depth - 1u] = next_state;
                    ++depth;
                    state = OBJECT_AFTER_VALUE;
                    continue;
                }
                if (code1 == 0x1Fu && code2 >= 0x20u && code2 <= 0x23u) {
                    state = next_state;
                    continue;
                }
                if (last_c1 == 0x1Fu && last_c2 == 0x4Fu) {
                    /* ", "content": "JMdict"}}]}] closes a(obj) -> parent -> ] -> top obj -> outer [] */
                    if (depth < 4u) { return 0; }
                    if (next_state != OBJECT_AFTER_VALUE && next_state != ARRAY_AFTER_VALUE) { return 0; }
                    /* Pop parent of <a>, then expect ARRAY_AFTER_VALUE, OBJECT_AFTER_VALUE, ARRAY_AFTER_VALUE to depth 0 */
                    uint8_t cur_s = next_state;
                    uint32_t cur_d = depth;
                    if (cur_s != OBJECT_AFTER_VALUE) { return 0; }
                    --cur_d; cur_s = parents[cur_d - 1u];
                    if (cur_s != ARRAY_AFTER_VALUE) { return 0; }
                    --cur_d; cur_s = parents[cur_d - 1u];
                    if (cur_s != OBJECT_AFTER_VALUE) { return 0; }
                    --cur_d;
                    if (cur_d != 1u || parents[0] != ARRAY_AFTER_VALUE) { return 0; }
                    if (media_hint != 0 && local_media != 0u) {
                        if (local_img_count == 1u && local_img_start > start) {
                            const uint32_t rel_off = local_img_start - start;
                            if (rel_off <= MEDIA_PASS1_OFF_MASK && local_img_tok_len >= 3u && local_img_tok_len <= MEDIA_PASS1_LEN_MASK) {
                                *media_hint = MEDIA_HINT_BIT | MEDIA_PASS1_SINGLE_UNESCAPED_BIT | (rel_off << MEDIA_PASS1_OFF_SHIFT) | (local_img_tok_len << MEDIA_PASS1_LEN_SHIFT);
                            } else {
                                *media_hint = MEDIA_HINT_BIT;
                            }
                        } else {
                            *media_hint = MEDIA_HINT_BIT;
                        }
                    }
                    *out_end = p;
                    *out_gloss_len = (uint32_t)(dst - dst_start);
                    return 1;
                }
                if (code1 == 0x1Fu && code2 == 0x4Du) {
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = ARRAY_AFTER_VALUE;
                    depth += 3u;
                    if (last_c1 == 0x1Fu && last_c2 == 0x43u) {
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                        if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                        state = OBJECT_AFTER_VALUE;
                    } else if (last_c1 == 0x1Fu && last_c2 == 0x44u) {
                        parents[depth - 1u] = OBJECT_AFTER_VALUE;
                        ++depth;
                        state = ARRAY_FIRST;
                    } else if (last_c1 == 0x1Fu && last_c2 == 0x4Eu) {
                        if (p >= len || src[p] != '"' || dst >= dst_end) { return 0; }
                        *dst++ = '"';
                        ++p;
                        state = OBJECT_AFTER_VALUE;
                    } else {
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                        state = OBJECT_AFTER_VALUE;
                    }
                    continue;
                }
                if (last_c1 == 0x1Fu && (last_c2 == 0x43u || (last_c2 >= 0x46u && last_c2 <= 0x49u) || last_c2 == 0x5Bu)) {
                    const uint32_t s_open = p - 1u;
                    if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                    if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                    if (p < len && src[p] == '}' && dst < dst_end) {
                        *dst++ = '}';
                        ++p;
                        state = next_state;
                    } else {
                        parents[depth - 1u] = next_state;
                        ++depth;
                        state = OBJECT_AFTER_VALUE;
                    }
                    continue;
                }
                if (last_c1 == 0x1Fu && last_c2 == 0x44u) {
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = ARRAY_FIRST;
                    continue;
                }
                if (last_c1 == 0x1Fu && (last_c2 == 0x54u || last_c2 == 0x56u)) {
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = ARRAY_FIRST;
                    continue;
                }
                if (last_c1 == 0x1Fu && last_c2 == 0x57u) {
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = OBJECT_FIRST;
                    continue;
                }
                if (last_c1 == 0x1Fu && last_c2 == 0x4Eu) {
                    if (p >= len || src[p] != '"' || dst >= dst_end) { return 0; }
                    *dst++ = '"';
                    ++p;
                    parents[depth - 1u] = next_state;
                    ++depth;
                    state = OBJECT_AFTER_VALUE;
                    continue;
                }
                if (last_c1 == 0x1Fu && last_c2 == 0x45u) {
                    const uint32_t s_open = p - 1u;
                    if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                    if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = OBJECT_AFTER_VALUE;
                    continue;
                }
                (void)followup_ran;
                (void)tok_dst;
                /* Table-driven dispatch matching the exact opening shape of every spaced SC token. */
                static const uint8_t k_spaced_c1_action[32] = {
                    /* 0x00..0x07 */ 0, 0, 0, 2, 1, 1, 2, 3,
                    /* 0x08..0x0F */ 3, 0, 0, 3, 3, 0, 2, 4,
                    /* 0x10..0x17 */ 3, 3, 10, 10, 10, 1, 10, 6,
                    /* 0x18..0x1F */ 6, 0, 0, 0, 2, 2, 10, 0,
                };
                static const uint8_t k_spaced_c2_action[96] = {
                    /* 0x00..0x0F (c2=0x00..0x0F) */ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                    /* 0x10..0x1F (c2=0x10..0x1F) */ 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
                    /* 0x20..0x27 */ 0, 0, 0, 0, 1, 2, 2, 6,
                    /* 0x28..0x2F */ 6, 2, 4, 4, 10, 2, 2, 2,
                    /* 0x30..0x37 */ 6, 1, 5, 10, 3, 4, 10, 10,
                    /* 0x38..0x3F */ 6, 9, 2, 2, 1, 1, 0, 1,
                    /* 0x40..0x47 */ 1, 1, 0, 0, 0, 0, 0, 0,
                    /* 0x48..0x4F */ 0, 0, 7, 8, 7, 0, 0, 0,
                    /* 0x50..0x57 */ 1, 2, 6, 6, 0, 2, 0, 0,
                    /* 0x58..0x5F */ 4, 1, 3, 0, 0, 0, 0, 0,
                };
                const uint8_t action = code1 == 0x1Fu ?
                    (code2 < 96u ? k_spaced_c2_action[code2] : 0u) :
                    (code1 < 32u ? k_spaced_c1_action[code1] : 0u);
                switch (action) {
                    case 1: {
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                        if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                        if (p < len && src[p] == '}' && dst < dst_end) {
                            *dst++ = '}';
                            ++p;
                            state = next_state;
                        } else {
                            parents[depth - 1u] = next_state;
                            ++depth;
                            state = OBJECT_AFTER_VALUE;
                        }
                        continue;
                    }
                    case 2:
                        parents[depth - 1u] = next_state;
                        parents[depth] = OBJECT_AFTER_VALUE;
                        depth += 2u;
                        state = ARRAY_FIRST;
                        continue;
                    case 3:
                        parents[depth - 1u] = next_state;
                        ++depth;
                        state = OBJECT_VALUE;
                        continue;
                    case 4:
                        parents[depth - 1u] = next_state;
                        parents[depth] = OBJECT_AFTER_VALUE;
                        depth += 2u;
                        state = OBJECT_FIRST;
                        continue;
                    case 5:
                        parents[depth - 1u] = next_state;
                        ++depth;
                        state = OBJECT_KEY;
                        continue;
                    case 6: {
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                        if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                        parents[depth - 1u] = next_state;
                        parents[depth] = OBJECT_AFTER_VALUE;
                        depth += 2u;
                        state = OBJECT_AFTER_VALUE;
                        continue;
                    }
                    case 7:
                        parents[depth - 1u] = next_state;
                        parents[depth] = OBJECT_AFTER_VALUE;
                        parents[depth + 1u] = OBJECT_AFTER_VALUE;
                        depth += 3u;
                        state = ARRAY_FIRST;
                        continue;
                    case 8: {
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                        if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                        parents[depth - 1u] = next_state;
                        parents[depth] = OBJECT_AFTER_VALUE;
                        parents[depth + 1u] = OBJECT_AFTER_VALUE;
                        depth += 3u;
                        state = OBJECT_AFTER_VALUE;
                        continue;
                    }
                    case 9:
                        parents[depth - 1u] = next_state;
                        parents[depth] = OBJECT_AFTER_VALUE;
                        depth += 2u;
                        state = ARRAY_VALUE;
                        continue;
                    case 10: {
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                        if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                        parents[depth - 1u] = next_state;
                        ++depth;
                        state = OBJECT_AFTER_VALUE;
                        continue;
                    }
                    default:
                        return 0;
                }
            }
            if (depth >= MAX_JSON_NESTING) { return 0; }
            parents[depth - 1u] = next_state;
            ++depth;
            state = OBJECT_FIRST;
            *dst++ = '{';
            ++p;
            continue;
        }
        if (c == '}' && state == OBJECT_AFTER_VALUE && depth > 2u &&
            len - p >= 14u && load_u64_unaligned(src + p) == 0x746e6f6322202c7dULL &&
            load_u32_unaligned(src + p + 8u) == 0x22746e65U && src[p + 12u] == ':' && src[p + 13u] == ' ') {
            --depth;
            state = parents[depth - 1u];
            if (state != OBJECT_AFTER_VALUE) { return 0; }
            if (p + 14u < len && src[p + 14u] == '"') {
                *dst++ = 0x19u;
                p += 15u;
                const uint32_t s_open = p - 1u;
                if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 1)) { return 0; }
                if (media_hints && (local_media == 0u || local_img_count == 1u) && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') && is_media_marker_at(src, p, s_open)) { local_media = 1u; local_img_count = 2u; }
                state = OBJECT_AFTER_VALUE;
                continue;
            }
            if (p + 14u < len && src[p + 14u] == '[') {
                if (depth >= MAX_JSON_NESTING) { return 0; }
                *dst++ = 0x1Au;
                p += 15u;
                parents[depth - 1u] = OBJECT_AFTER_VALUE;
                ++depth;
                state = ARRAY_FIRST;
                continue;
            }
            *dst++ = 0x1Bu;
            p += 14u;
            state = OBJECT_VALUE;
            continue;
        }
        if (c == '"') {
            uint32_t s_end = 0u;
            if (!parse_and_copy_json_string_full(src, len, p, &s_end, &dst, dst_end, 1)) { return 0; }
            if (state == OBJECT_FIRST || state == OBJECT_KEY) {
                if (depth == 2u) { return 0; }
                const uint8_t kf = src[p + 1u];
                if ((kf == 't' || kf == '\\') && type_text_pair_at(src, len, p, s_end)) { return 0; }
                if (media_hints && (local_media == 0u || local_img_count == 1u) && (kf == 'i' || kf == '\\') && is_media_marker_at(src, s_end, p)) { local_media = 1u; local_img_count = 2u; }
                state = OBJECT_COLON;
            } else if (state == OBJECT_VALUE) {
                const uint8_t vf = src[p + 1u];
                if (media_hints && (local_media == 0u || local_img_count == 1u) && (vf == 'i' || vf == '\\') && is_media_marker_at(src, s_end, p)) { local_media = 1u; local_img_count = 2u; }
                state = OBJECT_AFTER_VALUE;
            } else if (state == ARRAY_FIRST || state == ARRAY_VALUE) {
                if (depth == 1u) { local_img_count = 2u; }
                const uint8_t af = src[p + 1u];
                if (media_hints && (local_media == 0u || local_img_count == 1u) && (af == 'i' || af == '\\') && is_media_marker_at(src, s_end, p)) { local_media = 1u; local_img_count = 2u; }
                state = ARRAY_AFTER_VALUE;
            } else {
                return 0;
            }
            p = s_end;
            continue;
        }
        if (c == ']' || c == '}') {
            uint8_t closer = c;
            for (;;) {
                if (closer == ']') {
                    if (state != ARRAY_FIRST && state != ARRAY_AFTER_VALUE) { return 0; }
                } else {
                    if (state != OBJECT_FIRST && state != OBJECT_AFTER_VALUE) { return 0; }
                }
                *dst++ = closer;
                ++p;
                if (--depth == 0u) {
                    if (media_hint != 0 && local_media != 0u) {
                        if (local_img_count == 1u && local_img_start > start) {
                            const uint32_t rel_off = local_img_start - start;
                            if (rel_off <= MEDIA_PASS1_OFF_MASK && local_img_tok_len >= 3u && local_img_tok_len <= MEDIA_PASS1_LEN_MASK) {
                                *media_hint = MEDIA_HINT_BIT | MEDIA_PASS1_SINGLE_UNESCAPED_BIT | (rel_off << MEDIA_PASS1_OFF_SHIFT) | (local_img_tok_len << MEDIA_PASS1_LEN_SHIFT);
                            } else {
                                *media_hint = MEDIA_HINT_BIT;
                            }
                        } else {
                            *media_hint = MEDIA_HINT_BIT;
                        }
                    }
                    *out_end = p;
                    *out_gloss_len = (uint32_t)(dst - dst_start);
                    return 1;
                }
                state = parents[depth - 1u];
                if (p >= len || (uint32_t)(dst_end - dst) < 4u) { break; }
                const uint8_t next_c = src[p];
                if (next_c == ']' || next_c == '}') {
                    if (next_c == '}' && state == OBJECT_AFTER_VALUE && depth > 2u &&
                        len - p >= 14u && load_u64_unaligned(src + p) == 0x746e6f6322202c7dULL) {
                        break;
                    }
                    closer = next_c;
                    continue;
                }
                if (next_c == ',') {
                    if (state == ARRAY_AFTER_VALUE) { state = ARRAY_VALUE; }
                    else if (state == OBJECT_AFTER_VALUE) { state = OBJECT_KEY; }
                    else { break; }
                    if (p + 1u < len && src[p + 1u] == ' ') {
                        dst[0] = ',';
                        dst[1] = ' ';
                        dst += 2u;
                        p += 2u;
                    } else {
                        *dst++ = ',';
                        ++p;
                    }
                }
                break;
            }
            continue;
        }
        if (c == ',') {
            if (state == ARRAY_AFTER_VALUE) { state = ARRAY_VALUE; }
            else if (state == OBJECT_AFTER_VALUE) { state = OBJECT_KEY; }
            else { return 0; }
            if (p + 1u < len && src[p + 1u] == ' ') {
                dst[0] = ',';
                dst[1] = ' ';
                dst += 2u;
                p += 2u;
            } else {
                *dst++ = ',';
                ++p;
            }
            continue;
        }
        if (c == ':') {
            if (state != OBJECT_COLON) { return 0; }
            state = OBJECT_VALUE;
            if (p + 1u < len && src[p + 1u] == ' ') {
                dst[0] = ':';
                dst[1] = ' ';
                dst += 2u;
                p += 2u;
            } else {
                *dst++ = ':';
                ++p;
            }
            continue;
        }
        if (c == '[') {
            if (depth == 1u) { local_img_count = 2u; }
            if (depth >= MAX_JSON_NESTING) { return 0; }
            uint8_t next_state;
            if (state == ARRAY_FIRST || state == ARRAY_VALUE) { next_state = ARRAY_AFTER_VALUE; }
            else if (state == OBJECT_VALUE) { next_state = OBJECT_AFTER_VALUE; }
            else { return 0; }
            parents[depth - 1u] = next_state;
            ++depth;
            state = ARRAY_FIRST;
            *dst++ = '[';
            ++p;
            continue;
        }
        if (depth == 1u) { return 0; }
        uint32_t s_end = 0u;
        if (state == ARRAY_FIRST || state == ARRAY_VALUE) { state = ARRAY_AFTER_VALUE; }
        else if (state == OBJECT_VALUE) { state = OBJECT_AFTER_VALUE; }
        else { return 0; }
        if (!parse_scalar_span(src, len, p, &s_end)) { return 0; }
        const uint32_t slen = s_end - p;
        if ((uint32_t)(dst_end - dst) < slen) { return 0; }
        __builtin_memcpy(dst, src + p, slen);
        dst += slen;
        p = s_end;
    }
    return 0;
}

static __attribute__((noinline)) int wty_bytes_eq(const uint8_t* a, const char* b, uint32_t n) {
    uint32_t k = 0u;
    while (k + 8u <= n) {
        uint64_t va;
        uint64_t vb;
        __builtin_memcpy(&va, a + k, 8u);
        __builtin_memcpy(&vb, b + k, 8u);
        if (va != vb) { return 0; }
        k += 8u;
    }
    while (k < n) {
        if (a[k] != (uint8_t)b[k]) { return 0; }
        ++k;
    }
    return 1;
}

static __attribute__((noinline)) int match_inflection_form_code(const uint8_t* p, uint32_t rem, uint32_t* out_len, uint8_t* out_code) {
    if (rem < 6u || p[0] != '[' || p[1] != '"') { return 0; }
    static const char* const k_forms[63] = {
        /* 0x20 */ "[\"plural\"]",
        /* 0x21 */ "[\"alternative\"]",
        /* 0x22 */ "[\"alt-of\"]",
        /* 0x23 */ "[\"third-person singular present indicative simple\"]",
        /* 0x24 */ "[\"present gerund participle and\"]",
        /* 0x25 */ "[\"past past participle simple and\"]",
        /* 0x26 */ "[\"uncountable\"]",
        /* 0x27 */ "[\"obsolete\"]",
        /* 0x28 */ "[\"past participle\"]",
        /* 0x29 */ "[\"not-comparable\"]",
        /* 0x2a */ "[\"third-person singular present\"]",
        /* 0x2b */ "[\"present participle\"]",
        /* 0x2c */ "[\"countable\"]",
        /* 0x2d */ "[\"second-person singular present indicative simple\"]",
        /* 0x2e */ "[\"past simple\"]",
        /* 0x2f */ "[\"archaic\"]",
        /* 0x30 */ "[\"superlative\"]",
        /* 0x31 */ "[\"comparative\"]",
        /* 0x32 */ "[\"misspelling\"]",
        /* 0x33 */ "[\"pronunciation-spelling\"]",
        /* 0x34 */ "[\"UK\"]",
        /* 0x35 */ "[\"nonstandard\"]",
        /* 0x36 */ "[\"rare\"]",
        /* 0x37 */ "[\"dated\"]",
        /* 0x38 */ "[\"alternative pronunciation-spelling\"]",
        /* 0x39 */ "[\"plural-only\"]",
        /* 0x3a */ "[\"alternative abbreviation\"]",
        /* 0x3b */ "[\"plural past\"]",
        /* 0x3c */ "[\"first/second/third-person singular past\"]",
        /* 0x3d */ "[\"usually\"]",
        /* 0x3e */ "[\"past subjunctive\"]",
        /* 0x3f */ "[\"past participle UK\"]",
        /* 0x40 */ "[\"past participle US\"]",
        /* 0x41 */ "[\"past\"]",
        /* 0x42 */ "[\"alternative UK\"]",
        /* 0x43 */ "[\"US\"]",
        /* 0x44 */ "[\"morpheme\"]",
        /* 0x45 */ "[\"alternative US\"]",
        /* 0x46 */ "[\"slang\"]",
        /* 0x47 */ "[\"dialectal\"]",
        /* 0x48 */ "[\"present participle US\"]",
        /* 0x49 */ "[\"present participle UK\"]",
        /* 0x4a */ "[\"contraction\"]",
        /* 0x4b */ "[\"Internet\"]",
        /* 0x4c */ "[\"informal\"]",
        /* 0x4d */ "[\"alternative Scotland\"]",
        /* 0x4e */ "[\"uncommon\"]",
        /* 0x4f */ "[\"historical\"]",
        /* 0x50 */ "[\"colloquial\"]",
        /* 0x51 */ "[\"no-plural\"]",
        /* 0x52 */ "[\"alternative uncommon\"]",
        /* 0x53 */ "[\"abbreviation\"]",
        /* 0x54 */ "[\"humorous\"]",
        /* 0x55 */ "[\"alternative Northumbria\"]",
        /* 0x56 */ "[\"singular\"]",
        /* 0x57 */ "[\"standard\"]",
        /* 0x58 */ "[\"alternative misspelling\"]",
        /* 0x59 */ "[\"Ireland\"]",
        /* 0x5a */ "[\"alternative Internet\"]",
        /* 0x5b */ "[\"second-person singular past indicative simple\"]",
        /* 0x5c */ "[\"Scotland\"]",
        /* 0x5d */ "[\"vulgar\"]",
        /* 0x5e */ "[\"deliberate\"]",
    };
    static const uint8_t k_lens[63] = {
        10, 15, 10, 51, 33, 35, 15, 12,
        19, 18, 33, 22, 13, 52, 15, 11,
        15, 15, 15, 26, 6, 15, 8, 9,
        38, 15, 28, 15, 43, 11, 20, 22,
        22, 8, 18, 6, 12, 18, 9, 13,
        25, 25, 15, 12, 12, 24, 12, 14,
        14, 13, 24, 16, 12, 27, 12, 12,
        27, 11, 24, 49, 12, 10, 14,
    };
    const uint8_t c2 = p[2];
    if (c2 == 'p') {
        const uint8_t c3 = p[3];
        if (c3 == 'l') {
            if (rem >= 10u && bytes_equal_lit(p, k_forms[0], 10u)) { *out_len = 10u; *out_code = 0x20u; return 1; }
            if (rem >= 15u && bytes_equal_lit(p, k_forms[25], 15u)) { *out_len = 15u; *out_code = 0x39u; return 1; }
            if (rem >= 15u && bytes_equal_lit(p, k_forms[27], 15u)) { *out_len = 15u; *out_code = 0x3bu; return 1; }
            return 0;
        }
        if (c3 == 'r') {
            if (rem >= 33u && bytes_equal_lit(p, k_forms[4], 33u)) { *out_len = 33u; *out_code = 0x24u; return 1; }
            if (rem >= 22u && bytes_equal_lit(p, k_forms[11], 22u)) { *out_len = 22u; *out_code = 0x2bu; return 1; }
            if (rem >= 26u && bytes_equal_lit(p, k_forms[19], 26u)) { *out_len = 26u; *out_code = 0x33u; return 1; }
            if (rem >= 25u && bytes_equal_lit(p, k_forms[40], 25u)) { *out_len = 25u; *out_code = 0x48u; return 1; }
            if (rem >= 25u && bytes_equal_lit(p, k_forms[41], 25u)) { *out_len = 25u; *out_code = 0x49u; return 1; }
            return 0;
        }
        if (c3 == 'a') {
            if (rem >= 35u && bytes_equal_lit(p, k_forms[5], 35u)) { *out_len = 35u; *out_code = 0x25u; return 1; }
            if (rem >= 19u && bytes_equal_lit(p, k_forms[8], 19u)) { *out_len = 19u; *out_code = 0x28u; return 1; }
            if (rem >= 22u && bytes_equal_lit(p, k_forms[31], 22u)) { *out_len = 22u; *out_code = 0x3fu; return 1; }
            if (rem >= 22u && bytes_equal_lit(p, k_forms[32], 22u)) { *out_len = 22u; *out_code = 0x40u; return 1; }
            if (rem >= 20u && bytes_equal_lit(p, k_forms[30], 20u)) { *out_len = 20u; *out_code = 0x3eu; return 1; }
            if (rem >= 15u && bytes_equal_lit(p, k_forms[14], 15u)) { *out_len = 15u; *out_code = 0x2eu; return 1; }
            if (rem >= 8u && bytes_equal_lit(p, k_forms[33], 8u)) { *out_len = 8u; *out_code = 0x41u; return 1; }
            return 0;
        }
        return 0;
    }
    if (c2 == 'a') {
        if (p[3] == 'l' && p[4] == 't') {
            if (p[5] == '-') {
                if (rem >= 10u && bytes_equal_lit(p, k_forms[2], 10u)) { *out_len = 10u; *out_code = 0x22u; return 1; }
                return 0;
            }
            if (rem >= 15u && bytes_equal_lit(p, k_forms[1], 15u)) { *out_len = 15u; *out_code = 0x21u; return 1; }
            static const uint8_t k_alt_idxs[] = {24, 26, 34, 37, 45, 50, 53, 56, 58};
            for (uint32_t j = 0u; j < sizeof(k_alt_idxs); ++j) {
                const uint32_t k = k_alt_idxs[j];
                const uint32_t fl = k_lens[k];
                if (rem >= fl && bytes_equal_lit(p, k_forms[k], fl)) {
                    *out_len = fl;
                    *out_code = (uint8_t)(0x20u + k);
                    return 1;
                }
            }
            return 0;
        }
        if (rem >= 11u && bytes_equal_lit(p, k_forms[15], 11u)) { *out_len = 11u; *out_code = 0x2fu; return 1; }
        if (rem >= 16u && bytes_equal_lit(p, k_forms[51], 16u)) { *out_len = 16u; *out_code = 0x53u; return 1; }
        return 0;
    }
    if (c2 == 't') {
        if (rem >= 51u && bytes_equal_lit(p, k_forms[3], 51u)) { *out_len = 51u; *out_code = 0x23u; return 1; }
        if (rem >= 33u && bytes_equal_lit(p, k_forms[10], 33u)) { *out_len = 33u; *out_code = 0x2au; return 1; }
        return 0;
    }
    if (c2 == 's') {
        if (rem >= 52u && bytes_equal_lit(p, k_forms[13], 52u)) { *out_len = 52u; *out_code = 0x2du; return 1; }
        if (rem >= 49u && bytes_equal_lit(p, k_forms[59], 49u)) { *out_len = 49u; *out_code = 0x5bu; return 1; }
        if (rem >= 15u && bytes_equal_lit(p, k_forms[16], 15u)) { *out_len = 15u; *out_code = 0x30u; return 1; }
        if (rem >= 9u && bytes_equal_lit(p, k_forms[38], 9u)) { *out_len = 9u; *out_code = 0x46u; return 1; }
        if (rem >= 12u && bytes_equal_lit(p, k_forms[54], 12u)) { *out_len = 12u; *out_code = 0x56u; return 1; }
        if (rem >= 12u && bytes_equal_lit(p, k_forms[55], 12u)) { *out_len = 12u; *out_code = 0x57u; return 1; }
        return 0;
    }
    if (c2 == 'c') {
        if (rem >= 15u && bytes_equal_lit(p, k_forms[17], 15u)) { *out_len = 15u; *out_code = 0x31u; return 1; }
        if (rem >= 13u && bytes_equal_lit(p, k_forms[12], 13u)) { *out_len = 13u; *out_code = 0x2cu; return 1; }
        if (rem >= 15u && bytes_equal_lit(p, k_forms[42], 15u)) { *out_len = 15u; *out_code = 0x4au; return 1; }
        if (rem >= 14u && bytes_equal_lit(p, k_forms[48], 14u)) { *out_len = 14u; *out_code = 0x50u; return 1; }
        return 0;
    }
    if (c2 == 'u') {
        if (rem >= 15u && bytes_equal_lit(p, k_forms[6], 15u)) { *out_len = 15u; *out_code = 0x26u; return 1; }
        if (rem >= 11u && bytes_equal_lit(p, k_forms[29], 11u)) { *out_len = 11u; *out_code = 0x3du; return 1; }
        if (rem >= 12u && bytes_equal_lit(p, k_forms[46], 12u)) { *out_len = 12u; *out_code = 0x4eu; return 1; }
        return 0;
    }
    if (c2 == 'n') {
        if (rem >= 18u && bytes_equal_lit(p, k_forms[9], 18u)) { *out_len = 18u; *out_code = 0x29u; return 1; }
        if (rem >= 15u && bytes_equal_lit(p, k_forms[21], 15u)) { *out_len = 15u; *out_code = 0x35u; return 1; }
        if (rem >= 13u && bytes_equal_lit(p, k_forms[49], 13u)) { *out_len = 13u; *out_code = 0x51u; return 1; }
        return 0;
    }
    for (uint32_t k = 0u; k < 63u; ++k) {
        if (k_forms[k][2] != (char)c2) { continue; }
        const uint32_t fl = k_lens[k];
        if (rem >= fl && bytes_equal_lit(p, k_forms[k], fl)) {
            *out_len = fl;
            *out_code = (uint8_t)(0x20u + k);
            return 1;
        }
    }
    return 0;
}

static int scan_inflection_json_string_body(
    const uint8_t* src, uint32_t len, uint32_t start,
    uint32_t* out_end, int media_hints, uint32_t* media_hint
) {
    uint32_t i = start;
#if defined(__wasm_simd128__)
    const v128_t v_quote = wasm_i8x16_splat('"');
    const v128_t v_bslash = wasm_i8x16_splat('\\');
    const v128_t v_space = wasm_i8x16_splat(0x20);
    while (i + 16u <= len) {
        const v128_t v = wasm_v128_load(src + i);
        const v128_t spec = wasm_v128_or(
            wasm_v128_or(wasm_i8x16_eq(v, v_quote), wasm_i8x16_eq(v, v_bslash)),
            wasm_u8x16_lt(v, v_space)
        );
        const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(spec);
        if (mask == 0u) {
            i += 16u;
            continue;
        }
        i += (uint32_t)__builtin_ctz(mask);
        break;
    }
#endif
    while (i < len) {
        const uint8_t c = src[i];
        if (c == '"') { break; }
        if (c == '\\') {
            if (i + 1u >= len) { return 0; }
            const uint8_t esc = src[i + 1u];
            if (esc == 'u') {
                if (i + 6u > len) { return 0; }
                for (uint32_t j = i + 2u; j < i + 6u; ++j) {
                    if (!is_hex_digit(src[j])) { return 0; }
                }
                i += 6u;
                continue;
            }
            if (esc != '"' && esc != '\\' && esc != '/' && esc != 'b' && esc != 'f' && esc != 'n' && esc != 'r' && esc != 't') {
                return 0;
            }
            i += 2u;
            continue;
        }
        if (c < 0x20u) { return 0; }
        ++i;
    }
    if (i >= len || src[i] != '"' || i == start) { return 0; }
    if (media_hints && (src[start] == 'i' || src[start] == '\\') && is_media_marker_at(src, i + 1u, start - 1u)) {
        if (media_hint != 0) { *media_hint = 1u; }
        return 0;
    }
    *out_end = i;
    return 1;
}

static __attribute__((noinline)) int parse_and_encode_inflection_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len,
    const uint8_t* expr_ptr, uint32_t expr_len
) {
    if (dst_cap < 8u || len - start < 10u || src[start] != '[' || src[start + 1u] != '[' || src[start + 2u] != '"') {
        return 0;
    }
    uint8_t* dst = dst_start;
    uint8_t* const dst_end = dst_start + dst_cap;
    *dst++ = 0x0bu;
    uint32_t p = start + 1u;
    uint32_t pair_count = 0u;
    uint32_t prev_lemma_start = 0u;
    uint32_t prev_lemma_len = 0u;
    int used_delta = 0;
    for (;;) {
        if (pair_count > 0u) {
            if (p >= len || src[p] != ',') { return 0; }
            ++p;
        }
        if (p + 3u >= len || src[p] != '[' || src[p + 1u] != '"') { return 0; }
        const uint32_t lemma_start = p + 2u;
        uint32_t lemma_end = 0u;
        if (!scan_inflection_json_string_body(src, len, lemma_start, &lemma_end, media_hints, media_hint)) {
            return 0;
        }
        const uint32_t lemma_len = lemma_end - lemma_start;
        uint32_t i = lemma_end + 1u;
        if (i >= len || src[i] != ',') { return 0; }
        ++i;

        uint32_t form_len = 0u;
        uint8_t form_code = 0u;
        int is_literal_form = 0;
        uint32_t lit_form_start = 0u;
        uint32_t lit_form_len = 0u;
        if (!match_inflection_form_code(src + i, len - i, &form_len, &form_code)) {
            if (i + 3u >= len || src[i] != '[' || src[i + 1u] != '"') { return 0; }
            lit_form_start = i + 2u;
            uint32_t lit_form_end = 0u;
            if (!scan_inflection_json_string_body(src, len, lit_form_start, &lit_form_end, media_hints, media_hint)) {
                return 0;
            }
            if (lit_form_end + 1u >= len || src[lit_form_end + 1u] != ']') { return 0; }
            lit_form_len = lit_form_end - lit_form_start;
            form_len = (lit_form_end + 2u) - i;
            form_code = 0x7Fu;
            is_literal_form = 1;
        }
        i += form_len;
        if (i >= len || src[i] != ']') { return 0; }
        ++i;

        const int is_repeat = (
            pair_count > 0u &&
            lemma_len == prev_lemma_len &&
            bytes_equal_lit(src + lemma_start, (const char*)(src + prev_lemma_start), lemma_len)
        );
        int use_delta_pair = 0;
        uint32_t delta_trim = 0u;
        uint32_t delta_lcp = 0u;
        if (!is_repeat && expr_ptr != 0 && expr_len >= 2u && lemma_len >= 2u) {
            const uint32_t lim = expr_len < lemma_len ? expr_len : lemma_len;
            uint32_t lcp = 0u;
            while (lcp < lim && expr_ptr[lcp] == src[lemma_start + lcp]) { ++lcp; }
            while (lcp > 0u && (
                (lcp < expr_len && (expr_ptr[lcp] & 0xC0u) == 0x80u) ||
                (lcp < lemma_len && (src[lemma_start + lcp] & 0xC0u) == 0x80u)
            )) {
                --lcp;
            }
            const uint32_t trim = expr_len - lcp;
            const uint32_t suf_len = lemma_len - lcp;
            if (lcp >= 2u && trim <= 31u && (1u + suf_len) < lemma_len) {
                use_delta_pair = 1;
                delta_trim = trim;
                delta_lcp = lcp;
            }
        }
        const uint32_t lemma_out_len = is_repeat ? 0u : (use_delta_pair ? (1u + lemma_len - delta_lcp) : lemma_len);
        const uint32_t need =
            (pair_count > 0u ? 1u : 0u) +
            1u +
            lemma_out_len +
            (is_literal_form ? ((is_repeat ? 0u : 1u) + lit_form_len) : 0u);
        if ((uint32_t)(dst_end - dst) < need) { return 0; }
        if (pair_count > 0u) {
            *dst++ = is_repeat ? 0x02u : 0x01u;
        }
        *dst++ = form_code;
        if (!is_repeat) {
            if (use_delta_pair) {
                *dst++ = (uint8_t)(0x80u | delta_trim);
                const uint32_t suf_len = lemma_len - delta_lcp;
                if (suf_len > 0u) {
                    __builtin_memcpy(dst, src + lemma_start + delta_lcp, suf_len);
                    dst += suf_len;
                }
                used_delta = 1;
            } else {
                __builtin_memcpy(dst, src + lemma_start, lemma_len);
                dst += lemma_len;
            }
            prev_lemma_start = lemma_start;
            prev_lemma_len = lemma_len;
        }
        if (is_literal_form) {
            if (!is_repeat) {
                *dst++ = 0x03u;
            }
            __builtin_memcpy(dst, src + lit_form_start, lit_form_len);
            dst += lit_form_len;
        }
        ++pair_count;
        p = i;
        if (p < len && src[p] == ']') {
            ++p;
            if (used_delta) {
                dst_start[0] = 0x0Cu;
            }
            *out_end = p;
            *out_gloss_len = (uint32_t)(dst - dst_start);
            return 1;
        }
    }
}

/* ---------- WTY v2 (0x08) single-pass structured-content encoder ---------- */

/* The first eight bytes are {"tag":" for every tag token. Match the suffix
 * once and defer the extension escape (0x1f) to the writer. */
#define MATCH_WTY_TAG(code, lit) \
    do { \
        if (rem >= sizeof(lit) - 1u && bytes_equal_lit(p + 8u, (lit) + 8u, sizeof(lit) - 9u)) { \
            *out_code = (code); \
            return (uint32_t)(sizeof(lit) - 1u); \
        } \
    } while (0)

static inline uint32_t match_wty_v2_tag(const uint8_t* p, uint32_t rem, uint8_t* out_code) {
    if (rem < 8u || load_u64_unaligned(p) != 0x223a22676174227bULL) { return 0u; }
    *out_code = 0x15u;
    if (rem < 19u) { return 8u; }
    const uint8_t t = p[8];
    if (t == 'd') {
        const uint8_t t1 = p[9];
        if (t1 == 'i') {
            const uint8_t k = p[14];
            if (k == 'd') {
                if (rem >= 32u && p[23] == 'o') {
                    const uint8_t c0 = rem > 32u ? p[32] : 0u;
                    if (c0 == 'e') {
                        MATCH_WTY_TAG(0x03u, "{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                        MATCH_WTY_TAG(0x0Eu, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                        MATCH_WTY_TAG(0x26u, "{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[");
                        MATCH_WTY_TAG(0x27u, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-c\"},\"lang\":\"en\",\"content\":\"");
                        MATCH_WTY_TAG(0x28u, "{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":\"");
                    } else if (c0 == 'p') {
                        MATCH_WTY_TAG(0x29u, "{\"tag\":\"div\",\"data\":{\"content\":\"preamble\"},\"content\":[");
                    } else if (c0 == 't') {
                        MATCH_WTY_TAG(0x08u, "{\"tag\":\"div\",\"data\":{\"content\":\"tags\"},\"content\":[");
                    } else if (c0 == 'r') {
                        MATCH_WTY_TAG(0x2Bu, "{\"tag\":\"div\",\"data\":{\"content\":\"related-words\"},\"lang\":\"en\",\"content\":[");
                    } else if (c0 == 's') {
                        MATCH_WTY_TAG(0x2Cu, "{\"tag\":\"div\",\"data\":{\"content\":\"synonyms\"},\"content\":{\"tag\":\"ul\",\"data\":{\"content\":\"synonyms-list\"},\"content\":[");
                    } else if (c0 == 'a') {
                        MATCH_WTY_TAG(0x2Du, "{\"tag\":\"div\",\"data\":{\"content\":\"antonyms\"},\"content\":{\"tag\":\"ul\",\"data\":{\"content\":\"antonyms-list\"},\"content\":[");
                    } else if (c0 == 'b') {
                        MATCH_WTY_TAG(0x0Cu, "{\"tag\":\"div\",\"data\":{\"content\":\"backlink\"},\"content\":[{\"tag\":\"a\",\"href\":\"https://en.wiktionary.org/wiki/");
                    }
                    MATCH_WTY_TAG(0x13u, "{\"tag\":\"div\",\"data\":{\"content\":\"");
                } else if (rem >= 30u && p[23] == 'l') {
                    MATCH_WTY_TAG(0x3Du, "{\"tag\":\"div\",\"data\":{\"class\":\"");
                }
            } else if (k == 'c') {
                MATCH_WTY_TAG(0x2Au, "{\"tag\":\"div\",\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"tags\"},\"content\":[");
                MATCH_WTY_TAG(0x11u, "{\"tag\":\"div\",\"content\":[");
            } else if (k == 's') {
                MATCH_WTY_TAG(0x3Cu, "{\"tag\":\"div\",\"style\":{");
            } else if (k == 'l') {
                MATCH_WTY_TAG(0x3Bu, "{\"tag\":\"div\",\"lang\":\"");
            }
        } else if (t1 == 'e') {
            if (rem >= 50u && p[49] == '-') {
                const uint8_t d0 = rem > 50u ? p[50] : 0u;
                if (d0 == 'e') {
                    MATCH_WTY_TAG(0x05u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"1 example\"},{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                    MATCH_WTY_TAG(0x20u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"2 examples\"},{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                    MATCH_WTY_TAG(0x21u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"3 examples\"},{\"tag\":\"div\",\"data\":{\"content\":\"extra-info\"},\"content\":{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence\"},\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"example-sentence-a\"},\"lang\":\"en\",\"content\":[");
                    MATCH_WTY_TAG(0x23u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-examples\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"");
                } else if (d0 == 'E') {
                    MATCH_WTY_TAG(0x04u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-Etymology\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"Etymology\"},{\"tag\":\"div\",\"data\":{\"content\":\"Etymology-content\"},\"content\":\"");
                } else if (d0 == 'G') {
                    MATCH_WTY_TAG(0x22u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-Grammar\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"Grammar\"},{\"tag\":\"div\",\"data\":{\"content\":\"Grammar-content\"},\"content\":\"");
                }
            }
            MATCH_WTY_TAG(0x24u, "{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-");
        }
    } else if (t == 's') {
        const uint8_t t1 = p[9];
        if (t1 == 'p') {
            const uint8_t k = p[15];
            if (k == 't') {
                MATCH_WTY_TAG(0x10u, "{\"tag\":\"span\",\"title\":\"");
            } else if (k == 'd') {
                MATCH_WTY_TAG(0x0Fu, "{\"tag\":\"span\",\"data\":{\"content\":\"bold-text\"},\"content\":\"");
                MATCH_WTY_TAG(0x14u, "{\"tag\":\"span\",\"data\":{\"content\":\"");
            } else if (k == 's') {
                MATCH_WTY_TAG(0x35u, "{\"tag\":\"span\",\"style\":{");
            } else if (k == 'l') {
                MATCH_WTY_TAG(0x36u, "{\"tag\":\"span\",\"lang\":\"");
            } else if (k == 'c') {
                MATCH_WTY_TAG(0x37u, "{\"tag\":\"span\",\"content\":");
            }
        } else if (t1 == 'u') {
            MATCH_WTY_TAG(0x25u, "{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"");
        }
    } else if (t == 'l') {
        const uint8_t k = p[13];
        if (k == 'c') {
            MATCH_WTY_TAG(0x06u, "{\"tag\":\"li\",\"content\":[{\"tag\":\"div\",\"content\":[");
            MATCH_WTY_TAG(0x12u, "{\"tag\":\"li\",\"content\":[");
            MATCH_WTY_TAG(0x34u, "{\"tag\":\"li\",\"content\":\"");
        } else if (k == 'd') {
            MATCH_WTY_TAG(0x2Eu, "{\"tag\":\"li\",\"data\":{\"content\":\"synonym-item\"},\"content\":\"");
            MATCH_WTY_TAG(0x2Fu, "{\"tag\":\"li\",\"data\":{\"content\":\"antonym-item\"},\"content\":\"");
        }
    } else if (t == 'o') {
        MATCH_WTY_TAG(0x0Bu, "{\"tag\":\"ol\",\"data\":{\"content\":\"glosses\"},\"lang\":\"en\",\"content\":[");
    } else if (t == 'a') {
        MATCH_WTY_TAG(0x3Eu, "{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/");
        MATCH_WTY_TAG(0x30u, "{\"tag\":\"a\",\"href\":\"https://en.wiktionary.org/wiki/");
        MATCH_WTY_TAG(0x33u, "{\"tag\":\"a\",\"href\":\"");
    } else if (t == 'u') {
        MATCH_WTY_TAG(0x31u, "{\"tag\":\"ul\",\"content\":[");
        MATCH_WTY_TAG(0x32u, "{\"tag\":\"ul\",\"data\":{\"content\":\"");
    }
    return 8u;
}

#undef MATCH_WTY_TAG

/* A recognized category consumes the following content prefix too. Otherwise
 * leave the cursor inside the category string and the data object open. */
static inline uint8_t match_wty_v2_category(const uint8_t* src, uint32_t len, uint32_t* pos) {
    const uint32_t rem = len - *pos;
    if (rem == 0u) { return 0x47u; }
    const uint8_t* p = src + *pos;
#define MATCH_CATEGORY(name, code) \
    do { \
        static const char prefix[] = name "\"},\"content\":\""; \
        const uint32_t size = (uint32_t)(sizeof(prefix) - 1u); \
        if (p[0] == prefix[0] && rem >= size && bytes_equal_lit(p, prefix, size)) { \
            *pos += size; \
            return (code); \
        } \
    } while (0)
    MATCH_CATEGORY("topic", 0x3Fu);
    MATCH_CATEGORY("partOfSpeech", 0x40u);
    MATCH_CATEGORY("grammar", 0x41u);
    MATCH_CATEGORY("register", 0x42u);
    MATCH_CATEGORY("archaism", 0x43u);
    MATCH_CATEGORY("variety", 0x44u);
    MATCH_CATEGORY("usage", 0x45u);
    MATCH_CATEGORY("morphology", 0x46u);
#undef MATCH_CATEGORY
    return 0x47u;
}

static inline int is_wty_ascii_safe(const uint8_t* p, uint32_t n) {
    if (n == 0u) { return 0; }
    for (uint32_t i = 0u; i < n; ++i) {
        const uint8_t c = p[i];
        if (c < 0x20u || c > 0x7eu || c == '"' || c == '\\') { return 0; }
    }
    return 1;
}

static inline uint32_t match_wty_v2_closing(
    const uint8_t* p, uint32_t rem, uint8_t* out_code1, uint8_t* out_code2, const char** out_seq
) {
    if (rem < 3u) { return 0u; }
    const uint8_t b0 = p[0], b1 = p[1];
    if (b0 == ']' && b1 == '}') {
        if (rem >= 14u && bytes_equal_lit(p, "]}]}}]}]}]}]},", 14u)) { *out_code1 = 0x1Fu; *out_code2 = 0x4Au; *out_seq = "]}]}}]}]}]}]},"; return 14u; }
        if (rem >= 12u && bytes_equal_lit(p, "]}]}}]}]}]},", 12u))   { *out_code1 = 0x1Au; *out_code2 = 0u;    *out_seq = "]}]}}]}]}]},";   return 12u; }
        if (rem >= 10u && bytes_equal_lit(p, "]}]}}]}]},", 10u))     { *out_code1 = 0x1Fu; *out_code2 = 0x50u; *out_seq = "]}]}}]}]},";     return 10u; }
        if (rem >= 7u  && bytes_equal_lit(p, "]}]}]},", 7u))         { *out_code1 = 0x1Cu; *out_code2 = 0u;    *out_seq = "]}]}]},";         return 7u; }
        if (rem >= 6u  && bytes_equal_lit(p, "]}]}},", 6u))          { *out_code1 = 0x1Fu; *out_code2 = 0x4Eu; *out_seq = "]}]}},";          return 6u; }
        if (rem >= 5u  && bytes_equal_lit(p, "]}]},", 5u))           { *out_code1 = 0x1Eu; *out_code2 = 0u;    *out_seq = "]}]},";           return 5u; }
        if (p[2] == ',')                                             { *out_code1 = 0x1Fu; *out_code2 = 0x4Cu; *out_seq = "]},";             return 3u; }
        return 0u;
    }
    if (b0 == '}' && b1 == ']') {
        if (rem >= 13u && bytes_equal_lit(p, "}]}}]}]}]}]},", 13u))  { *out_code1 = 0x1Fu; *out_code2 = 0x4Bu; *out_seq = "}]}}]}]}]}]},";  return 13u; }
        if (rem >= 13u && bytes_equal_lit(p, "}]}]}}]}]}]},", 13u))  { *out_code1 = 0x1Fu; *out_code2 = 0x76u; *out_seq = "}]}]}}]}]}]},";  return 13u; }
        if (rem >= 11u && bytes_equal_lit(p, "}]}}]}]}]},", 11u))    { *out_code1 = 0x1Fu; *out_code2 = 0x4Du; *out_seq = "}]}}]}]}]},";    return 11u; }
        if (rem >= 9u  && bytes_equal_lit(p, "}]}}]}]},", 9u))       { *out_code1 = 0x1Fu; *out_code2 = 0x75u; *out_seq = "}]}}]}]},";       return 9u; }
        if (rem >= 8u  && bytes_equal_lit(p, "}]}]}]},", 8u))        { *out_code1 = 0x1Bu; *out_code2 = 0u;    *out_seq = "}]}]}]},";        return 8u; }
        if (rem >= 7u  && bytes_equal_lit(p, "}]}}]},", 7u))         { *out_code1 = 0x1Fu; *out_code2 = 0x4Fu; *out_seq = "}]}}]},";         return 7u; }
        if (rem >= 7u  && bytes_equal_lit(p, "}]}]}},", 7u))         { *out_code1 = 0x1Fu; *out_code2 = 0x77u; *out_seq = "}]}]}},";         return 7u; }
        if (rem >= 5u  && bytes_equal_lit(p, "}]}},", 5u))           { *out_code1 = 0x1Fu; *out_code2 = 0x51u; *out_seq = "}]}},";           return 5u; }
        if (rem >= 4u  && bytes_equal_lit(p, "}]},", 4u))            { *out_code1 = 0x1Du; *out_code2 = 0u;    *out_seq = "}]},";            return 4u; }
        return 0u;
    }
    return 0u;
}

static __attribute__((noinline)) uint32_t match_wty_gram_template(const uint8_t* p, uint32_t rem, uint8_t* out_code) {
    const uint8_t c0 = p[0];
    if (c0 == ' ') {
        if (rem < 9u || p[1] != '(') { return 0u; }
        const uint8_t c2 = p[2];
        if (c2 == 'p') {
            if (rem >= 14u && bytes_equal_lit(p, " (plural only)", 14u)) { *out_code = 0x68u; return 14u; }
            if (rem >= 9u && bytes_equal_lit(p, " (plural ", 9u)) { *out_code = 0x59u; return 9u; }
        } else if (c2 == 't') {
            if (rem >= 39u && bytes_equal_lit(p, " (third-person singular simple present ", 39u)) { *out_code = 0x52u; return 39u; }
        } else if (c2 == 'c') {
            if (rem >= 36u && bytes_equal_lit(p, " (countable and uncountable, plural ", 36u)) { *out_code = 0x55u; return 36u; }
            if (rem >= 14u && bytes_equal_lit(p, " (comparative ", 14u)) { *out_code = 0x5Au; return 14u; }
            if (rem >= 13u && bytes_equal_lit(p, " (comparable)", 13u)) { *out_code = 0x69u; return 13u; }
        } else if (c2 == 'u') {
            if (rem >= 30u && bytes_equal_lit(p, " (usually uncountable, plural ", 30u)) { *out_code = 0x56u; return 30u; }
            if (rem >= 14u && bytes_equal_lit(p, " (uncountable)", 14u)) { *out_code = 0x58u; return 14u; }
        } else if (c2 == 'n') {
            if (rem >= 17u && bytes_equal_lit(p, " (not comparable)", 17u)) { *out_code = 0x57u; return 17u; }
        }
    } else if (c0 == ',' && rem >= 14u && p[1] == ' ') {
        const uint8_t c2 = p[2];
        if (c2 == 'p') {
            if (rem >= 21u && bytes_equal_lit(p, ", present participle ", 21u)) { *out_code = 0x53u; return 21u; }
        } else if (c2 == 's') {
            if (rem >= 34u && bytes_equal_lit(p, ", simple past and past participle ", 34u)) { *out_code = 0x54u; return 34u; }
            if (rem >= 14u && bytes_equal_lit(p, ", superlative ", 14u)) { *out_code = 0x5Bu; return 14u; }
        }
    }
    return 0u;
}

static __attribute__((noinline)) uint32_t match_wty_etym_template(const uint8_t* p, uint32_t rem, uint8_t* out_code) {
    const uint8_t c0 = p[0];
    if (c0 == 'F') {
        if (rem >= 20u && bytes_equal_lit(p, "From Middle English ", 20u)) { *out_code = 0x5Cu; return 20u; }
        if (rem >= 17u && bytes_equal_lit(p, "From Old English ", 17u)) { *out_code = 0x5Du; return 17u; }
    } else if (c0 == 'f') {
        if (rem >= 25u && bytes_equal_lit(p, "from Proto-Indo-European ", 25u)) { *out_code = 0x5Eu; return 25u; }
        if (rem >= 20u && bytes_equal_lit(p, "from Proto-Germanic ", 20u)) { *out_code = 0x5Fu; return 20u; }
        if (rem >= 11u && bytes_equal_lit(p, "from Latin ", 11u)) { *out_code = 0x60u; return 11u; }
        if (rem >= 19u && bytes_equal_lit(p, "from Ancient Greek ", 19u)) { *out_code = 0x61u; return 19u; }
        if (rem >= 16u && bytes_equal_lit(p, "from Old French ", 16u)) { *out_code = 0x62u; return 16u; }
    } else if (c0 == 'E') {
        if (rem >= 16u && bytes_equal_lit(p, "Etymology tree\\n", 16u)) { *out_code = 0x63u; return 16u; }
    }
    return 0u;
}

static __attribute__((noinline)) uint32_t match_wty_etym_nl_lang(const uint8_t* p, uint32_t rem, uint8_t* out_code) {
    if (rem < 6u) { return 0u; }
    const uint8_t c0 = p[0];
    if (c0 == 'P') {
        if (rem >= 20u && bytes_equal_lit(p, "Proto-Indo-European ", 20u)) { *out_code = 0x6Au; return 20u; }
        if (rem >= 20u && bytes_equal_lit(p, "Proto-West Germanic ", 20u)) { *out_code = 0x71u; return 20u; }
        if (rem >= 15u && bytes_equal_lit(p, "Proto-Germanic ", 15u)) { *out_code = 0x70u; return 15u; }
        if (rem >= 15u && bytes_equal_lit(p, "Proto-Hellenic ", 15u)) { *out_code = 0x72u; return 15u; }
        if (rem >= 13u && bytes_equal_lit(p, "Proto-Italic ", 13u)) { *out_code = 0x6Eu; return 13u; }
    } else if (c0 == 'E') {
        if (rem >= 8u && bytes_equal_lit(p, "English ", 8u)) { *out_code = 0x6Bu; return 8u; }
    } else if (c0 == 'A') {
        if (rem >= 14u && bytes_equal_lit(p, "Ancient Greek ", 14u)) { *out_code = 0x6Cu; return 14u; }
    } else if (c0 == 'M') {
        if (rem >= 15u && bytes_equal_lit(p, "Middle English ", 15u)) { *out_code = 0x6Du; return 15u; }
    } else if (c0 == 'L') {
        if (rem >= 6u && bytes_equal_lit(p, "Latin ", 6u)) { *out_code = 0x6Fu; return 6u; }
    } else if (c0 == 'O') {
        if (rem >= 12u && bytes_equal_lit(p, "Old English ", 12u)) { *out_code = 0x74u; return 12u; }
        if (rem >= 11u && bytes_equal_lit(p, "Old French ", 11u)) { *out_code = 0x73u; return 11u; }
    }
    return 0u;
}

static inline int parse_and_copy_wty_v2_plain_string(
    const uint8_t* src, uint32_t len, uint32_t* io_p,
    uint8_t** io_dst, uint8_t* const dst_end,
    const uint8_t* word_ptr, uint32_t word_len, int word_ascii_safe,
    int* out_echo_used
) {
    uint32_t i = *io_p;
    uint8_t* dst = *io_dst;
    const int can_echo = (word_ascii_safe && word_len >= 4u);

#if defined(__wasm_simd128__)
    const v128_t v_quote = wasm_i8x16_splat('"');
    const v128_t v_bslash = wasm_i8x16_splat('\\');
    const v128_t v_space = wasm_i8x16_splat(0x20);
    if (!can_echo) {
        while (i + 16u <= len && (uint32_t)(dst_end - dst) >= 16u) {
            const v128_t v = wasm_v128_load(src + i);
            const v128_t spec = wasm_v128_or(
                wasm_v128_or(wasm_i8x16_eq(v, v_quote), wasm_i8x16_eq(v, v_bslash)),
                wasm_u8x16_lt(v, v_space)
            );
            const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(spec);
            if (mask == 0u) {
                wasm_v128_store(dst, v);
                i += 16u;
                dst += 16u;
                continue;
            }
            const uint32_t bit = (uint32_t)__builtin_ctz(mask);
            wasm_v128_store(dst, v);
            i += bit;
            dst += bit;
            if (src[i] == '"') {
                *dst++ = '"';
                *io_p = i + 1u;
                *io_dst = dst;
                return 1;
            }
            break;
        }
    } else {
        const v128_t v_w0 = wasm_i8x16_splat((int8_t)word_ptr[0]);
        const v128_t v_w1 = wasm_i8x16_splat((int8_t)word_ptr[1]);
        while (i + 17u <= len && (uint32_t)(dst_end - dst) >= 16u) {
            const v128_t v = wasm_v128_load(src + i);
            const v128_t v_next = wasm_v128_load(src + i + 1u);
            const v128_t spec = wasm_v128_or(
                wasm_v128_or(
                    wasm_v128_or(wasm_i8x16_eq(v, v_quote), wasm_i8x16_eq(v, v_bslash)),
                    wasm_u8x16_lt(v, v_space)
                ),
                wasm_v128_and(wasm_i8x16_eq(v, v_w0), wasm_i8x16_eq(v_next, v_w1))
            );
            const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(spec);
            if (mask == 0u) {
                wasm_v128_store(dst, v);
                i += 16u;
                dst += 16u;
                continue;
            }
            const uint32_t bit = (uint32_t)__builtin_ctz(mask);
            wasm_v128_store(dst, v);
            i += bit;
            dst += bit;
            const uint8_t ch = src[i];
            if (ch == '"') {
                *dst++ = '"';
                *io_p = i + 1u;
                *io_dst = dst;
                return 1;
            }
            if (ch == word_ptr[0] && src[i + 1u] == word_ptr[1]) {
                if (len - i >= word_len && bytes_equal_lit(src + i, (const char*)word_ptr, word_len)) {
                    *dst++ = 0x18u;
                    if (out_echo_used != 0) { *out_echo_used = 1; }
                    i += word_len;
                    continue;
                }
                if (word_len >= 5u && len - i >= word_len - 1u && bytes_equal_lit(src + i, (const char*)word_ptr, word_len - 1u)) {
                    *dst++ = 0x19u;
                    if (out_echo_used != 0) { *out_echo_used = 1; }
                    i += word_len - 1u;
                    continue;
                }
                *dst++ = ch;
                ++i;
                continue;
            }
            break;
        }
    }
#endif
    while (i < len) {
        const uint8_t c = src[i];
        if (c == '"') {
            if (dst >= dst_end) { return 0; }
            *dst++ = '"';
            *io_p = i + 1u;
            *io_dst = dst;
            return 1;
        }
        if (c == '\\') {
            if (i + 1u >= len) { return 0; }
            const uint8_t esc = src[i + 1u];
            if (esc == 'u') {
                if (i + 6u > len || (uint32_t)(dst_end - dst) < 6u) { return 0; }
                for (uint32_t j = i + 2u; j < i + 6u; ++j) {
                    if (!is_hex_digit(src[j])) { return 0; }
                }
                __builtin_memcpy(dst, src + i, 6u);
                dst += 6u;
                i += 6u;
                continue;
            }
            if (esc != '"' && esc != '\\' && esc != '/' && esc != 'b' && esc != 'f' && esc != 'n' && esc != 'r' && esc != 't') {
                return 0;
            }
            if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
            dst[0] = '\\';
            dst[1] = esc;
            dst += 2u;
            i += 2u;
            continue;
        }
        if (c < 0x20u) { return 0; }
        if (can_echo && c == word_ptr[0]) {
            if (len - i >= word_len && bytes_equal_lit(src + i, (const char*)word_ptr, word_len)) {
                if (dst >= dst_end) { return 0; }
                *dst++ = 0x18u;
                if (out_echo_used != 0) { *out_echo_used = 1; }
                i += word_len;
                continue;
            }
            if (word_len >= 5u && len - i >= word_len - 1u && bytes_equal_lit(src + i, (const char*)word_ptr, word_len - 1u)) {
                if (dst >= dst_end) { return 0; }
                *dst++ = 0x19u;
                if (out_echo_used != 0) { *out_echo_used = 1; }
                i += word_len - 1u;
                continue;
            }
        }
        if (dst >= dst_end) { return 0; }
        *dst++ = c;
        ++i;
    }
    return 0;
}

static inline int parse_and_copy_wty_v2_array_string(
    const uint8_t* src, uint32_t len, uint32_t* io_p,
    uint8_t** io_dst, uint8_t* const dst_end,
    const uint8_t* word_ptr, uint32_t word_len, int word_ascii_safe,
    int* out_echo_used
) {
    uint32_t i = *io_p;
    uint8_t* dst = *io_dst;
    if (len - i >= 14u) {
        const uint8_t c0 = src[i];
        if (c0 == 'A') {
            if (len - i >= 20u && bytes_equal_lit(src + i, "Alternative form of ", 20u)) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = 0x64u; dst += 2u; i += 20u;
                *io_p = i; *io_dst = dst;
            } else if (len - i >= 24u && bytes_equal_lit(src + i, "Alternative spelling of ", 24u)) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = 0x65u; dst += 2u; i += 24u;
                *io_p = i; *io_dst = dst;
            } else if (len - i >= 15u && bytes_equal_lit(src + i, "A surname from ", 15u)) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = 0x66u; dst += 2u; i += 15u;
                *io_p = i; *io_dst = dst;
            }
        } else if (c0 == 'P' && bytes_equal_lit(src + i, "Pertaining to ", 14u)) {
            if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
            dst[0] = 0x1Fu; dst[1] = 0x67u; dst += 2u; i += 14u;
            *io_p = i; *io_dst = dst;
        }
    }
    return parse_and_copy_wty_v2_plain_string(src, len, io_p, io_dst, dst_end, word_ptr, word_len, word_ascii_safe, out_echo_used);
}

static __attribute__((noinline)) int parse_and_copy_wty_v2_rich_string(
    const uint8_t* src, uint32_t len, uint32_t* io_p,
    uint8_t** io_dst, uint8_t* const dst_end,
    const uint8_t* word_ptr, uint32_t word_len, int word_ascii_safe,
    int string_kind, int is_grammar_root_def,
    uint32_t* out_word_end_off,
    int* out_echo_used
) {
    uint32_t i = *io_p;
    uint8_t* dst = *io_dst;
    uint32_t word_decl_end = 0u;
    int can_echo = (!is_grammar_root_def && word_ascii_safe && word_len >= 4u);

    if (is_grammar_root_def) {
        const uint32_t start_i = i;
        int ascii_ok = 1;
        while (i < len) {
            const uint8_t c = src[i];
            if (c == '"') { break; }
            if (c == ' ' && i + 1u < len && src[i + 1u] == '(') { break; }
            if (c == '\\') { ascii_ok = 0; break; }
            if (c < 0x20u) { return 0; }
            if (c > 0x7eu) { ascii_ok = 0; }
            if (dst >= dst_end) { return 0; }
            *dst++ = c;
            ++i;
        }
        if (i > start_i && ascii_ok) {
            word_ptr = src + start_i;
            word_len = i - start_i;
            word_ascii_safe = 1;
            word_decl_end = word_len;
            can_echo = (word_len >= 4u);
        }
        if (out_word_end_off != 0) { *out_word_end_off = word_decl_end; }
    } else if (string_kind == 3 && len - i >= 14u) {
        const uint8_t c0 = src[i];
        if (c0 == 'A') {
            if (len - i >= 20u && bytes_equal_lit(src + i, "Alternative form of ", 20u)) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = 0x64u; dst += 2u; i += 20u;
            } else if (len - i >= 24u && bytes_equal_lit(src + i, "Alternative spelling of ", 24u)) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = 0x65u; dst += 2u; i += 24u;
            } else if (len - i >= 15u && bytes_equal_lit(src + i, "A surname from ", 15u)) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = 0x66u; dst += 2u; i += 15u;
            }
        } else if (c0 == 'P' && len - i >= 14u && bytes_equal_lit(src + i, "Pertaining to ", 14u)) {
            if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
            dst[0] = 0x1Fu; dst[1] = 0x67u; dst += 2u; i += 14u;
        }
    }

#if defined(__wasm_simd128__)
    const v128_t v_quote = wasm_i8x16_splat('"');
    const v128_t v_bslash = wasm_i8x16_splat('\\');
    const v128_t v_space = wasm_i8x16_splat(0x20);
    if (!can_echo && string_kind != 1 && string_kind != 2) {
        while (i + 16u <= len && (uint32_t)(dst_end - dst) >= 16u) {
            const v128_t v = wasm_v128_load(src + i);
            const v128_t spec = wasm_v128_or(
                wasm_v128_or(wasm_i8x16_eq(v, v_quote), wasm_i8x16_eq(v, v_bslash)),
                wasm_u8x16_lt(v, v_space)
            );
            const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(spec);
            if (mask == 0u) {
                wasm_v128_store(dst, v);
                i += 16u;
                dst += 16u;
                continue;
            }
            const uint32_t bit = (uint32_t)__builtin_ctz(mask);
            wasm_v128_store(dst, v);
            i += bit;
            dst += bit;
            if (src[i] == '"') {
                *dst++ = '"';
                *io_p = i + 1u;
                *io_dst = dst;
                return 1;
            }
            break;
        }
    } else {
        const v128_t v_w0 = wasm_i8x16_splat((int8_t)(can_echo ? word_ptr[0] : '"'));
        const v128_t v_w1 = wasm_i8x16_splat((int8_t)(can_echo ? word_ptr[1] : '"'));
        const v128_t v_sp = wasm_i8x16_splat(' ');
        const v128_t v_lp = wasm_i8x16_splat('(');
        const v128_t v_cm = wasm_i8x16_splat(',');
        const v128_t v_F = wasm_i8x16_splat('F');
        const v128_t v_f = wasm_i8x16_splat('f');
        const v128_t v_r = wasm_i8x16_splat('r');
        const v128_t v_E = wasm_i8x16_splat('E');
        const v128_t v_t = wasm_i8x16_splat('t');
        while (i + 17u <= len && (uint32_t)(dst_end - dst) >= 16u) {
            const v128_t v = wasm_v128_load(src + i);
            const v128_t v_next = wasm_v128_load(src + i + 1u);
            v128_t spec = wasm_v128_or(
                wasm_v128_or(wasm_i8x16_eq(v, v_quote), wasm_i8x16_eq(v, v_bslash)),
                wasm_u8x16_lt(v, v_space)
            );
            if (can_echo) {
                spec = wasm_v128_or(spec, wasm_v128_and(wasm_i8x16_eq(v, v_w0), wasm_i8x16_eq(v_next, v_w1)));
            }
            if (string_kind == 1) {
                spec = wasm_v128_or(
                    spec,
                    wasm_v128_or(
                        wasm_v128_and(wasm_i8x16_eq(v, v_sp), wasm_i8x16_eq(v_next, v_lp)),
                        wasm_v128_and(wasm_i8x16_eq(v, v_cm), wasm_i8x16_eq(v_next, v_sp))
                    )
                );
            } else if (string_kind == 2) {
                spec = wasm_v128_or(
                    spec,
                    wasm_v128_or(
                        wasm_v128_and(wasm_i8x16_eq(v, v_F), wasm_i8x16_eq(v_next, v_r)),
                        wasm_v128_or(
                            wasm_v128_and(wasm_i8x16_eq(v, v_f), wasm_i8x16_eq(v_next, v_r)),
                            wasm_v128_and(wasm_i8x16_eq(v, v_E), wasm_i8x16_eq(v_next, v_t))
                        )
                    )
                );
            }
            const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(spec);
            if (mask == 0u) {
                wasm_v128_store(dst, v);
                i += 16u;
                dst += 16u;
                continue;
            }
            const uint32_t bit = (uint32_t)__builtin_ctz(mask);
            wasm_v128_store(dst, v);
            i += bit;
            dst += bit;
            const uint8_t ch = src[i];
            if (ch == '"') {
                *dst++ = '"';
                *io_p = i + 1u;
                *io_dst = dst;
                return 1;
            }
            if (ch == '\\') {
                if (string_kind == 2 && i + 2u < len && src[i + 1u] == 'n') {
                    uint8_t lcode = 0u;
                    const uint32_t llen = match_wty_etym_nl_lang(src + i + 2u, len - (i + 2u), &lcode);
                    if (llen != 0u) {
                        if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                        dst[0] = 0x1Fu; dst[1] = lcode; dst += 2u; i += 2u + llen;
                        continue;
                    }
                }
                break;
            }
            if (can_echo && ch == word_ptr[0] && src[i + 1u] == word_ptr[1]) {
                if (len - i >= word_len && bytes_equal_lit(src + i, (const char*)word_ptr, word_len)) {
                    *dst++ = 0x18u;
                    if (out_echo_used != 0) { *out_echo_used = 1; }
                    i += word_len;
                    continue;
                }
                if (word_len >= 5u && len - i >= word_len - 1u && bytes_equal_lit(src + i, (const char*)word_ptr, word_len - 1u)) {
                    *dst++ = 0x19u;
                    if (out_echo_used != 0) { *out_echo_used = 1; }
                    i += word_len - 1u;
                    continue;
                }
                *dst++ = ch;
                ++i;
                continue;
            }
            if (string_kind == 1 && (ch == ' ' || ch == ',')) {
                uint8_t tcode = 0u;
                const uint32_t tlen = match_wty_gram_template(src + i, len - i, &tcode);
                if (tlen != 0u) {
                    if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                    dst[0] = 0x1Fu; dst[1] = tcode; dst += 2u; i += tlen;
                    continue;
                }
                *dst++ = ch;
                ++i;
                continue;
            }
            if (string_kind == 2 && (ch == 'F' || ch == 'f' || ch == 'E')) {
                uint8_t tcode = 0u;
                const uint32_t tlen = match_wty_etym_template(src + i, len - i, &tcode);
                if (tlen != 0u) {
                    if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                    dst[0] = 0x1Fu; dst[1] = tcode; dst += 2u; i += tlen;
                    continue;
                }
                *dst++ = ch;
                ++i;
                continue;
            }
            break;
        }
    }
#endif
    while (i < len) {
        const uint8_t c = src[i];
        if (c == '"') {
            if (dst >= dst_end) { return 0; }
            *dst++ = '"';
            *io_p = i + 1u;
            *io_dst = dst;
            return 1;
        }
        if (c == '\\') {
            if (i + 1u >= len) { return 0; }
            const uint8_t esc = src[i + 1u];
            if (esc == 'n' && string_kind == 2 && i + 2u < len) {
                uint8_t lcode = 0u;
                const uint32_t llen = match_wty_etym_nl_lang(src + i + 2u, len - (i + 2u), &lcode);
                if (llen != 0u) {
                    if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                    dst[0] = 0x1Fu; dst[1] = lcode; dst += 2u; i += 2u + llen;
                    continue;
                }
            }
            if (esc == 'u') {
                if (i + 6u > len || (uint32_t)(dst_end - dst) < 6u) { return 0; }
                for (uint32_t j = i + 2u; j < i + 6u; ++j) {
                    if (!is_hex_digit(src[j])) { return 0; }
                }
                __builtin_memcpy(dst, src + i, 6u);
                dst += 6u;
                i += 6u;
                continue;
            }
            if (esc != '"' && esc != '\\' && esc != '/' && esc != 'b' && esc != 'f' && esc != 'n' && esc != 'r' && esc != 't') {
                return 0;
            }
            if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
            dst[0] = '\\';
            dst[1] = esc;
            dst += 2u;
            i += 2u;
            continue;
        }
        if (c < 0x20u) { return 0; }
        if (can_echo && c == word_ptr[0]) {
            if (len - i >= word_len && bytes_equal_lit(src + i, (const char*)word_ptr, word_len)) {
                if (dst >= dst_end) { return 0; }
                *dst++ = 0x18u;
                if (out_echo_used != 0) { *out_echo_used = 1; }
                i += word_len;
                continue;
            }
            if (word_len >= 5u && len - i >= word_len - 1u && bytes_equal_lit(src + i, (const char*)word_ptr, word_len - 1u)) {
                if (dst >= dst_end) { return 0; }
                *dst++ = 0x19u;
                if (out_echo_used != 0) { *out_echo_used = 1; }
                i += word_len - 1u;
                continue;
            }
        }
        if (string_kind == 1 && (c == ' ' || c == ',')) {
            uint8_t tcode = 0u;
            const uint32_t tlen = match_wty_gram_template(src + i, len - i, &tcode);
            if (tlen != 0u) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = tcode; dst += 2u; i += tlen; continue;
            }
        }
        if (string_kind == 2 && (c == 'F' || c == 'f' || c == 'E')) {
            uint8_t tcode = 0u;
            const uint32_t tlen = match_wty_etym_template(src + i, len - i, &tcode);
            if (tlen != 0u) {
                if ((uint32_t)(dst_end - dst) < 2u) { return 0; }
                dst[0] = 0x1Fu; dst[1] = tcode; dst += 2u; i += tlen; continue;
            }
        }
        if (dst >= dst_end) { return 0; }
        *dst++ = c;
        ++i;
    }
    return 0;
}

static __attribute__((noinline)) int try_match_wty_v2_backlink_auto(
    const uint8_t* src, uint32_t len, uint32_t p,
    const uint8_t* word_ptr, uint32_t word_len,
    uint32_t* out_end
) {
    static const char k_open[] = "{\"tag\":\"div\",\"data\":{\"content\":\"backlink\"},\"content\":[{\"tag\":\"a\",\"href\":\"https://en.wiktionary.org/wiki/";
    static const char k_mid[] = "#English\",\"content\":\"Wiktionary\"},\" | \",{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/";
    static const char k_end[] = ".html\",\"content\":\"Kaikki\"}]}]}]";
    const uint32_t open_len = (uint32_t)(sizeof(k_open) - 1u);
    const uint32_t mid_len = (uint32_t)(sizeof(k_mid) - 1u);
    const uint32_t end_len = (uint32_t)(sizeof(k_end) - 1u);
    if (len - p < open_len || !bytes_equal_lit(src + p, k_open, open_len)) { return 0; }
    uint32_t q = p + open_len;
    for (uint32_t k = 0u; k < word_len; ++k) {
        const uint8_t ch = word_ptr[k];
        if (ch == ' ') {
            if (len - q < 3u || src[q] != '%' || src[q + 1u] != '2' || src[q + 2u] != '0') { return 0; }
            q += 3u;
        } else {
            if (q >= len || src[q] != ch) { return 0; }
            ++q;
        }
    }
    if (len - q < mid_len || !bytes_equal_lit(src + q, k_mid, mid_len)) { return 0; }
    q += mid_len;
    const uint32_t dir_len = word_len >= 2u ? 5u : 4u;
    if (len - q < dir_len + word_len + end_len) { return 0; }
    if (src[q] != word_ptr[0] || src[q + 1u] != '/' || src[q + 2u] != word_ptr[0]) { return 0; }
    if (word_len >= 2u) {
        if (src[q + 3u] != word_ptr[1] || src[q + 4u] != '/') { return 0; }
    } else {
        if (src[q + 3u] != '/') { return 0; }
    }
    q += dir_len;
    if (!bytes_equal_lit(src + q, (const char*)word_ptr, word_len)) { return 0; }
    q += word_len;
    if (!bytes_equal_lit(src + q, k_end, end_len)) { return 0; }
    *out_end = q + end_len;
    return 1;
}

static __attribute__((noinline)) int try_match_wty_v2_backlink_slug(
    const uint8_t* src, uint32_t len, uint32_t slug_start,
    uint8_t** io_dst, uint8_t* const dst_end, uint32_t* out_end
) {
    static const char k_mid[] = "#English\",\"content\":\"Wiktionary\"},\" | \",{\"tag\":\"a\",\"href\":\"https://kaikki.org/dictionary/English/meaning/";
    static const char k_end[] = ".html\",\"content\":\"Kaikki\"}]}]}]";
    const uint32_t mid_len = (uint32_t)(sizeof(k_mid) - 1u);
    const uint32_t end_len = (uint32_t)(sizeof(k_end) - 1u);
    const uint32_t limit = len - slug_start > 160u ? slug_start + 160u : len;
    uint32_t q = slug_start;
    while (q < limit) {
        const uint8_t c = src[q];
        if (c < 0x20u || c == '"' || c == '\\') { return 0; }
        if (c == '#') { break; }
        ++q;
    }
    if (q == slug_start || q >= limit || src[q] != '#') { return 0; }
    const uint32_t raw_slug_len = q - slug_start;
    if (len - q < mid_len || !bytes_equal_lit(src + q, k_mid, mid_len)) { return 0; }
    q += mid_len;
    uint8_t unenc[160];
    uint32_t ulen = 0u;
    for (uint32_t k = 0u; k < raw_slug_len; ++k) {
        const uint8_t ch = src[slug_start + k];
        if (ch == '%' && k + 2u < raw_slug_len && src[slug_start + k + 1u] == '2' && src[slug_start + k + 2u] == '0') {
            unenc[ulen++] = ' ';
            k += 2u;
        } else {
            unenc[ulen++] = ch;
        }
    }
    if (ulen == 0u || unenc[0] >= 0x80u || (ulen >= 2u && unenc[1] >= 0x80u)) { return 0; }
    const uint32_t dir_len = ulen >= 2u ? 5u : 4u;
    if (len - q < dir_len + ulen + end_len) { return 0; }
    if (src[q] != unenc[0] || src[q + 1u] != '/' || src[q + 2u] != unenc[0]) { return 0; }
    if (ulen >= 2u) {
        if (src[q + 3u] != unenc[1] || src[q + 4u] != '/') { return 0; }
    } else {
        if (src[q + 3u] != '/') { return 0; }
    }
    q += dir_len;
    if (!bytes_equal_lit(src + q, (const char*)unenc, ulen)) { return 0; }
    q += ulen;
    if (!bytes_equal_lit(src + q, k_end, end_len)) { return 0; }
    if ((uint32_t)(dst_end - *io_dst) < raw_slug_len + 1u) { return 0; }
    __builtin_memcpy(*io_dst, src + slug_start, raw_slug_len);
    *io_dst += raw_slug_len;
    *(*io_dst)++ = 0x17u;
    *out_end = q + end_len;
    return 1;
}

/* Some WTY tokens end at an opening quote, others inside a URL or before a container.
 * Only a complete JSON string can mark media. Keep the hint local until the parse succeeds. */
static inline void note_wty_media_marker(
    const uint8_t* src, uint32_t len, uint32_t body, int media_hints, uint32_t* local_media
) {
    if (media_hints && !*local_media && body < len && (src[body] == 'i' || src[body] == '\\') &&
        src[body - 1u] == '"' && is_media_marker_at(src, len, body - 1u)) {
        *local_media = 1u;
    }
}

static __attribute__((noinline)) int parse_and_encode_wty_sc_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len,
    const uint8_t* expr_ptr, uint32_t expr_len
) {
    enum {
        ARRAY_FIRST, ARRAY_AFTER_VALUE, ARRAY_VALUE,
        OBJECT_FIRST, OBJECT_COLON, OBJECT_VALUE, OBJECT_AFTER_VALUE, OBJECT_KEY
    };
    static const char k_gram_root[] =
        "[{\"type\":\"structured-content\",\"content\":[{\"tag\":\"div\",\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"preamble\"},\"content\":[{\"tag\":\"details\",\"data\":{\"content\":\"details-entry-Grammar\"},\"content\":[{\"tag\":\"summary\",\"data\":{\"content\":\"summary-entry\"},\"content\":\"Grammar\"},{\"tag\":\"div\",\"data\":{\"content\":\"Grammar-content\"},\"content\":\"";
    static const char k_sc_open[] = "[{\"type\":\"structured-content\",\"content\":[";
    const uint32_t gram_root_len = (uint32_t)(sizeof(k_gram_root) - 1u);
    const uint32_t sc_open_len = (uint32_t)(sizeof(k_sc_open) - 1u);

    if (dst_cap < 16u || len - start < 105u) { return 0; }
    uint8_t* dst = dst_start;
    uint8_t* const dst_end = dst_start + dst_cap;
    uint8_t parents[MAX_JSON_NESTING];
    uint32_t p = start;
    uint32_t depth = 0u;
    uint8_t state = ARRAY_FIRST;
    const uint8_t* word_ptr = 0;
    uint32_t word_len = 0u;
    int word_ascii_safe = 0;
    int word_from_expr_only = 0;
    int used_expr_relative = 0;
    int echo_used = 0;
    const int expr_wty_ok = (expr_ptr != 0 && expr_len >= 2u && expr_len <= 128u && is_wty_ascii_safe(expr_ptr, expr_len));
    uint32_t local_media = 0u;

    int last_was_string_close = 0;
    *dst++ = 0x08u;
    if (len - start >= gram_root_len && bytes_equal_lit(src + start, k_gram_root, gram_root_len)) {
        *dst++ = 0x01u;
        p = start + gram_root_len;
        parents[0] = ARRAY_AFTER_VALUE;
        parents[1] = OBJECT_AFTER_VALUE;
        parents[2] = ARRAY_AFTER_VALUE;
        parents[3] = OBJECT_AFTER_VALUE;
        parents[4] = ARRAY_AFTER_VALUE;
        parents[5] = OBJECT_AFTER_VALUE;
        parents[6] = ARRAY_AFTER_VALUE;
        parents[7] = OBJECT_AFTER_VALUE;
        parents[8] = ARRAY_AFTER_VALUE;
        depth = 10u;
        note_wty_media_marker(src, len, p, media_hints, &local_media);
        if (
            expr_wty_ok &&
            len - p >= expr_len &&
            bytes_equal_lit(src + p, (const char*)expr_ptr, expr_len) &&
            p + expr_len < len &&
            (src[p + expr_len] == '"' || (src[p + expr_len] == ' ' && p + expr_len + 1u < len && src[p + expr_len + 1u] == '('))
        ) {
            *dst++ = 0x18u;
            p += expr_len;
            word_ptr = expr_ptr;
            word_len = expr_len;
            word_ascii_safe = 1;
            used_expr_relative = 1;
            if (src[p] == '"') {
                *dst++ = '"';
                ++p;
            } else if (!parse_and_copy_wty_v2_rich_string(src, len, &p, &dst, dst_end, word_ptr, word_len, 1, 1, 0, 0, 0)) {
                return 0;
            }
        } else {
            const uint32_t w_start = p;
            uint32_t w_len = 0u;
            if (!parse_and_copy_wty_v2_rich_string(src, len, &p, &dst, dst_end, 0, 0u, 0, 1, 1, &w_len, 0)) {
                return 0;
            }
            if (w_len > 0u) {
                word_ptr = src + w_start;
                word_len = w_len;
                word_ascii_safe = is_wty_ascii_safe(word_ptr, word_len);
            }
        }
        last_was_string_close = 1;
        state = OBJECT_AFTER_VALUE;
    } else if (bytes_equal_lit(src + start, k_sc_open, sc_open_len)) {
        *dst++ = 0x02u;
        p = start + sc_open_len;
        parents[0] = ARRAY_AFTER_VALUE;
        parents[1] = OBJECT_AFTER_VALUE;
        depth = 3u;
        state = ARRAY_FIRST;
        if (expr_wty_ok) {
            word_ptr = expr_ptr;
            word_len = expr_len;
            word_ascii_safe = 1;
            word_from_expr_only = 1;
        }
    } else {
        return 0;
    }

    while (p < len && (uint32_t)(dst_end - dst) >= 4u) {
        const uint8_t c = src[p];
        if (c == '{' && (state == ARRAY_FIRST || state == ARRAY_VALUE || state == OBJECT_VALUE)) {
            last_was_string_close = 0;
            if (depth == 1u) { return 0; }
            const int at_content_root = depth == 3u && (state == ARRAY_FIRST || state == ARRAY_VALUE) &&
                parents[0] == ARRAY_AFTER_VALUE && parents[1] == OBJECT_AFTER_VALUE;
            if (at_content_root && word_ascii_safe && word_len >= 1u && word_len <= 128u &&
                try_match_wty_v2_backlink_auto(src, len, p, word_ptr, word_len, &p)) {
                *dst++ = 0x16u;
                if (word_from_expr_only) { used_expr_relative = 1; }
                goto complete;
            }

            uint8_t token;
            const uint32_t consumed = match_wty_v2_tag(src + p, len - p, &token);
            const uint8_t next_state = state == OBJECT_VALUE ? OBJECT_AFTER_VALUE : ARRAY_AFTER_VALUE;
            if (consumed == 0u) {
                if (depth >= MAX_JSON_NESTING) { return 0; }
                parents[depth - 1u] = next_state;
                ++depth;
                state = OBJECT_FIRST;
                *dst++ = '{';
                ++p;
                continue;
            }
            if (depth + 10u >= MAX_JSON_NESTING) { return 0; }
            if (token >= 0x20u) { *dst++ = 0x1Fu; }
            *dst++ = token;
            p += consumed;
            note_wty_media_marker(src, len, p, media_hints, &local_media);
            if (token == 0x0Cu && at_content_root &&
                try_match_wty_v2_backlink_slug(src, len, p, &dst, dst_end, &p)) {
                goto complete;
            }

            /* A token opens at least one object. Save the enclosing state once,
             * then push only the additional containers encoded in its prefix.
             * Container cases resume the loop; string cases share the tail. */
            parents[depth - 1u] = next_state;
            int allow_echo = 0;
            switch (token) {
                case 0x03u: /* Example sentence */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = OBJECT_AFTER_VALUE;
                    parents[depth + 2u] = ARRAY_AFTER_VALUE;
                    parents[depth + 3u] = OBJECT_AFTER_VALUE;
                    depth += 5u;
                    state = ARRAY_FIRST;
                    continue;
                case 0x05u: case 0x20u: case 0x21u: /* One, two or three examples */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = ARRAY_AFTER_VALUE;
                    parents[depth + 2u] = OBJECT_AFTER_VALUE;
                    parents[depth + 3u] = OBJECT_AFTER_VALUE;
                    parents[depth + 4u] = ARRAY_AFTER_VALUE;
                    parents[depth + 5u] = OBJECT_AFTER_VALUE;
                    depth += 7u;
                    state = ARRAY_FIRST;
                    continue;
                case 0x06u: case 0x2Au: /* Nested content arrays */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = ARRAY_AFTER_VALUE;
                    parents[depth + 2u] = OBJECT_AFTER_VALUE;
                    depth += 4u;
                    state = ARRAY_FIRST;
                    continue;
                case 0x26u: case 0x2Cu: case 0x2Du: /* Nested object with a list */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = OBJECT_AFTER_VALUE;
                    depth += 3u;
                    state = ARRAY_FIRST;
                    continue;
                case 0x08u: case 0x0Bu: case 0x0Eu: case 0x11u: case 0x12u:
                case 0x29u: case 0x2Bu: case 0x31u: /* Content array */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = ARRAY_FIRST;
                    continue;
                case 0x35u: case 0x3Cu: /* Style object */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = OBJECT_FIRST;
                    continue;
                case 0x37u: /* Span content of any type */
                    ++depth;
                    state = OBJECT_VALUE;
                    continue;
                case 0x10u: { /* Span title with optional tag category */
                    const uint32_t limit = len - p > 64u ? p + 64u : len;
                    uint32_t q = p;
                    while (q < limit && src[q] >= 0x20u && src[q] != '\\' && src[q] != '"') { ++q; }
                    static const char prefix[] = "\",\"data\":{\"content\":\"tag\",\"category\":\"";
                    const uint32_t size = (uint32_t)(sizeof(prefix) - 1u);
                    ++depth;
                    if (q == limit || len - q < size || !bytes_equal_lit(src + q, prefix, size)) { break; }
                    const uint32_t title_len = q - p;
                    if ((uint32_t)(dst_end - dst) < title_len + 4u) { return 0; }
                    __builtin_memcpy(dst, src + p, title_len);
                    dst += title_len;
                    p = q + size;
                    const uint8_t category = match_wty_v2_category(src, len, &p);
                    *dst++ = 0x1Fu;
                    *dst++ = category;
                    note_wty_media_marker(src, len, p, media_hints, &local_media);
                    if (category == 0x47u) {
                        parents[depth - 1u] = OBJECT_AFTER_VALUE;
                        ++depth;
                    }
                    break;
                }
                case 0x04u: case 0x22u: /* Etymology or grammar */
                case 0x0Cu: case 0x23u: /* Backlink or example summary */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = ARRAY_AFTER_VALUE;
                    depth += 3u;
                    break;
                case 0x13u: case 0x14u: case 0x24u: case 0x32u: case 0x3Du: /* Data attribute */
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    break;
                case 0x0Fu: case 0x25u: case 0x27u: case 0x28u:
                case 0x2Eu: case 0x2Fu: case 0x34u: /* Text that can repeat the headword */
                    allow_echo = word_ascii_safe;
                    ++depth;
                    break;
                default: /* String directly inside the tag object */
                    ++depth;
                    break;
            }
            if (token == 0x04u || token == 0x22u) {
                const int kind = token == 0x04u ? 2 : 1;
                if (!parse_and_copy_wty_v2_rich_string(src, len, &p, &dst, dst_end, word_ptr, word_len, word_ascii_safe, kind, 0, 0, word_from_expr_only ? &echo_used : 0)) { return 0; }
            } else if (!parse_and_copy_wty_v2_plain_string(src, len, &p, &dst, dst_end, word_ptr, word_len, allow_echo, word_from_expr_only ? &echo_used : 0)) {
                return 0;
            }
            last_was_string_close = 1;
            state = OBJECT_AFTER_VALUE;
            continue;
        }
        if (c == '}' && state == OBJECT_AFTER_VALUE && depth > 2u &&
            len - p >= 12u && load_u64_unaligned(src + p) == 0x65746e6f63222c7dULL &&
            load_u32_unaligned(src + p + 8u) == 0x3a22746eU) {
            last_was_string_close = 0;
            --depth;
            state = parents[depth - 1u];
            if (state != OBJECT_AFTER_VALUE) { return 0; }
            if (p + 12u < len && src[p + 12u] == '"') {
                dst[0] = 0x1Fu; dst[1] = 0x38u; dst += 2u;
                p += 13u;
                note_wty_media_marker(src, len, p, media_hints, &local_media);
                if (!parse_and_copy_wty_v2_plain_string(src, len, &p, &dst, dst_end, word_ptr, word_len, word_ascii_safe, word_from_expr_only ? &echo_used : 0)) { return 0; }
                last_was_string_close = 1;
                state = OBJECT_AFTER_VALUE;
                continue;
            }
            if (p + 12u < len && src[p + 12u] == '[') {
                if (depth >= MAX_JSON_NESTING) { return 0; }
                dst[0] = 0x1Fu; dst[1] = 0x39u; dst += 2u;
                p += 13u;
                parents[depth - 1u] = OBJECT_AFTER_VALUE;
                ++depth;
                state = ARRAY_FIRST;
                continue;
            }
            dst[0] = 0x1Fu; dst[1] = 0x3Au; dst += 2u;
            p += 12u;
            state = OBJECT_VALUE;
            continue;
        }
        if (c == '"') {
            const uint32_t s_open = p++;
            *dst++ = '"';
            note_wty_media_marker(src, len, p, media_hints, &local_media);
            if (state == OBJECT_FIRST || state == OBJECT_KEY) {
                if (!parse_and_copy_wty_v2_plain_string(src, len, &p, &dst, dst_end, 0, 0u, 0, 0)) { return 0; }
                if (depth == 2u) { return 0; }
                if ((src[s_open + 1u] == 't' || src[s_open + 1u] == '\\') && type_text_pair_at(src, len, s_open, p)) { return 0; }
                state = OBJECT_COLON;
                last_was_string_close = 0;
            } else if (state == OBJECT_VALUE) {
                if (!parse_and_copy_wty_v2_plain_string(src, len, &p, &dst, dst_end, word_ptr, word_len, word_ascii_safe, word_from_expr_only ? &echo_used : 0)) { return 0; }
                state = OBJECT_AFTER_VALUE;
                last_was_string_close = 1;
            } else if (state == ARRAY_FIRST || state == ARRAY_VALUE) {
                if (!parse_and_copy_wty_v2_array_string(src, len, &p, &dst, dst_end, word_ptr, word_len, word_ascii_safe, word_from_expr_only ? &echo_used : 0)) { return 0; }
                state = ARRAY_AFTER_VALUE;
                last_was_string_close = 1;
            } else {
                return 0;
            }
            continue;
        }
        if (c == '}' && last_was_string_close && dst > dst_start && dst[-1] == '"' &&
            state == OBJECT_AFTER_VALUE && depth > 2u &&
            len - p >= 3u && src[p + 1u] == ',' && src[p + 2u] == '"' &&
            parents[depth - 2u] == ARRAY_AFTER_VALUE) {
            dst[-1] = 0x07u;
            p += 3u;
            --depth;
            note_wty_media_marker(src, len, p, media_hints, &local_media);
            if (!parse_and_copy_wty_v2_array_string(src, len, &p, &dst, dst_end, word_ptr, word_len, word_ascii_safe, word_from_expr_only ? &echo_used : 0)) { return 0; }
            state = ARRAY_AFTER_VALUE;
            last_was_string_close = 1;
            continue;
        }
        if (c == ']' || c == '}') {
            if (last_was_string_close && dst > dst_start && dst[-1] == '"' &&
                len - p >= 3u && ((c == ']' && src[p + 1u] == '}') || (c == '}' && src[p + 1u] == ']')) &&
                (state == OBJECT_AFTER_VALUE || state == ARRAY_AFTER_VALUE)) {
                uint8_t cc1 = 0u, cc2 = 0u;
                const char* seq = 0;
                const uint32_t clen = match_wty_v2_closing(src + p, len - p, &cc1, &cc2, &seq);
                if (clen >= 3u && clen < depth + 2u) {
                    uint32_t td = depth;
                    uint8_t ts = state;
                    int ok = 1;
                    for (uint32_t k = 0u; k < clen - 1u; ++k) {
                        const uint8_t ch = (uint8_t)seq[k];
                        if (ch == ']') {
                            if (ts != ARRAY_FIRST && ts != ARRAY_AFTER_VALUE) { ok = 0; break; }
                        } else {
                            if (ts != OBJECT_FIRST && ts != OBJECT_AFTER_VALUE) { ok = 0; break; }
                        }
                        if (--td == 0u) { ok = 0; break; }
                        ts = parents[td - 1u];
                    }
                    if (ok && (ts == ARRAY_AFTER_VALUE || ts == OBJECT_AFTER_VALUE)) {
                        --dst;
                        *dst++ = cc1;
                        if (cc2 != 0u) { *dst++ = cc2; }
                        p += clen;
                        depth = td;
                        state = (ts == ARRAY_AFTER_VALUE) ? ARRAY_VALUE : OBJECT_KEY;
                        last_was_string_close = 0;
                        continue;
                    }
                }
            }
            last_was_string_close = 0;
            uint8_t closer = c;
            for (;;) {
                if (closer == ']') {
                    if (state != ARRAY_FIRST && state != ARRAY_AFTER_VALUE) { return 0; }
                } else {
                    if (state != OBJECT_FIRST && state != OBJECT_AFTER_VALUE) { return 0; }
                }
                *dst++ = closer;
                ++p;
                if (--depth == 0u) { goto complete; }
                state = parents[depth - 1u];
                if (p >= len || (uint32_t)(dst_end - dst) < 4u) { break; }
                const uint8_t next_c = src[p];
                if (next_c == ']' || next_c == '}') {
                    if (next_c == '}' && state == OBJECT_AFTER_VALUE && depth > 2u &&
                        len - p >= 12u && load_u64_unaligned(src + p) == 0x65746e6f63222c7dULL) {
                        break;
                    }
                    closer = next_c;
                    continue;
                }
                if (next_c == ',') {
                    if (state == ARRAY_AFTER_VALUE) { state = ARRAY_VALUE; }
                    else if (state == OBJECT_AFTER_VALUE) { state = OBJECT_KEY; }
                    else { break; }
                    *dst++ = ',';
                    ++p;
                }
                break;
            }
            continue;
        }
        last_was_string_close = 0;
        if (c == ',') {
            if (state == ARRAY_AFTER_VALUE) { state = ARRAY_VALUE; }
            else if (state == OBJECT_AFTER_VALUE) { state = OBJECT_KEY; }
            else { return 0; }
            *dst++ = ',';
            ++p;
            continue;
        }
        if (c == ':') {
            if (state != OBJECT_COLON) { return 0; }
            state = OBJECT_VALUE;
            *dst++ = ':';
            ++p;
            continue;
        }
        if (c == '[') {
            if (depth >= MAX_JSON_NESTING) { return 0; }
            uint8_t next_state;
            if (state == ARRAY_FIRST || state == ARRAY_VALUE) { next_state = ARRAY_AFTER_VALUE; }
            else if (state == OBJECT_VALUE) { next_state = OBJECT_AFTER_VALUE; }
            else { return 0; }
            parents[depth - 1u] = next_state;
            ++depth;
            state = ARRAY_FIRST;
            *dst++ = '[';
            ++p;
            continue;
        }
        if (depth == 1u) { return 0; }
        uint32_t s_end = 0u;
        if (state == ARRAY_FIRST || state == ARRAY_VALUE) { state = ARRAY_AFTER_VALUE; }
        else if (state == OBJECT_VALUE) { state = OBJECT_AFTER_VALUE; }
        else { return 0; }
        if (!parse_scalar_span(src, len, p, &s_end)) { return 0; }
        const uint32_t slen = s_end - p;
        if ((uint32_t)(dst_end - dst) < slen) { return 0; }
        __builtin_memcpy(dst, src + p, slen);
        dst += slen;
        p = s_end;
    }
    return 0;

complete:
    /* Backlink shortcuts and normal closure publish exactly the same outputs. */
    if (used_expr_relative || (word_from_expr_only && echo_used)) {
        dst_start[0] = 0x0Eu;
    }
    if (media_hint != 0 && local_media != 0u) { *media_hint = MEDIA_HINT_BIT; }
    *out_end = p;
    *out_gloss_len = (uint32_t)(dst - dst_start);
    return 1;
}

static __attribute__((noinline)) int try_parse_and_encode_wty_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static __attribute__((noinline)) uint32_t try_encode_wty_sc_glossary_row(
    const uint8_t* glossary_src, uint32_t glossary_len, uint8_t* dst,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static __attribute__((noinline)) uint32_t try_encode_inflection_glossary_row(
    const uint8_t* glossary_src, uint32_t glossary_len, uint8_t* dst,
    const uint8_t* expr_ptr, uint32_t expr_len
);
static int parse_and_encode_content_first_sc_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint, uint32_t* norm_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len
) {
    enum {
        ARRAY_FIRST, ARRAY_AFTER_VALUE, ARRAY_VALUE,
        OBJECT_FIRST, OBJECT_COLON, OBJECT_VALUE, OBJECT_AFTER_VALUE, OBJECT_KEY
    };
    if (dst_cap < 16u || len - start < 64u) { return 0; }
    uint8_t* dst = dst_start;
    uint8_t* const dst_end = dst_start + dst_cap;
    uint8_t parents[MAX_JSON_NESTING];
    parents[0] = ARRAY_AFTER_VALUE;
    parents[1] = OBJECT_AFTER_VALUE;
    uint32_t p = start;
    uint32_t depth;
    uint8_t state;
    uint32_t local_media = 0u;
    *dst++ = 0x06u;
    if (src[start + 12u] == '{' && bytes_equal_lit(src + start + 12u, "{\"content\":[{\"content\":\"", 24u)) {
        *dst++ = 0x01u;
        p = start + 36u;
        parents[2] = OBJECT_AFTER_VALUE;
        parents[3] = ARRAY_AFTER_VALUE;
        depth = 5u;
        const uint32_t s_open = p - 1u;
        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
        if (media_hints && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') &&
            is_media_marker_at(src, p, s_open)) { local_media = 1u; }
        state = OBJECT_AFTER_VALUE;
    } else if (src[start + 12u] == '{' && bytes_equal_lit(src + start + 12u, "{\"content\":{\"content\":\"", 23u)) {
        *dst++ = 0x02u;
        p = start + 35u;
        parents[2] = OBJECT_AFTER_VALUE;
        depth = 4u;
        const uint32_t s_open = p - 1u;
        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
        if (media_hints && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') &&
            is_media_marker_at(src, p, s_open)) { local_media = 1u; }
        state = OBJECT_AFTER_VALUE;
    } else if (src[start + 12u] == '{') {
        *dst++ = 0x0Fu;
        p = start + 13u;
        depth = 3u;
        state = OBJECT_FIRST;
    } else if (src[start + 12u] == '[') {
        *dst++ = 0x10u;
        p = start + 13u;
        depth = 3u;
        state = ARRAY_FIRST;
    } else {
        return 0;
    }
    uint32_t local_norm = 0u;

    while (p < len && (uint32_t)(dst_end - dst) >= 4u) {
        const uint8_t c = src[p];
        if (is_ws(c)) {
            local_norm = 1u;
            *dst++ = c;
            ++p;
            continue;
        }
        if (c == '{' && (state == ARRAY_FIRST || state == ARRAY_VALUE || state == OBJECT_VALUE)) {
            if (depth == 1u) { return 0; }
            const uint8_t next_state = state == OBJECT_VALUE ? OBJECT_AFTER_VALUE : ARRAY_AFTER_VALUE;
            uint8_t c1 = 0u, c2 = 0u;
            const uint32_t consumed = match_content_first_ext_sc_token('{', src + p, len - p, &c1, &c2);
            if (consumed != 0u) {
                if (depth + 4u >= MAX_JSON_NESTING) { return 0; }
                *dst++ = c1;
                if (c2 != 0u) { *dst++ = c2; }
                p += consumed;
                if (c1 == 0x03u) {
                    const uint32_t s_open = p - 1u;
                    if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
                    if (media_hints && local_media == 0u && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') &&
                        is_media_marker_at(src, p, s_open)) { local_media = 1u; }
                    parents[depth - 1u] = next_state;
                    ++depth;
                    state = OBJECT_AFTER_VALUE;
                    continue;
                }
                if (c1 == 0x04u) {
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = OBJECT_FIRST;
                    continue;
                }
                if (c1 == 0x05u) {
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    depth += 2u;
                    state = ARRAY_FIRST;
                    continue;
                }
                if (c1 == 0x1Fu && c2 == 0x29u) {
                    const uint32_t s_open = p - 1u;
                    if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
                    if (media_hints && local_media == 0u && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') &&
                        is_media_marker_at(src, p, s_open)) { local_media = 1u; }
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = ARRAY_AFTER_VALUE;
                    depth += 3u;
                    state = OBJECT_AFTER_VALUE;
                    continue;
                }
                if (c1 == 0x1Fu && c2 == 0x2Au) {
                    const uint32_t s_open = p - 1u;
                    if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
                    if (media_hints && local_media == 0u && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') &&
                        is_media_marker_at(src, p, s_open)) { local_media = 1u; }
                    parents[depth - 1u] = next_state;
                    parents[depth] = OBJECT_AFTER_VALUE;
                    parents[depth + 1u] = OBJECT_AFTER_VALUE;
                    parents[depth + 2u] = ARRAY_AFTER_VALUE;
                    depth += 4u;
                    state = OBJECT_AFTER_VALUE;
                    continue;
                }
                return 0;
            }
            if (depth >= MAX_JSON_NESTING) { return 0; }
            parents[depth - 1u] = next_state;
            ++depth;
            state = OBJECT_FIRST;
            *dst++ = '{';
            ++p;
            continue;
        }
        if (c == ',' && state == OBJECT_AFTER_VALUE) {
            if (p + 1u < len && src[p + 1u] == '"') {
                uint8_t c1 = 0u, c2 = 0u;
                const uint32_t consumed = match_content_first_ext_sc_token(',', src + p, len - p, &c1, &c2);
                if (consumed != 0u) {
                    *dst++ = c1;
                    if (c2 != 0u) { *dst++ = c2; }
                    p += consumed;
                    if (c1 == 0x07u || c1 == 0x0Cu || c1 == 0x0Eu) {
                        if (c1 == 0x07u) {
                            if (depth != 2u || parents[0] != ARRAY_AFTER_VALUE) { return 0; }
                        } else if (c1 == 0x0Cu) {
                            if (depth != 5u || parents[0] != ARRAY_AFTER_VALUE || parents[1] != OBJECT_AFTER_VALUE ||
                                parents[2] != OBJECT_AFTER_VALUE || parents[3] != ARRAY_AFTER_VALUE) { return 0; }
                        } else {
                            if (depth != 4u || parents[0] != ARRAY_AFTER_VALUE || parents[1] != OBJECT_AFTER_VALUE ||
                                parents[2] != OBJECT_AFTER_VALUE) { return 0; }
                        }
                        if (media_hint != 0 && local_media != 0u) { *media_hint = 1u; }
                        if (norm_hint != 0 && local_norm != 0u) { *norm_hint = 1u; }
                        *out_end = p;
                        *out_gloss_len = (uint32_t)(dst - dst_start);
                        return 1;
                    }
                    if (c1 == 0x0Bu) {
                        /* ,"tag":"li"},{"content":" */
                        if (depth <= 2u) { return 0; }
                        const uint8_t ps = parents[depth - 2u];
                        if (ps != ARRAY_AFTER_VALUE) { return 0; }
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
                        if (media_hints && local_media == 0u && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') &&
                            is_media_marker_at(src, p, s_open)) { local_media = 1u; }
                        state = OBJECT_AFTER_VALUE;
                        continue;
                    }
                    if (c1 == 0x1Fu && (c2 == 0x25u || c2 == 0x2Bu || (c2 >= 0x2Cu && c2 <= 0x2Fu))) {
                        state = OBJECT_AFTER_VALUE;
                        continue;
                    }
                    if (c1 == 0x08u || c1 == 0x11u || c1 == 0x13u || c1 == 0x14u || c1 == 0x15u ||
                        c1 == 0x16u || c1 == 0x17u || c1 == 0x18u || c1 == 0x19u || c1 == 0x1Au ||
                        c1 == 0x1Du || c1 == 0x06u ||
                        (c1 == 0x1Fu && c2 >= 0x20u && c2 <= 0x24u)) {
                        if (depth <= 2u) { return 0; }
                        --depth;
                        state = parents[depth - 1u];
                        continue;
                    }
                    if (c1 == 0x12u) {
                        const int s_res = parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, depth > 2u ? 3 : 2);
                        if (s_res == 0) { return 0; }
                        if (s_res == 2) {
                            --depth;
                            state = parents[depth - 1u];
                            continue;
                        }
                        state = OBJECT_AFTER_VALUE;
                        continue;
                    }
                    if (c1 == 0x1Bu || c1 == 0x1Cu) {
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
                        if (media_hints && local_media == 0u && (src[s_open + 1u] == 'i' || src[s_open + 1u] == '\\') &&
                            is_media_marker_at(src, p, s_open)) { local_media = 1u; }
                        if (depth >= MAX_JSON_NESTING) { return 0; }
                        parents[depth - 1u] = OBJECT_AFTER_VALUE;
                        ++depth;
                        state = OBJECT_AFTER_VALUE;
                        continue;
                    }
                    if (c1 == 0x1Eu) {
                        if (depth >= MAX_JSON_NESTING) { return 0; }
                        parents[depth - 1u] = OBJECT_AFTER_VALUE;
                        ++depth;
                        const uint32_t s_open = p - 1u;
                        if (!parse_and_copy_json_string_body(src, len, &p, &dst, dst_end, 2)) { return 0; }
                        const uint8_t kf = src[s_open + 1u];
                        if ((kf == 't' || kf == '\\') && type_text_pair_at(src, len, s_open, p)) { return 0; }
                        state = OBJECT_COLON;
                        continue;
                    }
                    return 0;
                }
            }
            state = OBJECT_KEY;
            *dst++ = ',';
            ++p;
            continue;
        }
        if (c == '"') {
            uint32_t s_end = 0u;
            const int str_mode = (state == OBJECT_VALUE && depth > 2u) ? 3 : 2;
            const int s_res = parse_and_copy_json_string_full(src, len, p, &s_end, &dst, dst_end, str_mode);
            if (s_res == 0) { return 0; }
            if (s_res == 2) {
                --depth;
                state = parents[depth - 1u];
                p = s_end;
                continue;
            }
            if (state == OBJECT_FIRST || state == OBJECT_KEY) {
                if (depth == 2u) { return 0; }
                const uint8_t kf = src[p + 1u];
                if ((kf == 't' || kf == '\\') && type_text_pair_at(src, len, p, s_end)) { return 0; }
                if (media_hints && local_media == 0u && (kf == 'i' || kf == '\\') &&
                    is_media_marker_at(src, s_end, p)) { local_media = 1u; }
                state = OBJECT_COLON;
            } else if (state == OBJECT_VALUE) {
                const uint8_t vf = src[p + 1u];
                if (media_hints && local_media == 0u && (vf == 'i' || vf == '\\') &&
                    is_media_marker_at(src, s_end, p)) { local_media = 1u; }
                state = OBJECT_AFTER_VALUE;
            } else if (state == ARRAY_FIRST || state == ARRAY_VALUE) {
                const uint8_t af = src[p + 1u];
                if (media_hints && local_media == 0u && (af == 'i' || af == '\\') &&
                    is_media_marker_at(src, s_end, p)) { local_media = 1u; }
                state = ARRAY_AFTER_VALUE;
            } else {
                return 0;
            }
            p = s_end;
            continue;
        }
        if (c == ']' || c == '}') {
            // The typed terminal token above is the only validated outer close.
            if (depth <= 2u) { return 0; }
            if (c == ']') {
                if (state != ARRAY_FIRST && state != ARRAY_AFTER_VALUE) { return 0; }
            } else {
                if (state != OBJECT_FIRST && state != OBJECT_AFTER_VALUE) { return 0; }
            }
            *dst++ = c;
            ++p;
            --depth;
            state = parents[depth - 1u];
            continue;
        }
        if (c == ',') {
            if (state == ARRAY_AFTER_VALUE) { state = ARRAY_VALUE; }
            else { return 0; }
            *dst++ = ',';
            ++p;
            continue;
        }
        if (c == ':') {
            if (state != OBJECT_COLON) { return 0; }
            state = OBJECT_VALUE;
            *dst++ = ':';
            ++p;
            continue;
        }
        if (c == '[') {
            if (depth >= MAX_JSON_NESTING) { return 0; }
            uint8_t next_state;
            if (state == ARRAY_FIRST || state == ARRAY_VALUE) { next_state = ARRAY_AFTER_VALUE; }
            else if (state == OBJECT_VALUE) { next_state = OBJECT_AFTER_VALUE; }
            else { return 0; }
            parents[depth - 1u] = next_state;
            ++depth;
            state = ARRAY_FIRST;
            *dst++ = '[';
            ++p;
            continue;
        }
        uint32_t s_end = 0u;
        if (state == ARRAY_FIRST || state == ARRAY_VALUE) { state = ARRAY_AFTER_VALUE; }
        else if (state == OBJECT_VALUE) { state = OBJECT_AFTER_VALUE; }
        else { return 0; }
        if (!parse_scalar_span(src, len, p, &s_end)) { return 0; }
        const uint32_t slen = s_end - p;
        if ((uint32_t)(dst_end - dst) < slen) { return 0; }
        __builtin_memcpy(dst, src + p, slen);
        dst += slen;
        p = s_end;
    }
    return 0;
}

static __attribute__((noinline)) int try_parse_and_encode_wty_glossary(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end,
    int media_hints, uint32_t* media_hint,
    uint8_t* dst_start, uint32_t dst_cap, uint32_t* out_gloss_len,
    const uint8_t* expr_ptr, uint32_t expr_len
) {
    if (start + 1u >= len) { return 0; }
    const uint8_t second = src[start + 1u];
    if (second == '[') {
        if (len - start >= 10u && src[start + 2u] == '"') {
            return parse_and_encode_inflection_glossary(
                src, len, start, out_end, media_hints, media_hint, dst_start, dst_cap, out_gloss_len,
                expr_ptr, expr_len
            );
        }
        return 0;
    }
    if (second == '{' && len - start >= 105u) {
        const uint8_t* const p = src + start;
        if (p[2] == '"' && p[3] == 't' && p[9] == '"' &&
            ((len - start >= 106u && wty_bytes_eq(p, "[{\"type\":\"structured-content\",\"content\":[{\"tag\":\"div\",\"content\":[{\"tag\":\"div\",\"data\":{\"content\":\"preamble\"", 106u)) ||
             wty_bytes_eq(p, "[{\"type\":\"structured-content\",\"content\":[{\"tag\":\"ol\",\"data\":{\"content\":\"glosses\"},\"lang\":\"en\",\"content\":[", 105u))) {
            return parse_and_encode_wty_sc_glossary(
                src, len, start, out_end, media_hints, media_hint, dst_start, dst_cap, out_gloss_len,
                expr_ptr, expr_len
            );
        }
    }
    return 0;
}

static __attribute__((noinline)) uint32_t try_encode_wty_sc_glossary_row(
    const uint8_t* glossary_src, uint32_t glossary_len, uint8_t* dst,
    const uint8_t* expr_ptr, uint32_t expr_len
) {
    uint32_t wty_end = 0u;
    uint32_t wty_len = 0u;
    if (try_parse_and_encode_wty_glossary(glossary_src, glossary_len, 0u, &wty_end, 0, 0, dst, glossary_len, &wty_len, expr_ptr, expr_len) && wty_end == glossary_len) {
        return wty_len;
    }
    return 0u;
}

static __attribute__((noinline)) uint32_t try_encode_inflection_glossary_row(
    const uint8_t* glossary_src, uint32_t glossary_len, uint8_t* dst,
    const uint8_t* expr_ptr, uint32_t expr_len
) {
    uint32_t inf_end = 0u;
    uint32_t inf_len = 0u;
    if (parse_and_encode_inflection_glossary(glossary_src, glossary_len, 0u, &inf_end, 0, 0, dst, glossary_len, &inf_len, expr_ptr, expr_len) && inf_end == glossary_len) {
        return inf_len;
    }
    return 0u;
}

static int encode_term_content_token_binary_row(
    const uint8_t* src,
    const TermRowMeta* row,
    uint8_t* out,
    uint32_t out_capacity,
    uint32_t* cursor,
    uint32_t* out_h1,
    uint32_t* out_h2,
    uint32_t experiment_mask,
    uint32_t* experiment_stats,
    uint32_t reused_glossary_offset,
    uint32_t reused_glossary_len
) {
    static const uint8_t MAGIC[] = "MBR6";
    static const uint8_t EMPTY_QUOTED[] = "\"\"";
    const uint32_t row_start = *cursor;
    int wrote_fixed_fields = 0;
    /* Fast path for any row whose glossary needs no text-object normalization:
     * reserve the full output span once and copy fields directly without
     * per-field helper calls or repeated bounds checks. */
    if (row->glossary_length > 0u && row->glossary_requires_text_normalization == 0u) {
        const int has_rules = row->rules_length > 0u && !is_null_token(src, row->rules_start, row->rules_length);
        const int has_def = row->definition_tags_length > 0u && !is_null_token(src, row->definition_tags_start, row->definition_tags_length);
        const int has_term = row->term_tags_length > 0u && !is_null_token(src, row->term_tags_start, row->term_tags_length);
        const uint8_t* const rules_src = has_rules ? (src + row->rules_start) : EMPTY_QUOTED;
        const uint32_t rules_len = has_rules ? row->rules_length : 2u;
        const uint8_t* const def_src = has_def ? (src + row->definition_tags_start) : EMPTY_QUOTED;
        const uint32_t def_len = has_def ? row->definition_tags_length : 2u;
        const uint8_t* const term_src = has_term ? (src + row->term_tags_start) : EMPTY_QUOTED;
        const uint32_t term_len = has_term ? row->term_tags_length : 2u;
        const uint32_t glossary_len = row->glossary_length;
        const uint32_t gloss_out_len = reused_glossary_len > 0u ? reused_glossary_len : glossary_len;
        const uint32_t header_len = 4u + 3u; /* "MBR6" + three NUL terminators */
        if (row_start > out_capacity) { return 0; }
        const uint32_t available = out_capacity - row_start;
        if (
            available < header_len ||
            rules_len > available - header_len ||
            def_len > available - header_len - rules_len ||
            term_len > available - header_len - rules_len - def_len ||
            gloss_out_len > available - header_len - rules_len - def_len - term_len
        ) { return 0; }
        const uint32_t gloss_dst_off = row_start + header_len + rules_len + def_len + term_len;
        if (reused_glossary_len > 0u && reused_glossary_offset != gloss_dst_off) {
            __builtin_memmove(out + gloss_dst_off, out + reused_glossary_offset, reused_glossary_len);
        }
        uint8_t* dst = out + row_start;
        // Two empty quoted fields are common. Use constant-size stores
        // instead of three runtime-sized memory.copy operations.
        if (rules_len == 2u && term_len == 2u &&
            rules_src[0] == '"' && rules_src[1] == '"' && term_src[0] == '"' && term_src[1] == '"') {
            __builtin_memcpy(dst, "MBR6\"\"\0", 7u);
            dst += 7u;
            if (def_len == 2u) {
                __builtin_memcpy(dst, def_src, 2u);
            } else {
                copy_term_span(dst, def_src, def_len);
            }
            dst += def_len;
            __builtin_memcpy(dst, "\0\"\"\0", 4u);
            dst += 4u;
        } else {
            __builtin_memcpy(dst, MAGIC, 4u);
            dst += 4u;
            copy_term_span(dst, rules_src, rules_len);
            dst += rules_len;
            *dst++ = 0u;
            copy_term_span(dst, def_src, def_len);
            dst += def_len;
            *dst++ = 0u;
            copy_term_span(dst, term_src, term_len);
            dst += term_len;
            *dst++ = 0u;
        }
        if (reused_glossary_len > 0u) {
            *cursor = gloss_dst_off + reused_glossary_len;
        } else {
            const uint8_t* const glossary_src = src + row->glossary_start;
            const uint8_t* row_expr_ptr = 0;
            uint32_t row_expr_len = 0u;
            if (glossary_len >= 10u && glossary_src[0] == '[' &&
                (glossary_src[1] == '{' || glossary_src[1] == '[' || is_ws(glossary_src[1]))) {
                extract_unescaped_expression_slice(src, row, &row_expr_ptr, &row_expr_len);
            }
            uint32_t encoded_glossary_len = 0u;
            if (glossary_len >= 64u && glossary_src[0] == '[') {
                if (glossary_src[1] == '{') {
                    encoded_glossary_len = encode_structured_content_glossary_tokens(glossary_src, glossary_len, dst, row_expr_ptr, row_expr_len);
                } else if (is_ws(glossary_src[1])) {
                    const uint32_t available_glossary = available - header_len - rules_len - def_len - term_len;
                    int has_ctrl = 0;
                    if (available_glossary - glossary_len >= glossary_len) {
                        /* Minify into disjoint tail scratch so SIMD128 tokenization never aliases dst. */
                        uint8_t* const min_buf = dst + glossary_len;
                        const uint32_t min_len = minify_pretty_glossary_json(glossary_src, glossary_len, min_buf, &has_ctrl);
                        if (min_len > 0u) {
                            const uint32_t tok_len = (!has_ctrl && min_len >= 64u && min_buf[0] == '[' && min_buf[1] == '{') ?
                                encode_structured_content_glossary_tokens(min_buf, min_len, dst, row_expr_ptr, row_expr_len) :
                                0u;
                            if (tok_len > 0u) {
                                encoded_glossary_len = tok_len;
                            } else {
                                __builtin_memcpy(dst, min_buf, min_len);
                                encoded_glossary_len = min_len;
                            }
                        }
                    } else {
                        const uint32_t min_len = minify_pretty_glossary_json(glossary_src, glossary_len, dst, &has_ctrl);
                        if (min_len > 0u) {
                            uint32_t tok_len = 0u;
                            if (!has_ctrl && min_len >= 64u && dst[0] == '[' && dst[1] == '{') {
                                if (min_len > available_glossary - min_len) { return 0; }
                                uint8_t* const min_buf = dst + min_len;
                                __builtin_memcpy(min_buf, dst, min_len);
                                tok_len = encode_structured_content_glossary_tokens(min_buf, min_len, dst, row_expr_ptr, row_expr_len);
                                if (tok_len == 0u) {
                                    __builtin_memcpy(dst, min_buf, min_len);
                                }
                            }
                            encoded_glossary_len = tok_len > 0u ? tok_len : min_len;
                        }
                    }
                }
            }
            if (encoded_glossary_len == 0u && glossary_len >= 10u && glossary_src[0] == '[' && glossary_src[1] == '[' && glossary_src[2] == '"') {
                encoded_glossary_len = try_encode_inflection_glossary_row(glossary_src, glossary_len, dst, row_expr_ptr, row_expr_len);
            }
            if (encoded_glossary_len > 0u) {
                *cursor = row_start + header_len + rules_len + def_len + term_len + encoded_glossary_len;
            } else {
                copy_term_span(dst, glossary_src, glossary_len);
                *cursor = row_start + header_len + rules_len + def_len + term_len + glossary_len;
            }
        }
        wrote_fixed_fields = 1;
    }

    if (!wrote_fixed_fields) {
        if (!write_content_bytes(out, out_capacity, cursor, MAGIC, sizeof(MAGIC) - 1u)) { return 0; }

        const uint32_t field_starts[3] = {
            row->rules_start,
            row->definition_tags_start,
            row->term_tags_start,
        };
        const uint32_t field_lengths[3] = {
            row->rules_length,
            row->definition_tags_length,
            row->term_tags_length,
        };
        for (uint32_t i = 0u; i < 3u; ++i) {
            const uint32_t field_length = field_lengths[i];
            if (field_length > 0u && !is_null_token(src, field_starts[i], field_length)) {
                if (!write_content_bytes(out, out_capacity, cursor, src + field_starts[i], field_length)) { return 0; }
            } else {
                if (!write_content_bytes(out, out_capacity, cursor, EMPTY_QUOTED, sizeof(EMPTY_QUOTED) - 1u)) { return 0; }
            }
            if (!write_content_byte(out, out_capacity, cursor, 0u)) { return 0; }
        }

        if (row->glossary_length > 0u && row->glossary_requires_text_normalization == 0u) {
            if (!write_content_bytes(
                    out,
                    out_capacity,
                    cursor,
                    src + row->glossary_start,
                    row->glossary_length
                )) { return 0; }
        } else if (row->glossary_length > 0u) {
            int normalized = 0;
            if ((experiment_mask & EXPERIMENT_FAST_GLOSSARY_NORMALIZATION) != 0u) {
                normalized = write_fast_top_level_glossary(
                    src,
                    row->glossary_start + row->glossary_length,
                    row->glossary_start,
                    row->glossary_start + row->glossary_length,
                    out,
                    out_capacity,
                    cursor
                );
                if (experiment_stats != 0) {
                    if (normalized) { ++experiment_stats[3]; }
                    else { ++experiment_stats[4]; }
                }
            }
            if (!normalized && !write_normalized_glossary_value(
                src,
                row->glossary_start + row->glossary_length,
                row->glossary_start,
                row->glossary_start + row->glossary_length,
                out,
                out_capacity,
                cursor
            )) { return 0; }
        } else {
            static const uint8_t EMPTY_ARRAY[] = "[]";
            if (!write_content_bytes(out, out_capacity, cursor, EMPTY_ARRAY, sizeof(EMPTY_ARRAY) - 1u)) { return 0; }
        }
    }

    const uint32_t row_length = *cursor - row_start;
    uint32_t h1 = 0u;
    uint32_t h2 = 0u;
    hash_content_xxh32_pair(out + row_start, row_length, FNV1A_OFFSET, MIX_OFFSET, &h1, &h2);
    if ((h1 | h2) == 0u) {
        h1 = 1u;
    }
    *out_h1 = h1;
    *out_h2 = h2;
    return 1;
}

/* Keep the ordinary contiguous fallback on its established tight loop. Span
 * traversal is selected once per call, not charged per row when disabled. */
static int32_t parse_contiguous_term_bank(uint32_t json_ptr, uint32_t json_len, uint32_t out_ptr, uint32_t out_capacity, int media_hints, int validate_glossary_types) {
    if (json_ptr == 0u || json_len == 0u || out_ptr == 0u || out_capacity == 0u) {
        return -1;
    }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    TermRowMeta* rows = (TermRowMeta*)(uintptr_t)out_ptr;
    last_parse_capacity = out_capacity;

    uint32_t i = skip_ws(src, json_len, 0u);
    if (i >= json_len || src[i] != '[') { return -1; }
    i = skip_ws(src, json_len, i + 1u);
    if (i < json_len && src[i] == ']') {
        i = skip_ws(src, json_len, i + 1u);
        return i == json_len ? 0 : -1;
    }

    uint32_t row_count = 0u;
    while (i < json_len) {
        if (row_count >= out_capacity) {
            if (!grow_term_row_buffer(out_ptr, out_capacity, &out_capacity)) {
                return -2;
            }
        }
        uint32_t row_end = 0u;
        if (!parse_row_single_pass(src, json_len, i, &rows[row_count], media_hints, &row_end, 0, 0u, 0, 0u, validate_glossary_types, 0, 0, 0, 0, 0, 0, 0, 0, 0u, 0u, 0, 0)) {
            return -1;
        }
        ++row_count;
        i = skip_ws(src, json_len, row_end);
        if (i >= json_len) { return -1; }
        if (src[i] == ']') {
            i = skip_ws(src, json_len, i + 1u);
            return i == json_len ? (int32_t)row_count : -1;
        }
        if (src[i] != ',') { return -1; }
        i = skip_ws(src, json_len, i + 1u);
        if (i >= json_len || src[i] == ']') { return -1; }
    }
    return -1;
}


static int32_t parse_term_bank_impl(
    uint32_t json_ptr, uint32_t json_len, uint32_t out_ptr, uint32_t out_capacity,
    int media_hints, uint32_t bank_spans_ptr, uint32_t bank_count, int validate_glossary_types
) {
    if (bank_spans_ptr == 0u) {
        if (bank_count != 0u) { return -1; }
        return parse_contiguous_term_bank(json_ptr, json_len, out_ptr, out_capacity, media_hints, validate_glossary_types);
    }
    if (json_ptr == 0u || json_len == 0u || out_ptr == 0u || out_capacity == 0u ||
        ((bank_spans_ptr == 0u) != (bank_count == 0u))) { return -1; }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    TermRowMeta* rows = (TermRowMeta*)(uintptr_t)out_ptr;
    last_parse_capacity = out_capacity;
    TermBankCursor source = {src, (const uint32_t*)(uintptr_t)bank_spans_ptr,
        json_len, bank_count == 0u ? 1u : bank_count, 0u, 0u, 0u};
    int status = next_term_bank(&source);
    uint32_t row_count = 0u;
    while (status > 0) {
        if (row_count >= out_capacity && !grow_term_row_buffer(out_ptr, out_capacity, &out_capacity)) { return -2; }
        uint32_t row_end = 0u;
        if (!parse_row_single_pass(src, source.end, source.position, &rows[row_count], media_hints, &row_end, 0, 0u, 0, 0u, validate_glossary_types, 0, 0, 0, 0, 0, 0, 0, 0, 0u, 0u, 0, 0)) {
            return -1;
        }
        ++row_count;
        status = next_term_row(&source, row_end);
    }
    return status < 0 ? -1 : (int32_t)row_count;
}

__attribute__((visibility("default")))
int32_t parse_term_bank(uint32_t json_ptr, uint32_t json_len, uint32_t out_ptr, uint32_t out_capacity, uint32_t bank_spans_ptr, uint32_t bank_count, uint32_t validate_glossary_types) {
    return parse_term_bank_impl(json_ptr, json_len, out_ptr, out_capacity, 0, bank_spans_ptr, bank_count, validate_glossary_types != 0u);
}

__attribute__((visibility("default")))
int32_t parse_term_bank_with_media_hints(uint32_t json_ptr, uint32_t json_len, uint32_t out_ptr, uint32_t out_capacity, uint32_t bank_spans_ptr, uint32_t bank_count, uint32_t validate_glossary_types) {
    return parse_term_bank_impl(json_ptr, json_len, out_ptr, out_capacity, 1, bank_spans_ptr, bank_count, validate_glossary_types != 0u);
}

__attribute__((visibility("default")))
static int32_t encode_term_content_impl(
    uint32_t json_ptr,
    uint32_t metas_ptr,
    uint32_t row_count,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t row_meta_ptr,
    int compute_hashes
) {
    if (json_ptr == 0u || metas_ptr == 0u || out_ptr == 0u || row_meta_ptr == 0u) {
        return -1;
    }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    const TermRowMeta* rows = (const TermRowMeta*)(uintptr_t)metas_ptr;
    uint8_t* out = (uint8_t*)(uintptr_t)out_ptr;
    uint32_t* row_meta = (uint32_t*)(uintptr_t)row_meta_ptr;
    uint32_t cursor = 0u;
    last_content_capacity = out_capacity;
    for (uint32_t i = 0u; i < row_count; ++i) {
        const uint32_t start = cursor;
        uint32_t h1 = 0u;
        uint32_t h2 = 0u;
        while (!encode_term_content_row(src, &rows[i], out, out_capacity, &cursor, &h1, &h2, compute_hashes)) {
            cursor = start;
            if (!grow_content_buffer(out_ptr, out_capacity, &out_capacity)) { return -2; }
        }
        const uint32_t o = i * 4u;
        row_meta[o + 0u] = start;
        row_meta[o + 1u] = cursor - start;
        row_meta[o + 2u] = h1;
        row_meta[o + 3u] = h2;
    }
    return (int32_t)cursor;
}

__attribute__((visibility("default")))
int32_t encode_term_content(
    uint32_t json_ptr,
    uint32_t metas_ptr,
    uint32_t row_count,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t row_meta_ptr
) {
    return encode_term_content_impl(json_ptr, metas_ptr, row_count, out_ptr, out_capacity, row_meta_ptr, 1);
}

__attribute__((visibility("default")))
int32_t encode_term_content_no_hash(
    uint32_t json_ptr,
    uint32_t metas_ptr,
    uint32_t row_count,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t row_meta_ptr
) {
    return encode_term_content_impl(json_ptr, metas_ptr, row_count, out_ptr, out_capacity, row_meta_ptr, 0);
}

__attribute__((visibility("default")))
int32_t encode_term_content_token_binary(
    uint32_t json_ptr,
    uint32_t metas_ptr,
    uint32_t row_count,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t row_meta_ptr
) {
    if (json_ptr == 0u || metas_ptr == 0u || out_ptr == 0u || row_meta_ptr == 0u) {
        return -1;
    }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    const TermRowMeta* rows = (const TermRowMeta*)(uintptr_t)metas_ptr;
    uint8_t* out = (uint8_t*)(uintptr_t)out_ptr;
    uint32_t* row_meta = (uint32_t*)(uintptr_t)row_meta_ptr;
    uint32_t cursor = 0u;
    last_content_capacity = out_capacity;
    for (uint32_t i = 0u; i < row_count; ++i) {
        const uint32_t start = cursor;
        uint32_t h1 = 0u;
        uint32_t h2 = 0u;
        while (!encode_term_content_token_binary_row(src, &rows[i], out, out_capacity, &cursor, &h1, &h2, 0u, 0, 0u, 0u)) {
            cursor = start;
            if (!grow_content_buffer(out_ptr, out_capacity, &out_capacity)) { return -2; }
        }
        const uint32_t o = i * 4u;
        row_meta[o + 0u] = start;
        row_meta[o + 1u] = cursor - start;
        row_meta[o + 2u] = h1;
        row_meta[o + 3u] = h2;
    }
    return (int32_t)cursor;
}

static int content_bytes_equal(
    const uint8_t* bytes,
    uint32_t first_offset,
    uint32_t second_offset,
    uint32_t length
) {
    uint32_t i = 0u;
#if defined(__wasm_simd128__)
    while (length - i >= 64u) {
        const uint8_t* first = bytes + first_offset + i;
        const uint8_t* second = bytes + second_offset + i;
        const v128_t d0 = wasm_v128_xor(wasm_v128_load(first), wasm_v128_load(second));
        const v128_t d1 = wasm_v128_xor(wasm_v128_load(first + 16u), wasm_v128_load(second + 16u));
        const v128_t d2 = wasm_v128_xor(wasm_v128_load(first + 32u), wasm_v128_load(second + 32u));
        const v128_t d3 = wasm_v128_xor(wasm_v128_load(first + 48u), wasm_v128_load(second + 48u));
        if (wasm_v128_any_true(wasm_v128_or(wasm_v128_or(d0, d1), wasm_v128_or(d2, d3)))) { return 0; }
        i += 64u;
    }
    while (length - i >= 16u) {
        const uint8_t* first = bytes + first_offset + i;
        const uint8_t* second = bytes + second_offset + i;
        if (wasm_v128_any_true(wasm_v128_xor(wasm_v128_load(first), wasm_v128_load(second)))) { return 0; }
        i += 16u;
    }
#endif
    while (i + 8u <= length) {
        uint64_t first;
        uint64_t second;
        __builtin_memcpy(&first, bytes + first_offset + i, sizeof(first));
        __builtin_memcpy(&second, bytes + second_offset + i, sizeof(second));
        if (first != second) { return 0; }
        i += 8u;
    }
    while (i < length) {
        if (bytes[first_offset + i] != bytes[second_offset + i]) { return 0; }
        ++i;
    }
    return 1;
}

static int content_bytes_equal_between(
    const uint8_t* first_bytes,
    uint32_t first_offset,
    const uint8_t* second_bytes,
    uint32_t second_offset,
    uint32_t length
) {
    uint32_t i = 0u;
#if defined(__wasm_simd128__)
    // Validated glossary witnesses repeatedly compare long equal ranges.
    // Read complete blocks only and retain the scalar path for short keys
    // and the final partial block.
    while (length - i >= 64u) {
        const uint8_t* first = first_bytes + first_offset + i;
        const uint8_t* second = second_bytes + second_offset + i;
        const v128_t d0 = wasm_v128_xor(wasm_v128_load(first), wasm_v128_load(second));
        const v128_t d1 = wasm_v128_xor(wasm_v128_load(first + 16u), wasm_v128_load(second + 16u));
        const v128_t d2 = wasm_v128_xor(wasm_v128_load(first + 32u), wasm_v128_load(second + 32u));
        const v128_t d3 = wasm_v128_xor(wasm_v128_load(first + 48u), wasm_v128_load(second + 48u));
        if (wasm_v128_any_true(wasm_v128_or(wasm_v128_or(d0, d1), wasm_v128_or(d2, d3)))) { return 0; }
        i += 64u;
    }
    while (length - i >= 32u) {
        const uint8_t* first = first_bytes + first_offset + i;
        const uint8_t* second = second_bytes + second_offset + i;
        const v128_t low_difference = wasm_v128_xor(wasm_v128_load(first), wasm_v128_load(second));
        const v128_t high_difference = wasm_v128_xor(wasm_v128_load(first + 16u), wasm_v128_load(second + 16u));
        if (wasm_v128_any_true(wasm_v128_or(low_difference, high_difference))) { return 0; }
        i += 32u;
    }
#endif
    while (length - i >= 8u) {
        uint64_t first;
        uint64_t second;
        __builtin_memcpy(&first, first_bytes + first_offset + i, sizeof(first));
        __builtin_memcpy(&second, second_bytes + second_offset + i, sizeof(second));
        if (first != second) { return 0; }
        i += 8u;
    }
    while (i < length) {
        if (first_bytes[first_offset + i] != second_bytes[second_offset + i]) {
            return 0;
        }
        ++i;
    }
    return 1;
}

static __attribute__((always_inline)) inline int raw_term_content_tokens_equal(
    const uint8_t* src,
    const TermRowMeta* first,
    const TermRowMeta* second,
    int glossary_equal
) {
    return (
        first->glossary_length == second->glossary_length &&
        first->rules_length == second->rules_length &&
        first->definition_tags_length == second->definition_tags_length &&
        first->term_tags_length == second->term_tags_length &&
        short_bytes_equal(src + first->rules_start, src + second->rules_start, first->rules_length) &&
        short_bytes_equal(src + first->definition_tags_start, src + second->definition_tags_start, first->definition_tags_length) &&
        short_bytes_equal(src + first->term_tags_start, src + second->term_tags_start, first->term_tags_length) &&
        (glossary_equal || content_bytes_equal_between(
            src,
            first->glossary_start,
            src,
            second->glossary_start,
            first->glossary_length
        ))
    );
}

static uint32_t raw_term_content_quick_signature(
    const uint8_t* src,
    const TermRowMeta* row
) {
    const uint32_t length = row->glossary_length;
    const uint8_t* glossary = src + row->glossary_start;
    const uint32_t last_offset = length > 4u ? length - 4u : 0u;
    const uint32_t first = read_content_signature(glossary, length, 0u);
    const uint32_t middle = last_offset == 0u ? first : read_content_signature(glossary, length, last_offset / 2u);
    const uint32_t last = last_offset == 0u ? first : read_content_signature(glossary, length, last_offset);
    uint32_t signature = length * 0x9e3779b1u;
    signature ^= row->rules_length * 0x85ebca6bu;
    signature ^= row->definition_tags_length * 0xc2b2ae35u;
    signature ^= row->term_tags_length * 0x27d4eb2fu;
    signature ^= first;
    signature = (signature << 13u) | (signature >> 19u);
    signature ^= middle * 0x165667b1u;
    signature = (signature << 11u) | (signature >> 21u);
    return signature ^ last;
}

static uint32_t raw_term_content_hash(
    const uint8_t* src,
    const TermRowMeta* row
) {
    uint32_t hash = hash_content_xxh32(src + row->glossary_start, row->glossary_length, FNV1A_OFFSET);
    hash ^= rotl32(hash_content_xxh32(src + row->rules_start, row->rules_length, MIX_OFFSET), 5u);
    hash ^= rotl32(hash_content_xxh32(src + row->definition_tags_start, row->definition_tags_length, 0x85ebca6bu), 11u);
    hash ^= rotl32(hash_content_xxh32(src + row->term_tags_start, row->term_tags_length, 0xc2b2ae35u), 17u);
    hash ^= hash >> 16u;
    return hash == 0u ? 1u : hash;
}

static int json_string_token_has_escape(
    const uint8_t* src,
    uint32_t start,
    uint32_t length
) {
    if (length < 2u || src[start] != '"' || src[start + length - 1u] != '"') {
        return 1;
    }
    const uint32_t end = start + length - 1u;
    for (uint32_t i = start + 1u; i < end; ++i) {
        if (src[i] == '\\') { return 1; }
    }
    return 0;
}

static inline __attribute__((always_inline)) int copy_valid_utf8_cjk_fast(uint8_t* output, const uint8_t* bytes, uint32_t length) {
    uint32_t i = 0u;
    while (length - i >= 12u) {
        uint64_t w0;
        uint32_t w1;
        __builtin_memcpy(&w0, bytes + i, 8u);
        __builtin_memcpy(&w1, bytes + i + 8u, 4u);
        const uint32_t b0 = (uint32_t)(w0 & 0xffu);
        const uint32_t b3 = (uint32_t)((w0 >> 24u) & 0xffu);
        const uint32_t b6 = (uint32_t)((w0 >> 48u) & 0xffu);
        const uint32_t b9 = (w1 >> 8u) & 0xffu;
        if (
            (uint32_t)(b0 - 0xe1u) > 0x0eu || b0 == 0xedu ||
            (uint32_t)(b3 - 0xe1u) > 0x0eu || b3 == 0xedu ||
            (uint32_t)(b6 - 0xe1u) > 0x0eu || b6 == 0xedu ||
            (uint32_t)(b9 - 0xe1u) > 0x0eu || b9 == 0xedu
        ) { break; }
        if (
            (w0 & UINT64_C(0xc000c0c000c0c000)) != UINT64_C(0x8000808000808000) ||
            (w1 & 0xc0c000c0u) != 0x80800080u
        ) { return -1; }
        __builtin_memcpy(output + i, &w0, 8u);
        __builtin_memcpy(output + i + 8u, &w1, 4u);
        i += 12u;
    }
    while (length - i >= 6u) {
        uint32_t w0;
        uint16_t w1;
        __builtin_memcpy(&w0, bytes + i, 4u);
        __builtin_memcpy(&w1, bytes + i + 4u, 2u);
        const uint32_t b0 = w0 & 0xffu;
        const uint32_t b3 = w0 >> 24u;
        if (
            (uint32_t)(b0 - 0xe1u) > 0x0eu || b0 == 0xedu ||
            (uint32_t)(b3 - 0xe1u) > 0x0eu || b3 == 0xedu
        ) { break; }
        if ((w0 & 0x00c0c000u) != 0x00808000u || (w1 & 0xc0c0u) != 0x8080u) { return -1; }
        __builtin_memcpy(output + i, &w0, 4u);
        __builtin_memcpy(output + i + 4u, &w1, 2u);
        i += 6u;
    }
    while (length - i >= 3u) {
        const uint8_t b0 = bytes[i];
        if ((uint32_t)(b0 - 0xe1u) > 0x0eu || b0 == 0xedu) { break; }
        const uint8_t b1 = bytes[i + 1u];
        const uint8_t b2 = bytes[i + 2u];
        if ((((b1 & 0xc0u) ^ 0x80u) | ((b2 & 0xc0u) ^ 0x80u)) != 0u) { return -1; }
        output[i] = b0;
        output[i + 1u] = b1;
        output[i + 2u] = b2;
        i += 3u;
    }
    return (int)i;
}

static int copy_valid_utf8(uint8_t* output, const uint8_t* bytes, uint32_t length) {
    uint32_t i = 0u;
    /* Most dictionary keys are pure 3-byte CJK UTF-8 (0xE1..0xEF, != 0xED).
     * Handle them immediately before entering ASCII SIMD/u64 scans that fail on byte 0. */
    if (length >= 3u && bytes[0] >= 0xe1u && bytes[0] <= 0xefu && bytes[0] != 0xedu) {
        const int consumed = copy_valid_utf8_cjk_fast(output, bytes, length);
        if (consumed < 0) { return 0; }
        if ((uint32_t)consumed == length) { return 1; }
        i = (uint32_t)consumed;
    }
    for (; i < length;) {
#if defined(__wasm_simd128__)
        if (bytes[i] < 0x80u) {
            while (length - i >= 16u) {
                const v128_t chunk = wasm_v128_load(bytes + i);
                if (wasm_i8x16_bitmask(chunk) != 0) { break; }
                wasm_v128_store(output + i, chunk);
                i += 16u;
            }
            while (length - i >= 8u) {
                uint64_t word;
                __builtin_memcpy(&word, bytes + i, sizeof(word));
                if ((word & UINT64_C(0x8080808080808080)) != 0u) { break; }
                __builtin_memcpy(output + i, &word, sizeof(word));
                i += 8u;
            }
        }
#else
        if (bytes[i] < 0x80u) {
            while (length - i >= 8u) {
                uint64_t word;
                __builtin_memcpy(&word, bytes + i, sizeof(word));
                if ((word & UINT64_C(0x8080808080808080)) != 0u) { break; }
                __builtin_memcpy(output + i, &word, sizeof(word));
                i += 8u;
            }
        }
#endif
        if (i >= length) { break; }
        const uint8_t first = bytes[i++];
        output[i - 1u] = first;
        if (first < 0x80u) { continue; }
        if (first >= 0xe1u && first <= 0xefu && first != 0xedu) {
            if (length - i < 2u) { return 0; }
            const uint8_t second = bytes[i];
            const uint8_t third = bytes[i + 1u];
            if ((((second & 0xc0u) ^ 0x80u) | ((third & 0xc0u) ^ 0x80u)) != 0u) { return 0; }
            output[i] = second;
            output[i + 1u] = third;
            i += 2u;
            if (length - i >= 3u) {
                const int consumed = copy_valid_utf8_cjk_fast(output + i, bytes + i, length - i);
                if (consumed < 0) { return 0; }
                i += (uint32_t)consumed;
            }
            continue;
        }
        if (first == 0xe0u || first == 0xedu) {
            if (length - i < 2u) { return 0; }
            const uint8_t second = bytes[i];
            const uint8_t third = bytes[i + 1u];
            if ((second & 0xc0u) != 0x80u || (third & 0xc0u) != 0x80u ||
                (first == 0xe0u && second < 0xa0u) ||
                (first == 0xedu && second > 0x9fu)) { return 0; }
            output[i] = second;
            output[i + 1u] = third;
            i += 2u;
            continue;
        }
        if (first >= 0xc2u && first <= 0xdfu) {
            if (i >= length || (bytes[i] & 0xc0u) != 0x80u) { return 0; }
            output[i] = bytes[i];
            ++i;
            continue;
        }
        if (first < 0xf0u || first > 0xf4u || length - i < 3u) { return 0; }
        const uint8_t second = bytes[i];
        const uint8_t third = bytes[i + 1u];
        const uint8_t fourth = bytes[i + 2u];
        if ((second & 0xc0u) != 0x80u || (third & 0xc0u) != 0x80u || (fourth & 0xc0u) != 0x80u ||
            (first == 0xf0u && second < 0x90u) || (first == 0xf4u && second > 0x8fu)) { return 0; }
        output[i] = second;
        output[i + 1u] = third;
        output[i + 2u] = fourth;
        i += 3u;
    }
    return 1;
}


static uint32_t key_hex4(const uint8_t* p) {
    uint32_t value = 0u;
    for (uint32_t j = 0u; j < 4u; ++j) {
        const uint8_t c = p[j];
        uint32_t digit;
        if (c >= '0' && c <= '9') { digit = c - '0'; }
        else if (c >= 'a' && c <= 'f') { digit = c - 'a' + 10u; }
        else if (c >= 'A' && c <= 'F') { digit = c - 'A' + 10u; }
        else { return 0xffffffffu; }
        value = (value << 4u) | digit;
    }
    return value;
}

/* Decode only an exceptional JSON key, never every key in a source group.
 * Unpaired escaped UTF-16 surrogates become U+FFFD, as TextEncoder does after
 * JSON.parse. Invalid raw UTF-8 deliberately uses the old replacement-decoder
 * fallback. Decode into the unused interner tail: no extra scratch allocation
 * or copy is needed. A duplicate leaves this tail available for the next key. */
static int32_t decode_escaped_key(const uint8_t* token, uint32_t length, uint8_t* output, uint32_t capacity) {
    if (capacity > MAX_INTERNED_KEY_BYTES) { capacity = MAX_INTERNED_KEY_BYTES; }
    if (length < 2u || token[0] != '"' || token[length - 1u] != '"') { return -1; }
    const uint32_t end = length - 1u;
    uint32_t cursor = 0u;
    for (uint32_t i = 1u; i < end;) {
        uint32_t c = token[i++];
        if (c != '\\') {
            if (c < 0x20u || c == '"') { return -1; }
            uint32_t width = 1u;
            if (c >= 0x80u) {
                if (c >= 0xc2u && c <= 0xdfu) { width = 2u; }
                else if (c >= 0xe0u && c <= 0xefu) { width = 3u; }
                else if (c >= 0xf0u && c <= 0xf4u) { width = 4u; }
                else { return -1; }
                if (width - 1u > end - i) { return -1; }
                const uint8_t second = token[i];
                if ((c == 0xe0u && second < 0xa0u) || (c == 0xedu && second > 0x9fu) ||
                    (c == 0xf0u && second < 0x90u) || (c == 0xf4u && second > 0x8fu)) { return -1; }
                for (uint32_t j = 0u; j < width - 1u; ++j) {
                    if ((token[i + j] & 0xc0u) != 0x80u) { return -1; }
                }
            }
            if (width > capacity - cursor) { return -1; }
            output[cursor++] = (uint8_t)c;
            for (uint32_t j = 1u; j < width; ++j) { output[cursor++] = token[i++]; }
            continue;
        }
        if (i >= end) { return -1; }
        c = token[i++];
        switch (c) {
            case '"': case '\\': case '/': break;
            case 'b': c = 8u; break;
            case 'f': c = 12u; break;
            case 'n': c = 10u; break;
            case 'r': c = 13u; break;
            case 't': c = 9u; break;
            case 'u': {
                if (end - i < 4u) { return -1; }
                c = key_hex4(token + i);
                if (c == 0xffffffffu) { return -1; }
                i += 4u;
                if (c >= 0xd800u && c <= 0xdbffu) {
                    uint32_t low = 0u;
                    if (end - i >= 6u && token[i] == '\\' && token[i + 1u] == 'u') {
                        low = key_hex4(token + i + 2u);
                    }
                    if (low >= 0xdc00u && low <= 0xdfffu) {
                        c = 0x10000u + ((c - 0xd800u) << 10u) + low - 0xdc00u;
                        i += 6u;
                    } else { c = 0xfffdu; }
                } else if (c >= 0xdc00u && c <= 0xdfffu) { c = 0xfffdu; }
                break;
            }
            default: return -1;
        }
        const uint32_t width = c < 0x80u ? 1u : (c < 0x800u ? 2u : (c < 0x10000u ? 3u : 4u));
        if (width > capacity - cursor) { return -1; }
        if (width == 1u) { output[cursor++] = (uint8_t)c; }
        else {
            output[cursor++] = (uint8_t)((width == 2u ? 0xc0u : (width == 3u ? 0xe0u : 0xf0u)) | (c >> (6u * (width - 1u))));
            for (uint32_t j = width - 1u; j > 0u; --j) {
                output[cursor++] = (uint8_t)(0x80u | ((c >> (6u * (j - 1u))) & 0x3fu));
            }
        }
    }
    return (int32_t)cursor;
}

static uint32_t mix_string_hash(uint32_t hash, uint32_t length) {
    uint32_t value = hash ^ (length * 0x85ebca6bu);
    value ^= value >> 16u;
    return value;
}

__attribute__((visibility("default")))
int32_t build_term_string_plan(
    uint32_t json_ptr,
    uint32_t metas_ptr,
    uint32_t row_start,
    uint32_t row_count,
    uint32_t strings_ptr,
    uint32_t strings_capacity,
    uint32_t string_lengths_ptr,
    uint32_t string_offsets_ptr,
    uint32_t string_hashes_ptr,
    uint32_t expression_indexes_ptr,
    uint32_t reading_indexes_ptr,
    uint32_t hash_table_ptr,
    uint32_t hash_table_size,
    uint32_t unique_count_ptr
) {
    if (
        json_ptr == 0u ||
        metas_ptr == 0u ||
        strings_ptr == 0u ||
        string_lengths_ptr == 0u ||
        string_offsets_ptr == 0u ||
        string_hashes_ptr == 0u ||
        expression_indexes_ptr == 0u ||
        reading_indexes_ptr == 0u ||
        hash_table_ptr == 0u ||
        unique_count_ptr == 0u ||
        hash_table_size == 0u ||
        (hash_table_size & (hash_table_size - 1u)) != 0u
    ) {
        return -1;
    }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    const TermRowMeta* rows = (const TermRowMeta*)(uintptr_t)metas_ptr;
    uint8_t* strings = (uint8_t*)(uintptr_t)strings_ptr;
    uint16_t* string_lengths = (uint16_t*)(uintptr_t)string_lengths_ptr;
    uint32_t* string_offsets = (uint32_t*)(uintptr_t)string_offsets_ptr;
    uint32_t* string_hashes = (uint32_t*)(uintptr_t)string_hashes_ptr;
    uint32_t* expression_indexes = (uint32_t*)(uintptr_t)expression_indexes_ptr;
    uint32_t* reading_indexes = (uint32_t*)(uintptr_t)reading_indexes_ptr;
    uint32_t* hash_table = (uint32_t*)(uintptr_t)hash_table_ptr;
    const uint32_t table_mask = hash_table_size - 1u;
    const uint32_t max_unique_count = row_count * 2u;
    uint32_t unique_count = 0u;
    uint32_t strings_cursor = 0u;

    for (uint32_t local_row = 0u; local_row < row_count; ++local_row) {
        const TermRowMeta* row = &rows[row_start + local_row];
        const uint32_t token_starts[2] = {
            row->expression_start,
            row->reading_start,
        };
        const uint32_t token_lengths[2] = {
            row->expression_length,
            row->reading_length,
        };
        uint32_t indexes[2] = {0u, 0u};
        int reading_equals_expression = (
            token_lengths[1] == 2u &&
            src[token_starts[1]] == '"' &&
            src[token_starts[1] + 1u] == '"'
        );
        if (
            !reading_equals_expression &&
            token_lengths[0] == token_lengths[1] &&
            content_bytes_equal(src, token_starts[0], token_starts[1], token_lengths[0])
        ) {
            reading_equals_expression = 1;
        }

        for (uint32_t field = 0u; field < 2u; ++field) {
            if (field == 1u && reading_equals_expression) {
                indexes[1] = indexes[0];
                continue;
            }
            const uint32_t token_start = token_starts[field];
            const uint32_t token_length = token_lengths[field];
            const uint8_t* value_source = src;
            uint32_t value_start = token_start + 1u;
            uint32_t value_length = token_length - 2u;
            if (json_string_token_has_escape(src, token_start, token_length)) {
                // Decode into the unused arena tail. A failed attempt is never
                // published; retain the JavaScript fallback for unusual keys.
                const int32_t decoded_length = decode_escaped_key(
                    src + token_start, token_length, strings + strings_cursor, strings_capacity - strings_cursor
                );
                if (decoded_length < 0 || (uint32_t)decoded_length > MAX_INTERNED_KEY_BYTES) { return -4; }
                value_source = strings;
                value_start = strings_cursor;
                value_length = (uint32_t)decoded_length;
            }
            if (value_length > MAX_INTERNED_KEY_BYTES) { return -5; }
            const uint32_t hash = hash_content_xxh32(value_source + value_start, value_length, FNV1A_OFFSET);
            uint32_t slot = mix_string_hash(hash, value_length) & table_mask;
            uint32_t matched_index = 0xffffffffu;
            for (uint32_t probes = 0u; probes < hash_table_size; ++probes) {
                const uint32_t stored = hash_table[slot];
                if (stored == 0u) { break; }
                const uint32_t candidate = stored - 1u;
                if (candidate >= unique_count) { return -3; }
                if (
                    string_hashes[candidate] == hash &&
                    string_lengths[candidate] == value_length &&
                    content_bytes_equal_between(
                        strings,
                        string_offsets[candidate],
                        value_source,
                        value_start,
                        value_length
                    )
                ) {
                    matched_index = candidate;
                    break;
                }
                slot = (slot + 1u) & table_mask;
            }
            if (matched_index != 0xffffffffu) {
                indexes[field] = matched_index;
                continue;
            }
            if (
                unique_count >= max_unique_count ||
                hash_table[slot] != 0u ||
                strings_cursor + value_length > strings_capacity
            ) {
                return -2;
            }
            if (value_source != strings) {
                // Validate a new literal as it enters the arena. A failed
                // partial copy remains unpublished because the cursor and
                // interner metadata are unchanged.
                if (!copy_valid_utf8(strings + strings_cursor, value_source + value_start, value_length)) { return -4; }
            }
            string_lengths[unique_count] = (uint16_t)value_length;
            string_offsets[unique_count] = strings_cursor;
            string_hashes[unique_count] = hash;
            hash_table[slot] = unique_count + 1u;
            indexes[field] = unique_count;
            strings_cursor += value_length;
            ++unique_count;
        }
        expression_indexes[local_row] = indexes[0];
        reading_indexes[local_row] = indexes[1];
    }
    *(uint32_t*)(uintptr_t)unique_count_ptr = unique_count;
    return (int32_t)strings_cursor;
}

#define TERM_LOOKUP_CONTAINER_HEADER_BYTES 16u
#define TERM_LOOKUP_BASE_HEADER_BYTES 32u
#define TERM_LOOKUP_DERIVED_HEADER_BYTES 32u
#define TERM_LOOKUP_CONTAINER_MAGIC 0x37494c4du
#define TERM_LOOKUP_FORMAT_VERSION 7u
#define TERM_LOOKUP_V9_FORMAT_VERSION 9u
#define TERM_LOOKUP_V9_FLAG_UNIFORM_SEQUENCE 2u
#define TERM_LOOKUP_V9_FLAG_NO_READINGS 4u
#define TERM_LOOKUP_V9_FLAG_U8_KEY_LENGTHS 8u
#define TERM_LOOKUP_V9_FLAG_LZ4_KEYS 16u
#define TERM_LOOKUP_V9_FLAG_OMIT_DERIVED 32u
#define TERM_LOOKUP_V9_FLAG_LZ4_BASE_COLUMNS 64u
#define TERM_LOOKUP_V9_FLAG_DELTA_SEQUENCE_KEYS 1024u
#define TERM_LOOKUP_MIN_V9_ROWS 64u
#define TERM_LOOKUP_MIN_V9_OMIT_DERIVED_ROWS 512u
#define TERM_LOOKUP_MIN_V9_LZ4_KEY_BYTES 4096u
#define TERM_LOOKUP_MIN_V9_LZ4_COLUMNS_BYTES 4096u
#define TERM_LOOKUP_U16_NULL 0xffffu
#define TERM_LOOKUP_HASH_SLOT_TARGET_LOAD 4u
#define TERM_LOOKUP_LZ4_HASH_LOG 14u
#define TERM_LOOKUP_LZ4_HASH_SIZE (1u << TERM_LOOKUP_LZ4_HASH_LOG)

static uint32_t g_lookup_lz4_htable[TERM_LOOKUP_LZ4_HASH_SIZE * 2u];
static uint32_t g_lookup_lz4_base = 0u;

static inline uint32_t term_lookup_lz4_load32(const uint8_t* p) {
    uint32_t v;
    __builtin_memcpy(&v, p, sizeof(v));
    return v;
}

static inline uint64_t term_lookup_lz4_load64(const uint8_t* p) {
    uint64_t v;
    __builtin_memcpy(&v, p, sizeof(v));
    return v;
}

static inline uint32_t term_lookup_lz4_hash4(uint32_t v) {
    return (v * 2654435761u) >> (32u - TERM_LOOKUP_LZ4_HASH_LOG);
}

static inline uint32_t term_lookup_lz4_match_len(const uint8_t* ip, const uint8_t* match, const uint8_t* matchlimit) {
    const uint8_t* p = ip + 4u;
    const uint8_t* m = match + 4u;
    while (p + 8u <= matchlimit) {
        const uint64_t diff = term_lookup_lz4_load64(p) ^ term_lookup_lz4_load64(m);
        if (diff != 0u) {
            p += (uint32_t)(__builtin_ctzll(diff) >> 3u);
            return (uint32_t)(p - ip);
        }
        p += 8u;
        m += 8u;
    }
    while (p < matchlimit && *p == *m) {
        p++;
        m++;
    }
    return (uint32_t)(p - ip);
}

static uint32_t term_lookup_lz4_compress(const uint8_t* src, uint32_t src_len, uint8_t* dst, uint32_t dst_cap) {
    if (src_len < 13u || src_len > 0x7fffffffu || dst_cap < 16u) { return 0u; }
    const uint32_t advance = src_len + 65536u;
    if (g_lookup_lz4_base == 0u || advance > 0xffffffffu - g_lookup_lz4_base) {
        memset(g_lookup_lz4_htable, 0, sizeof(g_lookup_lz4_htable));
        g_lookup_lz4_base = 65536u;
    }
    const uint32_t base = g_lookup_lz4_base;
    g_lookup_lz4_base = base + advance;
    const uint8_t* ip = src;
    const uint8_t* anchor = src;
    const uint8_t* const iend = src + src_len;
    const uint8_t* const mflimit = iend - 12u;
    const uint8_t* const matchlimit = iend - 5u;
    uint8_t* op = dst;
    uint8_t* const olimit = dst + dst_cap;

    g_lookup_lz4_htable[term_lookup_lz4_hash4(term_lookup_lz4_load32(ip)) << 1u] = base;
    ip++;
    uint32_t forward_h = term_lookup_lz4_hash4(term_lookup_lz4_load32(ip));
    for (;;) {
        const uint8_t* match;
        uint8_t* token;
        {
            const uint8_t* forward_ip = ip;
            uint32_t step = 1u;
            uint32_t search_match_nb = 128u;
            for (;;) {
                const uint32_t h = forward_h;
                ip = forward_ip;
                forward_ip += step;
                step = search_match_nb >> 7u;
                search_match_nb++;
                if (forward_ip > mflimit) { goto _lz4_last_literals; }
                const uint32_t cur_tag = base + (uint32_t)(ip - src);
                const uint32_t v = term_lookup_lz4_load32(ip);
                uint32_t* const bucket = g_lookup_lz4_htable + (h << 1u);
                const uint32_t tag0 = bucket[0];
                const uint32_t tag1 = bucket[1];
                bucket[1] = tag0;
                bucket[0] = cur_tag;
                forward_h = term_lookup_lz4_hash4(term_lookup_lz4_load32(forward_ip));
                const int ok0 = (cur_tag > tag0 && (cur_tag - tag0) <= 65535u && term_lookup_lz4_load32(src + (tag0 - base)) == v);
                const int ok1 = (cur_tag > tag1 && (cur_tag - tag1) <= 65535u && term_lookup_lz4_load32(src + (tag1 - base)) == v);
                if (ok0) {
                    match = src + (tag0 - base);
                    if (ok1 && term_lookup_lz4_match_len(ip, src + (tag1 - base), matchlimit) > term_lookup_lz4_match_len(ip, match, matchlimit)) {
                        match = src + (tag1 - base);
                    }
                    break;
                }
                if (ok1) {
                    match = src + (tag1 - base);
                    break;
                }
            }
        }
        while (ip > anchor && match > src && ip[-1] == match[-1]) {
            ip--;
            match--;
        }
        {
            const uint32_t lit_len = (uint32_t)(ip - anchor);
            const uint32_t lit_ext = lit_len >= 15u ? ((lit_len - 15u) / 255u + 1u) : 0u;
            if ((uint32_t)(olimit - op) < 1u + lit_ext + lit_len + 2u) { return 0u; }
            token = op++;
            if (lit_len >= 15u) {
                *token = 0xf0u;
                uint32_t len = lit_len - 15u;
                while (len >= 255u) { *op++ = 255u; len -= 255u; }
                *op++ = (uint8_t)len;
            } else {
                *token = (uint8_t)(lit_len << 4u);
            }
            if (lit_len > 0u) {
                if (lit_len <= 8u && (uint32_t)(olimit - op) >= 8u && (uint32_t)(iend - anchor) >= 8u) {
                    uint64_t w;
                    __builtin_memcpy(&w, anchor, 8u);
                    __builtin_memcpy(op, &w, 8u);
                } else {
                    __builtin_memcpy(op, anchor, lit_len);
                }
                op += lit_len;
            }
        }
    _lz4_next_match:
        {
            const uint32_t offset = (uint32_t)(ip - match);
            *op++ = (uint8_t)(offset & 0xffu);
            *op++ = (uint8_t)(offset >> 8u);
        }
        ip += 4u;
        match += 4u;
        {
            const uint8_t* const match_start = ip;
            while (ip + 8u <= matchlimit) {
                const uint64_t diff = term_lookup_lz4_load64(ip) ^ term_lookup_lz4_load64(match);
                if (diff != 0u) {
                    ip += (uint32_t)(__builtin_ctzll(diff) >> 3u);
                    goto _lz4_match_done;
                }
                ip += 8u;
                match += 8u;
            }
            while (ip < matchlimit && *ip == *match) {
                ip++;
                match++;
            }
        _lz4_match_done:
            {
                const uint32_t match_len = (uint32_t)(ip - match_start);
                const uint32_t match_ext = match_len >= 15u ? ((match_len - 15u) / 255u + 1u) : 0u;
                if ((uint32_t)(olimit - op) < match_ext) { return 0u; }
                if (match_len >= 15u) {
                    *token |= 0x0fu;
                    uint32_t len = match_len - 15u;
                    while (len >= 255u) { *op++ = 255u; len -= 255u; }
                    *op++ = (uint8_t)len;
                } else {
                    *token |= (uint8_t)match_len;
                }
            }
        }
        anchor = ip;
        if (ip >= mflimit) { break; }
        {
            uint32_t* const b2 = g_lookup_lz4_htable + (term_lookup_lz4_hash4(term_lookup_lz4_load32(ip - 2)) << 1u);
            b2[1] = b2[0];
            b2[0] = base + (uint32_t)(ip - 2 - src);
        }
        {
            const uint32_t cur_tag = base + (uint32_t)(ip - src);
            const uint32_t v = term_lookup_lz4_load32(ip);
            uint32_t* const bucket = g_lookup_lz4_htable + (term_lookup_lz4_hash4(v) << 1u);
            const uint32_t tag0 = bucket[0];
            const uint32_t tag1 = bucket[1];
            bucket[1] = tag0;
            bucket[0] = cur_tag;
            const int ok0 = (cur_tag > tag0 && (cur_tag - tag0) <= 65535u && term_lookup_lz4_load32(src + (tag0 - base)) == v);
            const int ok1 = (cur_tag > tag1 && (cur_tag - tag1) <= 65535u && term_lookup_lz4_load32(src + (tag1 - base)) == v);
            if (ok0 || ok1) {
                match = ok0 ? (src + (tag0 - base)) : (src + (tag1 - base));
                if (ok0 && ok1 && term_lookup_lz4_match_len(ip, src + (tag1 - base), matchlimit) > term_lookup_lz4_match_len(ip, match, matchlimit)) {
                    match = src + (tag1 - base);
                }
                if ((uint32_t)(olimit - op) < 3u) { return 0u; }
                token = op++;
                *token = 0u;
                goto _lz4_next_match;
            }
        }
        ip++;
        forward_h = term_lookup_lz4_hash4(term_lookup_lz4_load32(ip));
    }

_lz4_last_literals:
    {
        const uint32_t last_run = (uint32_t)(iend - anchor);
        const uint32_t last_ext = last_run >= 15u ? ((last_run - 15u) / 255u + 1u) : 0u;
        if ((uint32_t)(olimit - op) < 1u + last_ext + last_run) { return 0u; }
        if (last_run >= 15u) {
            *op++ = 0xf0u;
            uint32_t len = last_run - 15u;
            while (len >= 255u) { *op++ = 255u; len -= 255u; }
            *op++ = (uint8_t)len;
        } else {
            *op++ = (uint8_t)(last_run << 4u);
        }
        if (last_run > 0u) {
            __builtin_memcpy(op, anchor, last_run);
            op += last_run;
        }
    }
    return (uint32_t)(op - dst);
}

static uint32_t align4(uint32_t value) {
    return (value + 3u) & ~3u;
}

static uint32_t term_lookup_hash_slot_count(uint32_t count) {
    const uint32_t target = (count + TERM_LOOKUP_HASH_SLOT_TARGET_LOAD - 1u) /
        TERM_LOOKUP_HASH_SLOT_TARGET_LOAD;
    uint32_t value = 1u;
    while (value < target) { value <<= 1u; }
    return value;
}

static uint32_t term_lookup_sequence_hash(uint32_t value) {
    uint32_t hash = FNV1A_OFFSET;
    for (uint32_t shift = 0u; shift < 32u; shift += 8u) {
        hash = (hash ^ ((value >> shift) & 0xffu)) * 0x01000193u;
    }
    return hash;
}

static void term_lookup_insert_hash(
    uint16_t* heads,
    uint16_t* next,
    uint32_t value,
    uint32_t hash,
    uint32_t slot_count
) {
    const uint32_t slot = hash & (slot_count - 1u);
    next[value] = heads[slot];
    heads[slot] = (uint16_t)value;
}

/**
 * Encodes the persisted v7 lookup container directly from parser-owned columns.
 * The output is byte-identical to the validated JavaScript encoder. Scratch
 * buffers are caller-owned so repeated parser chunks do not retain C state.
 */
__attribute__((visibility("default")))
int32_t encode_term_lookup_index(
    uint32_t strings_ptr,
    uint32_t strings_length,
    uint32_t string_lengths_ptr,
    uint32_t string_offsets_ptr,
    uint32_t string_hashes_ptr,
    uint32_t key_count,
    uint32_t expression_indexes_ptr,
    uint32_t reading_indexes_ptr,
    uint32_t reading_equals_ptr,
    uint32_t sequences_ptr,
    uint32_t row_count,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t sequence_keys_scratch_ptr,
    uint32_t sequence_key_by_row_scratch_ptr,
    uint32_t sequence_slots_scratch_ptr,
    uint32_t sequence_slots_count
) {
    const int skip_lz4_keys = (row_count & 0x80000000u) != 0u;
    const int skip_lz4_base_columns = (row_count & 0x40000000u) != 0u;
    row_count &= 0x3fffffffu;
    if (
        strings_ptr == 0u || string_lengths_ptr == 0u || string_offsets_ptr == 0u ||
        string_hashes_ptr == 0u || expression_indexes_ptr == 0u ||
        reading_indexes_ptr == 0u || reading_equals_ptr == 0u || sequences_ptr == 0u ||
        output_ptr == 0u || sequence_keys_scratch_ptr == 0u ||
        sequence_key_by_row_scratch_ptr == 0u || sequence_slots_scratch_ptr == 0u ||
        row_count == 0u || row_count >= TERM_LOOKUP_U16_NULL ||
        key_count == 0u || key_count >= TERM_LOOKUP_U16_NULL ||
        sequence_slots_count < row_count ||
        (sequence_slots_count & (sequence_slots_count - 1u)) != 0u
    ) {
        return -1;
    }
    const uint8_t* strings = (const uint8_t*)(uintptr_t)strings_ptr;
    const uint16_t* string_lengths = (const uint16_t*)(uintptr_t)string_lengths_ptr;
    const uint32_t* string_offsets = (const uint32_t*)(uintptr_t)string_offsets_ptr;
    const uint32_t* string_hashes = (const uint32_t*)(uintptr_t)string_hashes_ptr;
    const uint32_t* expression_indexes = (const uint32_t*)(uintptr_t)expression_indexes_ptr;
    const uint32_t* reading_indexes = (const uint32_t*)(uintptr_t)reading_indexes_ptr;
    const uint8_t* reading_equals = (const uint8_t*)(uintptr_t)reading_equals_ptr;
    const int32_t* sequences = (const int32_t*)(uintptr_t)sequences_ptr;
    int32_t* sequence_keys = (int32_t*)(uintptr_t)sequence_keys_scratch_ptr;
    uint16_t* sequence_key_by_row = (uint16_t*)(uintptr_t)sequence_key_by_row_scratch_ptr;
    uint16_t* sequence_slots = (uint16_t*)(uintptr_t)sequence_slots_scratch_ptr;
    const uint32_t sequence_slot_mask = sequence_slots_count - 1u;
    uint32_t sequence_key_count = 0u;
    uint32_t sequence_posting_count = 0u;
    uint32_t reading_posting_count = 0u;
    int32_t last_valid_sequence = -1;
    uint32_t last_valid_sequence_key = 0u;
    int sequence_slots_ready = 0;

    for (uint32_t row = 0u; row < row_count; ++row) {
        const uint32_t expression_key = expression_indexes[row];
        const uint32_t reading_key = reading_indexes[row];
        if (
            expression_key >= key_count ||
            (reading_equals[row] > 1u) ||
            (reading_equals[row] == 0u && reading_key >= key_count)
        ) {
            return -2;
        }
        if (reading_equals[row] == 0u) { ++reading_posting_count; }
        const int32_t sequence = sequences[row];
        if (sequence < 0) {
            sequence_key_by_row[row] = TERM_LOOKUP_U16_NULL;
            continue;
        }
        uint32_t key = 0u;
        if (sequence == last_valid_sequence) {
            key = last_valid_sequence_key;
        } else {
            if (!sequence_slots_ready && sequence > last_valid_sequence) {
                // Strict increases cannot repeat an earlier key. Equal values
                // already use the cache above, even across absent sequences.
                if (sequence_key_count >= TERM_LOOKUP_U16_NULL) { return -3; }
                key = sequence_key_count++;
                sequence_keys[key] = sequence;
            } else {
                if (!sequence_slots_ready) {
                    // The first decrease ends the ordered prefix. Backfill its
                    // distinct keys once, preserving their first-seen indexes.
                    memset(sequence_slots, 0, sequence_slots_count * sizeof(uint16_t));
                    for (uint32_t prior_key = 0u; prior_key < sequence_key_count; ++prior_key) {
                        uint32_t slot = term_lookup_sequence_hash((uint32_t)sequence_keys[prior_key]) & sequence_slot_mask;
                        while (sequence_slots[slot] != 0u) { slot = (slot + 1u) & sequence_slot_mask; }
                        sequence_slots[slot] = (uint16_t)(prior_key + 1u);
                    }
                    sequence_slots_ready = 1;
                }
                uint32_t slot = term_lookup_sequence_hash((uint32_t)sequence) & sequence_slot_mask;
                for (;;) {
                    const uint16_t entry = sequence_slots[slot];
                    if (entry == 0u) {
                        if (sequence_key_count >= TERM_LOOKUP_U16_NULL) { return -3; }
                        key = sequence_key_count++;
                        sequence_keys[key] = sequence;
                        sequence_slots[slot] = (uint16_t)(key + 1u);
                        break;
                    }
                    key = (uint32_t)entry - 1u;
                    if (sequence_keys[key] == sequence) { break; }
                    slot = (slot + 1u) & sequence_slot_mask;
                }
            }
            last_valid_sequence = sequence;
            last_valid_sequence_key = key;
        }
        sequence_key_by_row[row] = (uint16_t)key;
        ++sequence_posting_count;
    }

    uint32_t expected_start = 0u;
    uint32_t max_key_length = 0u;
    for (uint32_t key = 0u; key < key_count; ++key) {
        const uint32_t start = string_offsets[key];
        const uint32_t length = string_lengths[key];
        if (start != expected_start || length == 0u || length >= TERM_LOOKUP_U16_NULL) {
            return -5;
        }
        if (start > strings_length || length > strings_length - start) { return -5; }
        if (length > max_key_length) { max_key_length = length; }
        expected_start = start + length;
    }
    if (expected_start != strings_length) { return -5; }

    uint32_t v9_flags = 0u;
    if (row_count >= TERM_LOOKUP_MIN_V9_ROWS) {
        if (sequence_key_count == 0u || (sequence_key_count == 1u && sequence_posting_count == row_count)) {
            v9_flags |= TERM_LOOKUP_V9_FLAG_UNIFORM_SEQUENCE;
        }
        if (reading_posting_count == 0u) {
            v9_flags |= TERM_LOOKUP_V9_FLAG_NO_READINGS;
        }
        if (max_key_length <= 255u) {
            v9_flags |= TERM_LOOKUP_V9_FLAG_U8_KEY_LENGTHS;
        }
        if (row_count >= TERM_LOOKUP_MIN_V9_OMIT_DERIVED_ROWS) {
            v9_flags |= TERM_LOOKUP_V9_FLAG_OMIT_DERIVED;
        }
    }
    uint8_t* output = (uint8_t*)(uintptr_t)output_ptr;
    uint32_t stored_strings_length = strings_length;
    uint32_t lz4_compressed_length = 0u;
    if (
        !skip_lz4_keys &&
        row_count >= TERM_LOOKUP_MIN_V9_ROWS &&
        strings_length >= TERM_LOOKUP_MIN_V9_LZ4_KEY_BYTES &&
        output_capacity >= TERM_LOOKUP_CONTAINER_HEADER_BYTES + TERM_LOOKUP_BASE_HEADER_BYTES + strings_length
    ) {
        const uint32_t compressed = term_lookup_lz4_compress(
            strings,
            strings_length,
            output + TERM_LOOKUP_CONTAINER_HEADER_BYTES + TERM_LOOKUP_BASE_HEADER_BYTES,
            strings_length - 1u
        );
        if (
            compressed > 0u &&
            compressed + 64u < strings_length &&
            (uint64_t)compressed * 10u <= (uint64_t)strings_length * 9u
        ) {
            v9_flags |= TERM_LOOKUP_V9_FLAG_LZ4_KEYS;
            stored_strings_length = compressed;
            lz4_compressed_length = compressed;
        }
    }
    const uint32_t format_version = v9_flags != 0u ? TERM_LOOKUP_V9_FORMAT_VERSION : TERM_LOOKUP_FORMAT_VERSION;
    const int use_uniform_sequence = (v9_flags & TERM_LOOKUP_V9_FLAG_UNIFORM_SEQUENCE) != 0u;
    const int no_readings = (v9_flags & TERM_LOOKUP_V9_FLAG_NO_READINGS) != 0u;
    const int use_u8_key_lengths = (v9_flags & TERM_LOOKUP_V9_FLAG_U8_KEY_LENGTHS) != 0u;
    const int omit_derived = (v9_flags & TERM_LOOKUP_V9_FLAG_OMIT_DERIVED) != 0u;

    const uint32_t key_slot_count = term_lookup_hash_slot_count(key_count);
    const uint32_t sequence_hash_slot_count = use_uniform_sequence ? 1u : term_lookup_hash_slot_count(sequence_key_count);
    const uint64_t aligned_string_length_64 = ((uint64_t)stored_strings_length + 3u) & ~UINT64_C(3);
    const uint32_t base_row_columns = 1u + (no_readings ? 0u : 1u) + (use_uniform_sequence ? 0u : 1u);
    const uint32_t key_lengths_bytes = use_u8_key_lengths ?
        align4(key_count) :
        (key_count * (uint32_t)sizeof(uint16_t));
    const uint32_t base_columns_bytes = align4(
        key_lengths_bytes + (row_count * base_row_columns * (uint32_t)sizeof(uint16_t))
    );
    const uint32_t derived_u16_count = omit_derived ? 0u : (
        key_slot_count + key_count +
        (key_count + 1u) + row_count +
        (no_readings ? 0u : ((key_count + 1u) + reading_posting_count)) +
        (use_uniform_sequence ?
            0u :
            (sequence_hash_slot_count + sequence_key_count +
                (sequence_key_count + 1u) + sequence_posting_count))
    );
    const uint32_t derived_u16_bytes = omit_derived ? 0u : align4(derived_u16_count * (uint32_t)sizeof(uint16_t));
    const uint64_t base_length_64 =
        TERM_LOOKUP_BASE_HEADER_BYTES + aligned_string_length_64 + base_columns_bytes +
        sequence_key_count * (uint32_t)sizeof(int32_t);
    const uint64_t derived_length_64 = omit_derived ? 0u : (TERM_LOOKUP_DERIVED_HEADER_BYTES + derived_u16_bytes);
    const uint64_t output_length_64 =
        TERM_LOOKUP_CONTAINER_HEADER_BYTES + base_length_64 + derived_length_64;
    if (output_length_64 > output_capacity || output_length_64 > 0x7fffffffu) { return -4; }
    const uint32_t aligned_string_length = (uint32_t)aligned_string_length_64;
    const uint32_t base_length = (uint32_t)base_length_64;
    const uint32_t derived_length = (uint32_t)derived_length_64;
    const uint32_t output_length = (uint32_t)output_length_64;

    // Every live output column below is overwritten or initialized for its
    // accumulator role. Clear only padding/reserved bytes; zeroing the full
    // container would write keys, postings and hash chains twice.
    uint32_t* container_header = (uint32_t*)output;
    container_header[0] = TERM_LOOKUP_CONTAINER_MAGIC;
    container_header[1] = format_version;
    container_header[2] = base_length;
    container_header[3] = derived_length;
    uint8_t* base = output + TERM_LOOKUP_CONTAINER_HEADER_BYTES;
    uint32_t* base_header = (uint32_t*)base;
    base_header[0] = row_count;
    base_header[1] = key_count;
    base_header[2] = strings_length;
    base_header[3] = format_version;
    base_header[4] = sequence_key_count;
    base_header[5] = reading_posting_count;
    base_header[6] = v9_flags;
    base_header[7] = lz4_compressed_length;
    if (skip_lz4_keys && skip_lz4_base_columns && omit_derived) {
        const uint32_t raw_cols_len_fast = base_length - (TERM_LOOKUP_BASE_HEADER_BYTES + aligned_string_length);
        if (
            strings_length >= TERM_LOOKUP_MIN_V9_LZ4_KEY_BYTES &&
            raw_cols_len_fast >= TERM_LOOKUP_MIN_V9_LZ4_COLUMNS_BYTES &&
            output_capacity >= TERM_LOOKUP_CONTAINER_HEADER_BYTES + TERM_LOOKUP_BASE_HEADER_BYTES + raw_cols_len_fast
        ) {
            uint8_t* const delta_buf = base + TERM_LOOKUP_BASE_HEADER_BYTES;
            uint32_t dc = 0u;
            if (use_u8_key_lengths) {
                for (uint32_t key = 0u; key < key_count; ++key) {
                    delta_buf[key] = (uint8_t)string_lengths[key];
                }
                dc = align4(key_count);
                memset(delta_buf + key_count, 0, dc - key_count);
            } else {
                uint16_t* const kl16 = (uint16_t*)delta_buf;
                for (uint32_t key = 0u; key < key_count; ++key) {
                    kl16[key] = string_lengths[key];
                }
                dc = key_count * (uint32_t)sizeof(uint16_t);
            }
            uint16_t* const d_expr = (uint16_t*)(delta_buf + dc);
            dc += row_count * (uint32_t)sizeof(uint16_t);
            uint16_t prev_expr = 0u;
            for (uint32_t row = 0u; row < row_count; ++row) {
                const uint16_t cur = (uint16_t)expression_indexes[row];
                d_expr[row] = row == 0u ? cur : (uint16_t)(cur - prev_expr);
                prev_expr = cur;
            }
            if (!no_readings) {
                uint16_t* const d_read = (uint16_t*)(delta_buf + dc);
                dc += row_count * (uint32_t)sizeof(uint16_t);
                uint16_t prev_read = 0u;
                for (uint32_t row = 0u; row < row_count; ++row) {
                    if (reading_equals[row] == 0u) {
                        const uint32_t cur = (uint32_t)(uint16_t)reading_indexes[row];
                        const uint32_t d = cur >= prev_read ? (cur - prev_read) : (65535u + cur - prev_read);
                        d_read[row] = (uint16_t)d;
                        prev_read = (uint16_t)cur;
                    } else {
                        d_read[row] = TERM_LOOKUP_U16_NULL;
                    }
                }
            }
            if (!use_uniform_sequence) {
                uint16_t* const d_seq = (uint16_t*)(delta_buf + dc);
                dc += row_count * (uint32_t)sizeof(uint16_t);
                uint16_t prev_seq = 0u;
                for (uint32_t row = 0u; row < row_count; ++row) {
                    const uint16_t cur = sequence_key_by_row[row];
                    d_seq[row] = row == 0u ? cur : (uint16_t)(cur - prev_seq);
                    prev_seq = cur;
                }
            }
            const uint32_t aligned_dc = align4(dc);
            memset(delta_buf + dc, 0, aligned_dc - dc);
            if (!use_uniform_sequence && sequence_key_count >= 2u) {
                v9_flags |= TERM_LOOKUP_V9_FLAG_DELTA_SEQUENCE_KEYS;
                base_header[6] = v9_flags;
                int32_t* const d_seq_keys = (int32_t*)(delta_buf + aligned_dc);
                d_seq_keys[0] = sequence_keys[0];
                for (uint32_t sk = 1u; sk < sequence_key_count; ++sk) {
                    d_seq_keys[sk] = (int32_t)((uint32_t)sequence_keys[sk] - (uint32_t)sequence_keys[sk - 1u]);
                }
            } else {
                __builtin_memcpy(delta_buf + aligned_dc, sequence_keys, sequence_key_count * sizeof(int32_t));
            }
            return (int32_t)(TERM_LOOKUP_CONTAINER_HEADER_BYTES + TERM_LOOKUP_BASE_HEADER_BYTES + raw_cols_len_fast);
        }
    }
    if (lz4_compressed_length == 0u) {
        __builtin_memcpy(base + TERM_LOOKUP_BASE_HEADER_BYTES, strings, strings_length);
    }
    memset(base + TERM_LOOKUP_BASE_HEADER_BYTES + stored_strings_length, 0, aligned_string_length - stored_strings_length);

    uint32_t cursor = TERM_LOOKUP_BASE_HEADER_BYTES + aligned_string_length;
    if (use_u8_key_lengths) {
        uint8_t* persisted_key_lengths_u8 = base + cursor;
        for (uint32_t key = 0u; key < key_count; ++key) {
            persisted_key_lengths_u8[key] = (uint8_t)string_lengths[key];
        }
        const uint32_t padded_key_lengths = align4(key_count);
        memset(persisted_key_lengths_u8 + key_count, 0, padded_key_lengths - key_count);
        cursor += padded_key_lengths;
    } else {
        uint16_t* persisted_key_lengths = (uint16_t*)(base + cursor);
        for (uint32_t key = 0u; key < key_count; ++key) {
            persisted_key_lengths[key] = string_lengths[key];
        }
        cursor += key_count * (uint32_t)sizeof(uint16_t);
    }
    uint16_t* persisted_expression_keys = (uint16_t*)(base + cursor);
    cursor += row_count * (uint32_t)sizeof(uint16_t);
    uint16_t* persisted_reading_keys = (uint16_t*)0;
    if (!no_readings) {
        persisted_reading_keys = (uint16_t*)(base + cursor);
        cursor += row_count * (uint32_t)sizeof(uint16_t);
    }
    uint16_t* persisted_sequence_row_keys = (uint16_t*)0;
    if (!use_uniform_sequence) {
        persisted_sequence_row_keys = (uint16_t*)(base + cursor);
        cursor += row_count * (uint32_t)sizeof(uint16_t);
    }
    memset(base + cursor, 0, align4(cursor) - cursor);
    cursor = align4(cursor);
    int32_t* persisted_sequence_keys = (int32_t*)(base + cursor);
    __builtin_memcpy(
        persisted_sequence_keys,
        sequence_keys,
        sequence_key_count * sizeof(int32_t)
    );

    if (omit_derived) {
        const uint32_t cols_start_in_base = TERM_LOOKUP_BASE_HEADER_BYTES + aligned_string_length;
        const uint32_t raw_cols_len = base_length - cols_start_in_base;
        uint8_t* const cols_dst = base + cols_start_in_base;
        if (
            raw_cols_len >= TERM_LOOKUP_MIN_V9_LZ4_COLUMNS_BYTES &&
            output_capacity - output_length >= raw_cols_len
        ) {
            // Pre-populate delta_buf at output + output_length even when
            // skip_lz4_base_columns is set: JS Zstd recompression reads this
            // staging tail directly to avoid re-delta-encoding base columns.
            uint8_t* const delta_buf = output + output_length;
            // Copy keyLengths + sequenceKeys + padding already laid out in cols_dst,
            // and populate delta-encoded expression/reading/sequence row arrays directly.
            const uint32_t kl_bytes = use_u8_key_lengths ? align4(key_count) : (key_count * (uint32_t)sizeof(uint16_t));
            __builtin_memcpy(delta_buf, cols_dst, kl_bytes);
            uint32_t dc = kl_bytes;
            uint16_t* const d_expr = (uint16_t*)(delta_buf + dc);
            dc += row_count * (uint32_t)sizeof(uint16_t);
            uint16_t prev_expr = 0u;
            for (uint32_t row = 0u; row < row_count; ++row) {
                const uint16_t cur = (uint16_t)expression_indexes[row];
                d_expr[row] = row == 0u ? cur : (uint16_t)(cur - prev_expr);
                prev_expr = cur;
            }
            if (!no_readings) {
                uint16_t* const d_read = (uint16_t*)(delta_buf + dc);
                dc += row_count * (uint32_t)sizeof(uint16_t);
                uint16_t prev_read = 0u;
                for (uint32_t row = 0u; row < row_count; ++row) {
                    if (reading_equals[row] == 0u) {
                        const uint32_t cur = (uint32_t)(uint16_t)reading_indexes[row];
                        const uint32_t d = cur >= prev_read ? (cur - prev_read) : (65535u + cur - prev_read);
                        d_read[row] = (uint16_t)d;
                        prev_read = (uint16_t)cur;
                    } else {
                        d_read[row] = TERM_LOOKUP_U16_NULL;
                    }
                }
            }
            if (!use_uniform_sequence) {
                uint16_t* const d_seq = (uint16_t*)(delta_buf + dc);
                dc += row_count * (uint32_t)sizeof(uint16_t);
                uint16_t prev_seq = 0u;
                for (uint32_t row = 0u; row < row_count; ++row) {
                    const uint16_t cur = sequence_key_by_row[row];
                    d_seq[row] = row == 0u ? cur : (uint16_t)(cur - prev_seq);
                    prev_seq = cur;
                }
            }
            const uint32_t aligned_dc = align4(dc);
            memset(delta_buf + dc, 0, aligned_dc - dc);
            __builtin_memcpy(delta_buf + aligned_dc, sequence_keys, sequence_key_count * sizeof(int32_t));
            if (!skip_lz4_base_columns) {
                const uint32_t compressed_cols = term_lookup_lz4_compress(
                    delta_buf,
                    raw_cols_len,
                    cols_dst + 4u,
                    raw_cols_len - 5u
                );
                if (
                    compressed_cols > 0u &&
                    compressed_cols + 68u < raw_cols_len &&
                    (uint64_t)(compressed_cols + 4u) * 10u <= (uint64_t)raw_cols_len * 9u
                ) {
                    *(uint32_t*)cols_dst = compressed_cols;
                    const uint32_t aligned_comp_cols = align4(compressed_cols);
                    memset(cols_dst + 4u + compressed_cols, 0, aligned_comp_cols - compressed_cols);
                    v9_flags |= TERM_LOOKUP_V9_FLAG_LZ4_BASE_COLUMNS;
                    const uint32_t new_base_length = cols_start_in_base + 4u + aligned_comp_cols;
                    container_header[2] = new_base_length;
                    base_header[6] = v9_flags;
                    return (int32_t)(TERM_LOOKUP_CONTAINER_HEADER_BYTES + new_base_length);
                }
                // Compression did not save enough: restore keyLengths and sequenceKeys
                // that LZ4 may have overwritten in cols_dst.
                __builtin_memcpy(cols_dst, delta_buf, kl_bytes);
                memset(cols_dst + dc, 0, aligned_dc - dc);
                __builtin_memcpy(cols_dst + aligned_dc, sequence_keys, sequence_key_count * sizeof(int32_t));
            }
        }
        for (uint32_t row = 0u; row < row_count; ++row) {
            persisted_expression_keys[row] = (uint16_t)expression_indexes[row];
        }
        if (!no_readings) {
            for (uint32_t row = 0u; row < row_count; ++row) {
                persisted_reading_keys[row] = reading_equals[row] == 0u ?
                    (uint16_t)reading_indexes[row] : TERM_LOOKUP_U16_NULL;
            }
        }
        if (!use_uniform_sequence) {
            __builtin_memcpy(persisted_sequence_row_keys, sequence_key_by_row, row_count * sizeof(uint16_t));
        }
        return (int32_t)output_length;
    }

    uint8_t* derived = base + base_length;
    uint32_t* derived_header = (uint32_t*)derived;
    derived_header[0] = row_count;
    derived_header[1] = key_count;
    derived_header[2] = key_slot_count;
    derived_header[3] = sequence_hash_slot_count;
    derived_header[4] = reading_posting_count;
    derived_header[5] = sequence_key_count;
    derived_header[6] = sequence_posting_count;
    derived_header[7] = format_version;
    cursor = TERM_LOOKUP_DERIVED_HEADER_BYTES;
    uint16_t* key_heads = (uint16_t*)(derived + cursor);
    cursor += key_slot_count * (uint32_t)sizeof(uint16_t);
    uint16_t* key_next = (uint16_t*)(derived + cursor);
    cursor += key_count * (uint32_t)sizeof(uint16_t);
    uint16_t* expression_offsets = (uint16_t*)(derived + cursor);
    cursor += (key_count + 1u) * (uint32_t)sizeof(uint16_t);
    uint16_t* expression_rows = (uint16_t*)(derived + cursor);
    cursor += row_count * (uint32_t)sizeof(uint16_t);
    uint16_t* reading_offsets = (uint16_t*)0;
    uint16_t* reading_rows = (uint16_t*)0;
    if (!no_readings) {
        reading_offsets = (uint16_t*)(derived + cursor);
        cursor += (key_count + 1u) * (uint32_t)sizeof(uint16_t);
        reading_rows = (uint16_t*)(derived + cursor);
        cursor += reading_posting_count * (uint32_t)sizeof(uint16_t);
    }
    uint16_t* sequence_heads = (uint16_t*)0;
    uint16_t* sequence_next = (uint16_t*)0;
    uint16_t* sequence_offsets = (uint16_t*)0;
    uint16_t* sequence_rows = (uint16_t*)0;
    if (!use_uniform_sequence) {
        sequence_heads = (uint16_t*)(derived + cursor);
        cursor += sequence_hash_slot_count * (uint32_t)sizeof(uint16_t);
        sequence_next = (uint16_t*)(derived + cursor);
        cursor += sequence_key_count * (uint32_t)sizeof(uint16_t);
        sequence_offsets = (uint16_t*)(derived + cursor);
        cursor += (sequence_key_count + 1u) * (uint32_t)sizeof(uint16_t);
        sequence_rows = (uint16_t*)(derived + cursor);
        cursor += sequence_posting_count * (uint32_t)sizeof(uint16_t);
    }
    memset(derived + cursor, 0, derived_length - cursor);
    memset(key_heads, 0xff, key_slot_count * sizeof(uint16_t));
    memset(expression_offsets, 0, (key_count + 1u) * sizeof(uint16_t));
    if (!no_readings) {
        memset(reading_offsets, 0, (key_count + 1u) * sizeof(uint16_t));
    }
    for (uint32_t key = 0u; key < key_count; ++key) {
        term_lookup_insert_hash(key_heads, key_next, key, string_hashes[key], key_slot_count);
    }
    if (!use_uniform_sequence) {
        memset(sequence_heads, 0xff, sequence_hash_slot_count * sizeof(uint16_t));
        memset(sequence_offsets, 0, (sequence_key_count + 1u) * sizeof(uint16_t));
        for (uint32_t key = 0u; key < sequence_key_count; ++key) {
            term_lookup_insert_hash(
                sequence_heads,
                sequence_next,
                key,
                term_lookup_sequence_hash((uint32_t)sequence_keys[key]),
                sequence_hash_slot_count
            );
        }
        for (uint32_t row = 0u; row < row_count; ++row) {
            persisted_expression_keys[row] = (uint16_t)expression_indexes[row];
            const uint16_t sequence_key = sequence_key_by_row[row];
            persisted_sequence_row_keys[row] = sequence_key;
            ++expression_offsets[(uint32_t)persisted_expression_keys[row] + 1u];
            if (!no_readings) {
                const uint16_t read_key = reading_equals[row] == 0u ?
                    (uint16_t)reading_indexes[row] : TERM_LOOKUP_U16_NULL;
                persisted_reading_keys[row] = read_key;
                if (read_key != TERM_LOOKUP_U16_NULL) {
                    ++reading_offsets[(uint32_t)read_key + 1u];
                }
            }
            if (sequence_key != TERM_LOOKUP_U16_NULL) { ++sequence_offsets[(uint32_t)sequence_key + 1u]; }
        }
    } else if (no_readings) {
        for (uint32_t row = 0u; row < row_count; ++row) {
            const uint16_t expr_key = (uint16_t)expression_indexes[row];
            persisted_expression_keys[row] = expr_key;
            ++expression_offsets[(uint32_t)expr_key + 1u];
        }
    } else {
        for (uint32_t row = 0u; row < row_count; ++row) {
            const uint16_t expr_key = (uint16_t)expression_indexes[row];
            const uint16_t read_key = reading_equals[row] == 0u ?
                (uint16_t)reading_indexes[row] : TERM_LOOKUP_U16_NULL;
            persisted_expression_keys[row] = expr_key;
            persisted_reading_keys[row] = read_key;
            ++expression_offsets[(uint32_t)expr_key + 1u];
            if (read_key != TERM_LOOKUP_U16_NULL) {
                ++reading_offsets[(uint32_t)read_key + 1u];
            }
        }
    }
    // The validated row pass counted every independent reading. With none,
    // the offset table remains in its initialized, on-disk all-zero form.
    if (reading_posting_count == 0u) {
        for (uint32_t key = 1u; key <= key_count; ++key) {
            expression_offsets[key] = (uint16_t)(expression_offsets[key] + expression_offsets[key - 1u]);
        }
    } else {
        for (uint32_t key = 1u; key <= key_count; ++key) {
            expression_offsets[key] = (uint16_t)(expression_offsets[key] + expression_offsets[key - 1u]);
            reading_offsets[key] = (uint16_t)(reading_offsets[key] + reading_offsets[key - 1u]);
        }
    }
    if (!use_uniform_sequence) {
        for (uint32_t key = 1u; key <= sequence_key_count; ++key) {
            sequence_offsets[key] = (uint16_t)(sequence_offsets[key] + sequence_offsets[key - 1u]);
        }
        for (uint32_t row = row_count; row > 0u;) {
            --row;
            const uint32_t expression_key = persisted_expression_keys[row];
            expression_rows[--expression_offsets[expression_key + 1u]] = (uint16_t)row;
            if (!no_readings && persisted_reading_keys[row] != TERM_LOOKUP_U16_NULL) {
                const uint32_t reading_key = persisted_reading_keys[row];
                reading_rows[--reading_offsets[reading_key + 1u]] = (uint16_t)row;
            }
            const uint16_t sequence_key = sequence_key_by_row[row];
            if (sequence_key != TERM_LOOKUP_U16_NULL) {
                sequence_rows[sequence_offsets[sequence_key]++] = (uint16_t)row;
            }
        }
    } else if (no_readings) {
        for (uint32_t row = row_count; row > 0u;) {
            --row;
            const uint32_t expression_key = persisted_expression_keys[row];
            expression_rows[--expression_offsets[expression_key + 1u]] = (uint16_t)row;
        }
    } else {
        for (uint32_t row = row_count; row > 0u;) {
            --row;
            const uint32_t expression_key = persisted_expression_keys[row];
            expression_rows[--expression_offsets[expression_key + 1u]] = (uint16_t)row;
            const uint32_t reading_key = persisted_reading_keys[row];
            if (reading_key != TERM_LOOKUP_U16_NULL) {
                reading_rows[--reading_offsets[reading_key + 1u]] = (uint16_t)row;
            }
        }
    }
    if (reading_posting_count == 0u) {
        for (uint32_t key = 1u; key < key_count; ++key) {
            expression_offsets[key] = expression_offsets[key + 1u];
        }
    } else {
        for (uint32_t key = 1u; key < key_count; ++key) {
            expression_offsets[key] = expression_offsets[key + 1u];
            reading_offsets[key] = reading_offsets[key + 1u];
        }
    }
    expression_offsets[key_count] = (uint16_t)row_count;
    if (!no_readings) {
        reading_offsets[key_count] = (uint16_t)reading_posting_count;
    }
    if (!use_uniform_sequence) {
        for (uint32_t key = sequence_key_count; key > 0u; --key) {
            sequence_offsets[key] = sequence_offsets[key - 1u];
        }
        sequence_offsets[0] = 0u;
    }
    return (int32_t)output_length;
}

static inline int term_lookup_cmp_key_from(
    uint32_t a,
    uint32_t b,
    uint32_t start_off,
    const uint8_t* strings,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths
) {
    const uint32_t la = string_lengths[a];
    const uint32_t lb = string_lengths[b];
    const uint32_t min_len = la < lb ? la : lb;
    if (start_off < min_len) {
        const uint8_t* pa = strings + string_offsets[a] + start_off;
        const uint8_t* pb = strings + string_offsets[b] + start_off;
        const uint32_t rem = min_len - start_off;
        uint32_t i = 0u;
        while (i + 8u <= rem) {
            const uint64_t wa = load_u64_unaligned(pa + i);
            const uint64_t wb = load_u64_unaligned(pb + i);
            if (wa != wb) {
                return __builtin_bswap64(wa) < __builtin_bswap64(wb) ? -1 : 1;
            }
            i += 8u;
        }
        for (; i < rem; ++i) {
            if (pa[i] != pb[i]) {
                return (int)pa[i] - (int)pb[i];
            }
        }
    }
    if (la < lb) { return -1; }
    if (la > lb) { return 1; }
    return 0;
}

static void term_lookup_insertion_sort(
    uint16_t* order,
    uint32_t lo,
    uint32_t hi,
    uint32_t start_off,
    const uint8_t* strings,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths
) {
    for (uint32_t i = lo + 1u; i < hi; ++i) {
        const uint16_t key = order[i];
        uint32_t j = i;
        while (j > lo && term_lookup_cmp_key_from(key, order[j - 1u], start_off, strings, string_offsets, string_lengths) < 0) {
            order[j] = order[j - 1u];
            --j;
        }
        order[j] = key;
    }
}

static void term_lookup_sift_down(
    uint16_t* base,
    uint32_t root,
    uint32_t count,
    uint32_t start_off,
    const uint8_t* strings,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths
) {
    const uint16_t val = base[root];
    uint32_t idx = root;
    for (;;) {
        uint32_t child = idx * 2u + 1u;
        if (child >= count) { break; }
        if (
            child + 1u < count &&
            term_lookup_cmp_key_from(base[child], base[child + 1u], start_off, strings, string_offsets, string_lengths) < 0
        ) {
            ++child;
        }
        if (term_lookup_cmp_key_from(val, base[child], start_off, strings, string_offsets, string_lengths) >= 0) {
            break;
        }
        base[idx] = base[child];
        idx = child;
    }
    base[idx] = val;
}

static void term_lookup_heapsort(
    uint16_t* order,
    uint32_t lo,
    uint32_t hi,
    uint32_t start_off,
    const uint8_t* strings,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths
) {
    uint16_t* base = order + lo;
    const uint32_t count = hi - lo;
    for (uint32_t i = count / 2u; i > 0u;) {
        --i;
        term_lookup_sift_down(base, i, count, start_off, strings, string_offsets, string_lengths);
    }
    for (uint32_t end = count; end > 1u;) {
        --end;
        const uint16_t tmp = base[0];
        base[0] = base[end];
        base[end] = tmp;
        term_lookup_sift_down(base, 0u, end, start_off, strings, string_offsets, string_lengths);
    }
}

static void term_lookup_introsort(
    uint16_t* order,
    uint32_t lo,
    uint32_t hi,
    uint32_t start_off,
    uint32_t depth_limit,
    const uint8_t* strings,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths
) {
    while (hi - lo > 16u) {
        if (depth_limit == 0u) {
            term_lookup_heapsort(order, lo, hi, start_off, strings, string_offsets, string_lengths);
            return;
        }
        --depth_limit;
        const uint32_t mid = lo + ((hi - lo) >> 1u);
        const uint32_t last = hi - 1u;
        if (term_lookup_cmp_key_from(order[mid], order[lo], start_off, strings, string_offsets, string_lengths) < 0) {
            const uint16_t t = order[lo]; order[lo] = order[mid]; order[mid] = t;
        }
        if (term_lookup_cmp_key_from(order[last], order[lo], start_off, strings, string_offsets, string_lengths) < 0) {
            const uint16_t t = order[lo]; order[lo] = order[last]; order[last] = t;
        }
        if (term_lookup_cmp_key_from(order[last], order[mid], start_off, strings, string_offsets, string_lengths) < 0) {
            const uint16_t t = order[mid]; order[mid] = order[last]; order[last] = t;
        }
        const uint16_t pivot = order[mid];
        uint32_t i = lo;
        uint32_t j = hi;
        for (;;) {
            do { ++i; } while (i < hi && term_lookup_cmp_key_from(order[i], pivot, start_off, strings, string_offsets, string_lengths) < 0);
            do { --j; } while (j > lo && term_lookup_cmp_key_from(pivot, order[j], start_off, strings, string_offsets, string_lengths) < 0);
            if (i >= j) { break; }
            const uint16_t t = order[i];
            order[i] = order[j];
            order[j] = t;
        }
        const uint32_t split = j + 1u;
        if (split - lo < hi - split) {
            term_lookup_introsort(order, lo, split, start_off, depth_limit, strings, string_offsets, string_lengths);
            lo = split;
        } else {
            term_lookup_introsort(order, split, hi, start_off, depth_limit, strings, string_offsets, string_lengths);
            hi = split;
        }
    }
    if (hi - lo > 1u) {
        term_lookup_insertion_sort(order, lo, hi, start_off, strings, string_offsets, string_lengths);
    }
}

static inline uint64_t term_lookup_pack_prefix6(
    const uint8_t* strings,
    uint32_t strings_length,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths,
    uint32_t key_id,
    uint32_t offset
) {
    const uint32_t len = string_lengths[key_id];
    uint64_t p = 0ull;
    if (offset < len) {
        const uint32_t start = string_offsets[key_id] + offset;
        const uint8_t* s = strings + start;
        const uint32_t rem = len - offset;
        if (rem >= 6u) {
            if (start <= strings_length && strings_length - start >= 8u) {
                uint64_t w8;
                __builtin_memcpy(&w8, s, sizeof(w8));
                p = __builtin_bswap64(w8) >> 16u;
            } else {
                uint32_t w;
                uint16_t h;
                __builtin_memcpy(&w, s, sizeof(w));
                __builtin_memcpy(&h, s + 4u, sizeof(h));
                p = ((uint64_t)__builtin_bswap32(w) << 16u) | (uint64_t)__builtin_bswap16(h);
            }
        } else if (start <= strings_length && strings_length - start >= 8u) {
            uint64_t w8;
            __builtin_memcpy(&w8, s, sizeof(w8));
            const uint64_t mask = ~UINT64_C(0) << ((8u - rem) * 8u);
            p = (__builtin_bswap64(w8) & mask) >> 16u;
        } else {
            if (rem >= 1u) { p |= (uint64_t)s[0] << 40u; }
            if (rem >= 2u) { p |= (uint64_t)s[1] << 32u; }
            if (rem >= 3u) { p |= (uint64_t)s[2] << 24u; }
            if (rem >= 4u) { p |= (uint64_t)s[3] << 16u; }
            if (rem >= 5u) { p |= (uint64_t)s[4] << 8u; }
        }
    }
    return (p << 16u) | (uint64_t)key_id;
}

static void term_lookup_u64_insertion_sort(uint64_t* arr, uint32_t lo, uint32_t hi) {
    for (uint32_t i = lo + 1u; i < hi; ++i) {
        const uint64_t val = arr[i];
        uint32_t j = i;
        while (j > lo && val < arr[j - 1u]) {
            arr[j] = arr[j - 1u];
            --j;
        }
        arr[j] = val;
    }
}

static void term_lookup_u64_sift_down(uint64_t* base, uint32_t root, uint32_t count) {
    const uint64_t val = base[root];
    uint32_t idx = root;
    for (;;) {
        uint32_t child = idx * 2u + 1u;
        if (child >= count) { break; }
        if (child + 1u < count && base[child] < base[child + 1u]) {
            ++child;
        }
        if (val >= base[child]) { break; }
        base[idx] = base[child];
        idx = child;
    }
    base[idx] = val;
}

static void term_lookup_u64_heapsort(uint64_t* arr, uint32_t lo, uint32_t hi) {
    uint64_t* const base = arr + lo;
    const uint32_t count = hi - lo;
    for (uint32_t i = count / 2u; i > 0u;) {
        --i;
        term_lookup_u64_sift_down(base, i, count);
    }
    for (uint32_t end = count; end > 1u;) {
        --end;
        const uint64_t tmp = base[0];
        base[0] = base[end];
        base[end] = tmp;
        term_lookup_u64_sift_down(base, 0u, end);
    }
}

static void term_lookup_u64_introsort(uint64_t* arr, uint32_t lo, uint32_t hi, uint32_t depth_limit) {
    while (hi - lo > 16u) {
        if (depth_limit == 0u) {
            term_lookup_u64_heapsort(arr, lo, hi);
            return;
        }
        --depth_limit;
        const uint32_t mid = lo + ((hi - lo) >> 1u);
        const uint32_t last = hi - 1u;
        if (arr[mid] < arr[lo]) { const uint64_t t = arr[lo]; arr[lo] = arr[mid]; arr[mid] = t; }
        if (arr[last] < arr[lo]) { const uint64_t t = arr[lo]; arr[lo] = arr[last]; arr[last] = t; }
        if (arr[last] < arr[mid]) { const uint64_t t = arr[mid]; arr[mid] = arr[last]; arr[last] = t; }
        const uint64_t pivot = arr[mid];
        uint32_t i = lo;
        uint32_t j = hi;
        for (;;) {
            do { ++i; } while (i < hi && arr[i] < pivot);
            do { --j; } while (j > lo && pivot < arr[j]);
            if (i >= j) { break; }
            const uint64_t t = arr[i];
            arr[i] = arr[j];
            arr[j] = t;
        }
        const uint32_t split = j + 1u;
        if (split - lo < hi - split) {
            term_lookup_u64_introsort(arr, lo, split, depth_limit);
            lo = split;
        } else {
            term_lookup_u64_introsort(arr, split, hi, depth_limit);
            hi = split;
        }
    }
    if (hi - lo > 1u) {
        term_lookup_u64_insertion_sort(arr, lo, hi);
    }
}

static void term_lookup_u64_radix_sort(uint64_t* arr, uint32_t lo, uint32_t hi, uint32_t shift, uint64_t* scratch, uint32_t scratch_cap) {
    const uint32_t len = hi - lo;
    if (len <= 16u) {
        if (len > 1u) { term_lookup_u64_insertion_sort(arr, lo, hi); }
        return;
    }
    if (len < 128u || shift < 16u) {
        uint32_t depth = 0u;
        for (uint32_t n = len; n > 1u; n >>= 1u) { ++depth; }
        term_lookup_u64_introsort(arr, lo, hi, depth * 2u + 2u);
        return;
    }
    uint32_t counts[256];
    memset(counts, 0, sizeof(counts));
    uint32_t min_b = 255u;
    uint32_t max_b = 0u;
    for (uint32_t i = lo; i < hi; ++i) {
        const uint32_t b = (uint32_t)((arr[i] >> shift) & 0xffu);
        ++counts[b];
        if (b < min_b) { min_b = b; }
        if (b > max_b) { max_b = b; }
    }
    if (min_b != max_b) {
        if (scratch != 0 && scratch_cap >= len) {
            uint32_t dst_pos[256];
            uint32_t out_pos = 0u;
            for (uint32_t b = min_b; b <= max_b; ++b) {
                dst_pos[b] = out_pos;
                out_pos += counts[b];
            }
            for (uint32_t i = lo; i < hi; ++i) {
                const uint64_t v = arr[i];
                scratch[dst_pos[(uint32_t)((v >> shift) & 0xffu)]++] = v;
            }
            if (shift > 16u) {
                uint32_t start = lo;
                for (uint32_t b = min_b; b <= max_b; ++b) {
                    const uint32_t c = counts[b];
                    if (c >= 128u) {
                        const uint32_t s_lo = start - lo;
                        uint32_t sub_counts[256] = {0};
                        const uint32_t next_shift = shift - 8u;
                        uint32_t smin = 255u;
                        uint32_t smax = 0u;
                        for (uint32_t i = s_lo; i < s_lo + c; ++i) {
                            const uint32_t sb = (uint32_t)((scratch[i] >> next_shift) & 0xffu);
                            ++sub_counts[sb];
                            if (sb < smin) { smin = sb; }
                            if (sb > smax) { smax = sb; }
                        }
                        if (smin != smax) {
                            uint32_t sub_pos[256];
                            uint32_t sp = start;
                            for (uint32_t sb = smin; sb <= smax; ++sb) {
                                sub_pos[sb] = sp;
                                sp += sub_counts[sb];
                            }
                            for (uint32_t i = s_lo; i < s_lo + c; ++i) {
                                const uint64_t v = scratch[i];
                                arr[sub_pos[(uint32_t)((v >> next_shift) & 0xffu)]++] = v;
                            }
                        } else {
                            __builtin_memcpy(arr + start, scratch + s_lo, (unsigned long)c * sizeof(uint64_t));
                        }
                        uint32_t sub_start = start;
                        for (uint32_t sb = smin; sb <= smax; ++sb) {
                            const uint32_t sc = sub_counts[sb];
                            if (sc > 1u) {
                                if (sc <= 16u) {
                                    term_lookup_u64_insertion_sort(arr, sub_start, sub_start + sc);
                                } else if (next_shift > 16u && sc >= 128u) {
                                    term_lookup_u64_radix_sort(arr, sub_start, sub_start + sc, next_shift - 8u, scratch + (sub_start - lo), sc);
                                } else {
                                    uint32_t depth = 0u;
                                    for (uint32_t n = sc; n > 1u; n >>= 1u) { ++depth; }
                                    term_lookup_u64_introsort(arr, sub_start, sub_start + sc, depth * 2u + 2u);
                                }
                            }
                            sub_start += sc;
                        }
                    } else if (c > 0u) {
                        __builtin_memcpy(arr + start, scratch + (start - lo), (unsigned long)c * sizeof(uint64_t));
                        if (c > 1u) {
                            if (c <= 16u) {
                                term_lookup_u64_insertion_sort(arr, start, start + c);
                            } else {
                                uint32_t depth = 0u;
                                for (uint32_t n = c; n > 1u; n >>= 1u) { ++depth; }
                                term_lookup_u64_introsort(arr, start, start + c, depth * 2u + 2u);
                            }
                        }
                    }
                    start += c;
                }
                return;
            }
            __builtin_memcpy(arr + lo, scratch, (unsigned long)len * sizeof(uint64_t));
        } else {
            uint32_t next[256];
            uint32_t ends[256];
            uint32_t pos = lo;
            for (uint32_t b = min_b; b <= max_b; ++b) {
                next[b] = pos;
                pos += counts[b];
                ends[b] = pos;
            }
            for (uint32_t b = min_b; b <= max_b; ++b) {
                while (next[b] < ends[b]) {
                    uint64_t val = arr[next[b]];
                    uint32_t dst_b = (uint32_t)((val >> shift) & 0xffu);
                    while (dst_b != b) {
                        const uint32_t dpos = next[dst_b]++;
                        const uint64_t tmp = arr[dpos];
                        arr[dpos] = val;
                        val = tmp;
                        dst_b = (uint32_t)((val >> shift) & 0xffu);
                    }
                    arr[next[b]++] = val;
                }
            }
        }
    }
    uint32_t start = lo;
    for (uint32_t b = min_b; b <= max_b; ++b) {
        const uint32_t c = counts[b];
        if (c > 1u) {
            if (c <= 16u) {
                term_lookup_u64_insertion_sort(arr, start, start + c);
            } else if (shift > 16u && c >= 128u) {
                term_lookup_u64_radix_sort(arr, start, start + c, shift - 8u, scratch, scratch_cap);
            } else {
                uint32_t depth = 0u;
                for (uint32_t n = c; n > 1u; n >>= 1u) { ++depth; }
                term_lookup_u64_introsort(arr, start, start + c, depth * 2u + 2u);
            }
        }
        start += c;
    }
}

static void term_lookup_sort_packed_range(
    uint64_t* packed,
    uint16_t* order,
    uint32_t lo,
    uint32_t hi,
    uint32_t offset,
    uint32_t start_shift,
    uint64_t prefix_diff,
    const uint8_t* strings,
    uint32_t strings_length,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths,
    uint64_t* scratch,
    uint32_t scratch_cap
) {
    const uint32_t len = hi - lo;
    if (len <= 1u) {
        if (len == 1u) { order[lo] = (uint16_t)(packed[lo] & 0xffffu); }
        return;
    }
    if (prefix_diff != 0ull) {
        if (len <= 16u) {
            term_lookup_u64_insertion_sort(packed, lo, hi);
        } else if (len >= 256u) {
            term_lookup_u64_radix_sort(packed, lo, hi, start_shift, scratch, scratch_cap);
        } else {
            uint32_t depth = 0u;
            for (uint32_t n = len; n > 1u; n >>= 1u) { ++depth; }
            term_lookup_u64_introsort(packed, lo, hi, depth * 2u + 2u);
        }
    }

    uint32_t i = lo;
    while (i < hi) {
        const uint64_t prefix = packed[i] >> 16u;
        uint32_t j = i + 1u;
        while (j < hi && (packed[j] >> 16u) == prefix) { ++j; }
        const uint32_t run_len = j - i;
        if (run_len == 1u) {
            order[i] = (uint16_t)(packed[i] & 0xffffu);
        } else {
            const int has_zero = (((prefix - 0x010101010101ull) & ~prefix & 0x808080808080ull) != 0ull);
            const uint32_t next_offset = has_zero ? offset : (offset + 6u);
            if (!has_zero && run_len >= 4u && next_offset < 96u) {
                const uint32_t first_id = (uint32_t)(packed[i] & 0xffffu);
                const uint64_t first_p = term_lookup_pack_prefix6(strings, strings_length, string_offsets, string_lengths, first_id, next_offset);
                packed[i] = first_p;
                uint64_t sub_diff = 0ull;
                for (uint32_t k = i + 1u; k < j; ++k) {
                    const uint32_t key_id = (uint32_t)(packed[k] & 0xffffu);
                    const uint64_t pk = term_lookup_pack_prefix6(strings, strings_length, string_offsets, string_lengths, key_id, next_offset);
                    packed[k] = pk;
                    sub_diff |= pk ^ first_p;
                }
                const uint64_t pdiff = sub_diff >> 16u;
                const uint32_t sub_shift = pdiff == 0ull ? 56u : (56u - ((((uint32_t)__builtin_clzll(pdiff) - 16u) >> 3u) * 8u));
                term_lookup_sort_packed_range(packed, order, i, j, next_offset, sub_shift, pdiff, strings, strings_length, string_offsets, string_lengths, scratch, scratch_cap);
            } else {
                for (uint32_t k = i; k < j; ++k) {
                    order[k] = (uint16_t)(packed[k] & 0xffffu);
                }
                if (run_len <= 16u) {
                    term_lookup_insertion_sort(order, i, j, next_offset, strings, string_offsets, string_lengths);
                } else {
                    uint32_t rd = 0u;
                    for (uint32_t n = run_len; n > 1u; n >>= 1u) { ++rd; }
                    term_lookup_introsort(order, i, j, next_offset, rd * 2u + 2u, strings, string_offsets, string_lengths);
                }
            }
        }
        i = j;
    }
}

/*
 * The initial packed keys are already in ascending ID order. Four stable
 * 12-bit passes sort the 48-bit prefix and preserve the low 16-bit ID tie
 * break. Even pass count puts the result back in packed. Equal prefixes
 * still need the full string comparison in term_lookup_sort_packed_range.
 */
static void term_lookup_sort_prefixes(uint64_t* packed, uint64_t* scratch, uint32_t key_count) {
    // The caller rejects key_count >= 0xffff, so all bucket counts and
    // cumulative offsets fit in 16 bits. Keep the 32 KiB scratch off the
    // stack. Each parser worker owns its instance and this sort cannot yield.
    static uint16_t positions[4][4096];
    __builtin_memset(positions, 0, sizeof(positions));
    for (uint32_t i = 0u; i < key_count; ++i) {
        const uint64_t v = packed[i];
        for (uint32_t pass = 0u; pass < 4u; ++pass) {
            ++positions[pass][(v >> (16u + 12u * pass)) & 4095u];
        }
    }
    for (uint32_t pass = 0u; pass < 4u; ++pass) {
        uint32_t pos = 0u;
        for (uint32_t b = 0u; b < 4096u; ++b) {
            const uint32_t count = positions[pass][b];
            positions[pass][b] = pos;
            pos += count;
        }
        const uint64_t* src = (pass & 1u) ? scratch : packed;
        uint64_t* dst = (pass & 1u) ? packed : scratch;
        const uint32_t shift = 16u + 12u * pass;
        for (uint32_t i = 0u; i < key_count; ++i) {
            const uint64_t v = src[i];
            dst[positions[pass][(v >> shift) & 4095u]++] = v;
        }
    }
}

static void term_lookup_sort_keys(
    uint16_t* order,
    uint64_t* packed,
    uint32_t key_count,
    const uint8_t* strings,
    uint32_t strings_length,
    const uint32_t* string_offsets,
    const uint16_t* string_lengths,
    uint64_t* scratch,
    uint32_t scratch_cap
) {
    if (key_count == 0u) { return; }
    const uint64_t first_p = term_lookup_pack_prefix6(strings, strings_length, string_offsets, string_lengths, 0u, 0u);
    packed[0] = first_p;
    uint64_t diff_or = 0ull;
    for (uint32_t k = 1u; k < key_count; ++k) {
        const uint64_t pk = term_lookup_pack_prefix6(strings, strings_length, string_offsets, string_lengths, k, 0u);
        packed[k] = pk;
        diff_or |= pk ^ first_p;
    }
    uint64_t pdiff = diff_or >> 16u;
    if (pdiff != 0ull && key_count >= 4096u && scratch_cap >= key_count) {
        term_lookup_sort_prefixes(packed, scratch, key_count);
        pdiff = 0ull;
    }
    const uint32_t start_shift = pdiff == 0ull ? 56u : (56u - ((((uint32_t)__builtin_clzll(pdiff) - 16u) >> 3u) * 8u));
    term_lookup_sort_packed_range(packed, order, 0u, key_count, 0u, start_shift, pdiff, strings, strings_length, string_offsets, string_lengths, scratch, scratch_cap);
}

/**
 * Sorts lookup keys in strict unsigned-byte order, partitions them into
 * self-contained front-coded buckets of ~bucket_target_bytes raw bytes, and
 * writes remapped delta-encoded base columns (omitting keyLengths) into
 * output_ptr so the caller can Zstd-compress each bucket and the columns.
 */
__attribute__((visibility("default")))
int32_t prepare_sorted_fc_term_lookup_keys(
    uint32_t strings_ptr,
    uint32_t strings_length,
    uint32_t string_lengths_ptr,
    uint32_t string_offsets_ptr,
    uint32_t key_count,
    uint32_t expression_indexes_ptr,
    uint32_t reading_indexes_ptr,
    uint32_t reading_equals_ptr,
    uint32_t sequences_ptr,
    uint32_t row_count,
    uint32_t bucket_target_bytes,
    uint32_t output_ptr,
    uint32_t output_capacity,
    uint32_t sequence_keys_scratch_ptr,
    uint32_t sequence_key_by_row_scratch_ptr,
    uint32_t sequence_slots_scratch_ptr,
    uint32_t sequence_slots_count
) {
    if (
        strings_ptr == 0u || string_lengths_ptr == 0u || string_offsets_ptr == 0u ||
        expression_indexes_ptr == 0u || reading_indexes_ptr == 0u ||
        reading_equals_ptr == 0u || sequences_ptr == 0u || output_ptr == 0u ||
        sequence_keys_scratch_ptr == 0u || sequence_key_by_row_scratch_ptr == 0u ||
        sequence_slots_scratch_ptr == 0u ||
        row_count < TERM_LOOKUP_MIN_V9_OMIT_DERIVED_ROWS || row_count >= TERM_LOOKUP_U16_NULL ||
        key_count < 64u || key_count >= TERM_LOOKUP_U16_NULL ||
        strings_length < TERM_LOOKUP_MIN_V9_LZ4_KEY_BYTES ||
        bucket_target_bytes < 1024u || bucket_target_bytes > 524288u ||
        sequence_slots_count < row_count ||
        (sequence_slots_count & (sequence_slots_count - 1u)) != 0u
    ) {
        return -1;
    }
    const uint8_t* strings = (const uint8_t*)(uintptr_t)strings_ptr;
    const uint16_t* string_lengths = (const uint16_t*)(uintptr_t)string_lengths_ptr;
    const uint32_t* string_offsets = (const uint32_t*)(uintptr_t)string_offsets_ptr;
    const uint32_t* expression_indexes = (const uint32_t*)(uintptr_t)expression_indexes_ptr;
    const uint32_t* reading_indexes = (const uint32_t*)(uintptr_t)reading_indexes_ptr;
    const uint8_t* reading_equals = (const uint8_t*)(uintptr_t)reading_equals_ptr;
    const int32_t* sequences = (const int32_t*)(uintptr_t)sequences_ptr;
    int32_t* sequence_keys = (int32_t*)(uintptr_t)sequence_keys_scratch_ptr;
    uint16_t* sequence_key_by_row = (uint16_t*)(uintptr_t)sequence_key_by_row_scratch_ptr;
    uint16_t* sequence_slots = (uint16_t*)(uintptr_t)sequence_slots_scratch_ptr;
    const uint32_t sequence_slot_mask = sequence_slots_count - 1u;

    uint32_t sequence_key_count = 0u;
    uint32_t sequence_posting_count = 0u;
    uint32_t reading_posting_count = 0u;
    int32_t last_valid_sequence = -1;
    uint32_t last_valid_sequence_key = 0u;
    int sequence_slots_ready = 0;

    for (uint32_t row = 0u; row < row_count; ++row) {
        const uint32_t expression_key = expression_indexes[row];
        const uint32_t reading_key = reading_indexes[row];
        if (
            expression_key >= key_count ||
            reading_equals[row] > 1u ||
            (reading_equals[row] == 0u && reading_key >= key_count)
        ) {
            return -2;
        }
        if (reading_equals[row] == 0u) { ++reading_posting_count; }
        const int32_t sequence = sequences[row];
        if (sequence < 0) {
            sequence_key_by_row[row] = TERM_LOOKUP_U16_NULL;
            continue;
        }
        uint32_t key = 0u;
        if (sequence == last_valid_sequence) {
            key = last_valid_sequence_key;
        } else {
            if (!sequence_slots_ready && sequence > last_valid_sequence) {
                if (sequence_key_count >= TERM_LOOKUP_U16_NULL) { return -3; }
                key = sequence_key_count++;
                sequence_keys[key] = sequence;
            } else {
                if (!sequence_slots_ready) {
                    memset(sequence_slots, 0, sequence_slots_count * sizeof(uint16_t));
                    for (uint32_t prior_key = 0u; prior_key < sequence_key_count; ++prior_key) {
                        uint32_t slot = term_lookup_sequence_hash((uint32_t)sequence_keys[prior_key]) & sequence_slot_mask;
                        while (sequence_slots[slot] != 0u) { slot = (slot + 1u) & sequence_slot_mask; }
                        sequence_slots[slot] = (uint16_t)(prior_key + 1u);
                    }
                    sequence_slots_ready = 1;
                }
                uint32_t slot = term_lookup_sequence_hash((uint32_t)sequence) & sequence_slot_mask;
                for (;;) {
                    const uint16_t entry = sequence_slots[slot];
                    if (entry == 0u) {
                        if (sequence_key_count >= TERM_LOOKUP_U16_NULL) { return -3; }
                        key = sequence_key_count++;
                        sequence_keys[key] = sequence;
                        sequence_slots[slot] = (uint16_t)(key + 1u);
                        break;
                    }
                    key = (uint32_t)entry - 1u;
                    if (sequence_keys[key] == sequence) { break; }
                    slot = (slot + 1u) & sequence_slot_mask;
                }
            }
            last_valid_sequence = sequence;
            last_valid_sequence_key = key;
        }
        sequence_key_by_row[row] = (uint16_t)key;
        ++sequence_posting_count;
    }

    uint32_t expected_start = 0u;
    uint32_t max_key_length = 0u;
    for (uint32_t key = 0u; key < key_count; ++key) {
        const uint32_t start = string_offsets[key];
        const uint32_t length = string_lengths[key];
        if (start != expected_start || length == 0u || length >= TERM_LOOKUP_U16_NULL) {
            return -5;
        }
        if (start > strings_length || length > strings_length - start) { return -5; }
        if (length > max_key_length) { max_key_length = length; }
        expected_start = start + length;
    }
    if (expected_start != strings_length) { return -5; }

    uint32_t v9_flags = TERM_LOOKUP_V9_FLAG_OMIT_DERIVED;
    if (sequence_key_count == 0u || (sequence_key_count == 1u && sequence_posting_count == row_count)) {
        v9_flags |= TERM_LOOKUP_V9_FLAG_UNIFORM_SEQUENCE;
    }
    if (reading_posting_count == 0u) {
        v9_flags |= TERM_LOOKUP_V9_FLAG_NO_READINGS;
    }
    if (max_key_length <= 255u) {
        v9_flags |= TERM_LOOKUP_V9_FLAG_U8_KEY_LENGTHS;
    }
    const int use_uniform_sequence = (v9_flags & TERM_LOOKUP_V9_FLAG_UNIFORM_SEQUENCE) != 0u;
    const int no_readings = (v9_flags & TERM_LOOKUP_V9_FLAG_NO_READINGS) != 0u;

    const uint32_t base_row_columns = 1u + (no_readings ? 0u : 1u) + (use_uniform_sequence ? 0u : 1u);
    const uint32_t delta_cols_len = align4(row_count * base_row_columns * (uint32_t)sizeof(uint16_t)) +
        sequence_key_count * (uint32_t)sizeof(int32_t);
    if (delta_cols_len < TERM_LOOKUP_MIN_V9_LZ4_COLUMNS_BYTES) {
        return -1;
    }

    uint32_t max_buckets = (2u * (strings_length / bucket_target_bytes)) + 4u;
    if (max_buckets > key_count) { max_buckets = key_count; }
    if (max_buckets > 4096u) { max_buckets = 4096u; }

    const uint32_t order_bytes = align4(key_count * (uint32_t)sizeof(uint16_t));
    const uint32_t packed_bytes = key_count * (uint32_t)sizeof(uint64_t);
    const uint32_t temp_bytes = packed_bytes + order_bytes + 8u;
    if (output_capacity <= 64u + temp_bytes) { return -4; }
    const uint32_t write_limit = (output_capacity - temp_bytes) & ~3u;
    uint8_t* const output = (uint8_t*)(uintptr_t)output_ptr;
    const uintptr_t packed_addr = ((uintptr_t)(output + write_limit) + (uintptr_t)7u) & ~(uintptr_t)7u;
    uint64_t* const packed = (uint64_t*)packed_addr;
    uint16_t* const order = (uint16_t*)(packed + key_count);

    const uintptr_t sort_scratch_addr = ((uintptr_t)(output + 64u) + (uintptr_t)7u) & ~(uintptr_t)7u;
    uint64_t* const sort_scratch = (sort_scratch_addr < (uintptr_t)(output + write_limit)) ? (uint64_t*)sort_scratch_addr : 0;
    const uint32_t sort_scratch_cap = sort_scratch != 0 ?
        (uint32_t)(((uintptr_t)(output + write_limit) - sort_scratch_addr) / sizeof(uint64_t)) :
        0u;
    term_lookup_sort_keys(order, packed, key_count, strings, strings_length, string_offsets, string_lengths, sort_scratch, sort_scratch_cap);
    uint16_t* const remap = (uint16_t*)packed;
    for (uint32_t i = 0u; i < key_count; ++i) {
        remap[order[i]] = (uint16_t)i;
    }

    // Reserve aligned metadata tables right after the 64-byte info header.
    uint32_t cursor = 64u;
    const uint32_t bucket_first_key_ids_off = cursor;
    cursor += align4((max_buckets + 1u) * (uint32_t)sizeof(uint16_t));
    const uint32_t bucket_raw_offsets_off = cursor;
    cursor += (max_buckets + 1u) * (uint32_t)sizeof(uint32_t);
    const uint32_t bucket_first_key_byte_offsets_off = cursor;
    cursor += (max_buckets + 1u) * (uint32_t)sizeof(uint32_t);
    const uint32_t fc_bytes_off = cursor;
    if (fc_bytes_off >= write_limit) { return -4; }

    uint16_t* const bucket_first_key_ids = (uint16_t*)(output + bucket_first_key_ids_off);
    uint32_t* const bucket_raw_offsets = (uint32_t*)(output + bucket_raw_offsets_off);
    uint32_t* const bucket_first_key_byte_offsets = (uint32_t*)(output + bucket_first_key_byte_offsets_off);

    uint32_t bucket_count = 0u;
    uint32_t cur_bucket_fc_bytes = 0u;
    uint32_t fc_pos = 0u;
    const uint32_t fc_capacity = write_limit - fc_bytes_off;
    uint8_t* const fc_out = output + fc_bytes_off;
    const uint8_t* prev_ptr = (const uint8_t*)0;
    uint32_t prev_len = 0u;

    for (uint32_t i = 0u; i < key_count; ++i) {
        const uint32_t old_k = order[i];
        const uint8_t* cur_ptr = strings + string_offsets[old_k];
        const uint32_t cur_len = string_lengths[old_k];
        uint32_t diff = 0u;
        if (i > 0u) {
            const uint32_t min_len = prev_len < cur_len ? prev_len : cur_len;
            // Adjacent keys share one validated slab. Read full words within
            // that slab and cap the match at the end of the shorter key.
            const uint8_t* const last_word = strings + strings_length - 8u;
            while (prev_ptr + diff <= last_word && cur_ptr + diff <= last_word) {
                uint64_t a, b;
                __builtin_memcpy(&a, prev_ptr + diff, 8u);
                __builtin_memcpy(&b, cur_ptr + diff, 8u);
                const uint64_t x = a ^ b;
                if (x != 0ull || diff + 8u >= min_len) {
                    diff += x == 0ull ? 8u : (uint32_t)(__builtin_ctzll(x) >> 3u);
                    if (diff > min_len) { diff = min_len; }
                    break;
                }
                diff += 8u;
            }
            while (diff < min_len && prev_ptr[diff] == cur_ptr[diff]) { ++diff; }
            if (diff == min_len) {
                if (cur_len <= prev_len) { return -6; }
            } else if (cur_ptr[diff] <= prev_ptr[diff]) {
                return -6;
            }
        }
        int start_new_bucket = (i == 0u);
        if (!start_new_bucket && cur_bucket_fc_bytes > 0u && bucket_count < max_buckets) {
            const uint32_t prospective_shared = diff > 255u ? 255u : diff;
            const uint32_t prospective_suffix = cur_len - prospective_shared;
            const uint32_t prospective_varint = prospective_suffix < 128u ? 1u : (prospective_suffix < 16384u ? 2u : 3u);
            const uint32_t prospective_entry_bytes = 1u + prospective_varint + prospective_suffix;
            if (
                cur_bucket_fc_bytes + prospective_entry_bytes > bucket_target_bytes ||
                cur_bucket_fc_bytes + prospective_entry_bytes > 524288u
            ) {
                start_new_bucket = 1;
            }
        }
        uint32_t shared = 0u;
        if (start_new_bucket) {
            bucket_first_key_ids[bucket_count] = (uint16_t)i;
            bucket_raw_offsets[bucket_count] = fc_pos;
            ++bucket_count;
            cur_bucket_fc_bytes = 0u;
        } else {
            shared = diff > 255u ? 255u : diff;
        }
        const uint32_t suffix_len = cur_len - shared;
        const uint32_t varint_bytes = suffix_len < 128u ? 1u : (suffix_len < 16384u ? 2u : 3u);
        const uint32_t entry_bytes = 1u + varint_bytes + suffix_len;
        if (entry_bytes > fc_capacity - fc_pos || cur_bucket_fc_bytes + entry_bytes > 524288u) {
            return -4;
        }
        fc_out[fc_pos++] = (uint8_t)shared;
        uint32_t rem = suffix_len;
        while (rem >= 128u) {
            fc_out[fc_pos++] = (uint8_t)((rem & 127u) | 128u);
            rem >>= 7u;
        }
        fc_out[fc_pos++] = (uint8_t)rem;
        // Only the logical suffix advances the cursor. The next entry
        // overwrites any extra bytes in the bounded output scratch.
        const uint8_t* const suffix = cur_ptr + shared;
        if (suffix_len <= 8u && suffix <= strings + strings_length - 8u && fc_capacity - fc_pos >= 8u) {
            __builtin_memcpy(fc_out + fc_pos, suffix, 8u);
        } else {
            copy_term_span(fc_out + fc_pos, suffix, suffix_len);
        }
        fc_pos += suffix_len;
        cur_bucket_fc_bytes += entry_bytes;
        prev_ptr = cur_ptr;
        prev_len = cur_len;
    }
    bucket_first_key_ids[bucket_count] = (uint16_t)key_count;
    bucket_raw_offsets[bucket_count] = fc_pos;

    cursor = align4(fc_bytes_off + fc_pos);
    const uint32_t first_keys_bytes_off = cursor;
    uint32_t fk_pos = 0u;
    for (uint32_t b = 0u; b < bucket_count; ++b) {
        const uint32_t old_k = order[bucket_first_key_ids[b]];
        const uint32_t len = string_lengths[old_k];
        if (len > write_limit - (first_keys_bytes_off + fk_pos)) { return -4; }
        bucket_first_key_byte_offsets[b] = fk_pos;
        __builtin_memcpy(output + first_keys_bytes_off + fk_pos, strings + string_offsets[old_k], len);
        fk_pos += len;
    }
    bucket_first_key_byte_offsets[bucket_count] = fk_pos;

    cursor = align4(first_keys_bytes_off + fk_pos);
    const uint32_t delta_cols_off = cursor;
    if (delta_cols_len > write_limit - delta_cols_off) { return -4; }
    uint8_t* const delta_buf = output + delta_cols_off;
    uint32_t dc = 0u;
    uint16_t* const d_expr = (uint16_t*)(delta_buf + dc);
    dc += row_count * (uint32_t)sizeof(uint16_t);
    uint16_t prev_expr = 0u;
    for (uint32_t row = 0u; row < row_count; ++row) {
        const uint16_t cur = remap[expression_indexes[row]];
        d_expr[row] = row == 0u ? cur : (uint16_t)(cur - prev_expr);
        prev_expr = cur;
    }
    if (!no_readings) {
        uint16_t* const d_read = (uint16_t*)(delta_buf + dc);
        dc += row_count * (uint32_t)sizeof(uint16_t);
        uint16_t prev_read = 0u;
        for (uint32_t row = 0u; row < row_count; ++row) {
            if (reading_equals[row] == 0u) {
                const uint32_t cur = (uint32_t)remap[reading_indexes[row]];
                const uint32_t d = cur >= prev_read ? (cur - prev_read) : (65535u + cur - prev_read);
                d_read[row] = (uint16_t)d;
                prev_read = (uint16_t)cur;
            } else {
                d_read[row] = TERM_LOOKUP_U16_NULL;
            }
        }
    }
    if (!use_uniform_sequence) {
        uint16_t* const d_seq = (uint16_t*)(delta_buf + dc);
        dc += row_count * (uint32_t)sizeof(uint16_t);
        uint16_t prev_seq = 0u;
        for (uint32_t row = 0u; row < row_count; ++row) {
            const uint16_t cur = sequence_key_by_row[row];
            d_seq[row] = row == 0u ? cur : (uint16_t)(cur - prev_seq);
            prev_seq = cur;
        }
    }
    const uint32_t aligned_dc = align4(dc);
    memset(delta_buf + dc, 0, aligned_dc - dc);
    if (!use_uniform_sequence && sequence_key_count >= 2u) {
        v9_flags |= TERM_LOOKUP_V9_FLAG_DELTA_SEQUENCE_KEYS;
        int32_t* const d_seq_keys = (int32_t*)(delta_buf + aligned_dc);
        d_seq_keys[0] = sequence_keys[0];
        for (uint32_t sk = 1u; sk < sequence_key_count; ++sk) {
            d_seq_keys[sk] = (int32_t)((uint32_t)sequence_keys[sk] - (uint32_t)sequence_keys[sk - 1u]);
        }
    } else {
        __builtin_memcpy(delta_buf + aligned_dc, sequence_keys, sequence_key_count * sizeof(int32_t));
    }

    uint32_t* const info = (uint32_t*)output;
    info[0] = v9_flags;
    info[1] = sequence_key_count;
    info[2] = reading_posting_count;
    info[3] = bucket_count;
    info[4] = bucket_first_key_ids_off;
    info[5] = bucket_first_key_byte_offsets_off;
    info[6] = bucket_raw_offsets_off;
    info[7] = first_keys_bytes_off;
    info[8] = fk_pos;
    info[9] = fc_bytes_off;
    info[10] = fc_pos;
    info[11] = delta_cols_off;
    info[12] = delta_cols_len;
    info[13] = 0u;
    info[14] = 0u;
    info[15] = 0u;
    return 1;
}

/**
 * Stably sorts rows in a uniform-sequence, no-reading fused chunk by sorted
 * expression key (preserving original relative order for identical expressions)
 * and renumbers content unique indexes monotonically in sorted row order.
 * Returns 1 if sorted, 0 if ineligible or scratch insufficient (no mutation),
 * -1 on invalid input.
 */
__attribute__((visibility("default"), noinline))
int32_t sort_fused_chunk_rows_by_expression(
    uint32_t strings_ptr,
    uint32_t strings_length,
    uint32_t string_lengths_ptr,
    uint32_t string_offsets_ptr,
    uint32_t key_count,
    uint32_t expression_indexes_ptr,
    uint32_t reading_indexes_ptr,
    uint32_t reading_equals_ptr,
    uint32_t sequences_ptr,
    uint32_t scores_ptr,
    uint32_t content_metas_ptr,
    uint32_t content_unique_indexes_ptr,
    uint32_t unique_row_indexes_ptr,
    uint32_t unique_count,
    uint32_t row_count,
    uint32_t scratch_ptr,
    uint32_t scratch_capacity
) {
    if (
        strings_ptr == 0u || string_lengths_ptr == 0u || string_offsets_ptr == 0u ||
        expression_indexes_ptr == 0u || reading_indexes_ptr == 0u ||
        reading_equals_ptr == 0u || sequences_ptr == 0u || scores_ptr == 0u ||
        content_metas_ptr == 0u || content_unique_indexes_ptr == 0u ||
        unique_row_indexes_ptr == 0u || scratch_ptr == 0u ||
        row_count < 512u || row_count >= TERM_LOOKUP_U16_NULL ||
        key_count < 64u || key_count >= TERM_LOOKUP_U16_NULL ||
        unique_count == 0u || unique_count > row_count
    ) {
        return 0;
    }
    const uint8_t* const strings = (const uint8_t*)(uintptr_t)strings_ptr;
    const uint16_t* const string_lengths = (const uint16_t*)(uintptr_t)string_lengths_ptr;
    const uint32_t* const string_offsets = (const uint32_t*)(uintptr_t)string_offsets_ptr;
    uint32_t* const expression_indexes = (uint32_t*)(uintptr_t)expression_indexes_ptr;
    uint32_t* const reading_indexes = (uint32_t*)(uintptr_t)reading_indexes_ptr;
    const uint8_t* const reading_equals = (const uint8_t*)(uintptr_t)reading_equals_ptr;
    const int32_t* const sequences = (const int32_t*)(uintptr_t)sequences_ptr;
    int32_t* const scores = (int32_t*)(uintptr_t)scores_ptr;
    uint32_t* const content_metas = (uint32_t*)(uintptr_t)content_metas_ptr;
    uint32_t* const content_unique_indexes = (uint32_t*)(uintptr_t)content_unique_indexes_ptr;
    uint32_t* const unique_row_indexes = (uint32_t*)(uintptr_t)unique_row_indexes_ptr;

    const uint64_t remap_area = (((uint64_t)key_count * 2ull) + 7ull) & ~7ull;
    const uint64_t phase1_tail =
        (((uint64_t)key_count * 8ull) + 7ull) +
        (((uint64_t)key_count * 8ull) + 7ull) +
        (((uint64_t)key_count * 2ull) + 7ull);
    const uint64_t counts_bytes = (((uint64_t)(key_count + 1u) * 4ull) + 7ull) & ~7ull;
    const uint64_t perm_bytes = (((uint64_t)row_count * 4ull) + 7ull) & ~7ull;
    const uint64_t tmp_bytes = (uint64_t)row_count * 16ull;
    const uint64_t phase2_tail = counts_bytes + perm_bytes + tmp_bytes;
    const uint64_t max_needed = remap_area + (phase1_tail > phase2_tail ? phase1_tail : phase2_tail) + 8ull;
    if ((uint64_t)scratch_capacity < max_needed) {
        return 0;
    }

    for (uint32_t k = 0u; k < key_count; ++k) {
        const uint32_t len = string_lengths[k];
        const uint32_t off = string_offsets[k];
        if (len == 0u || off > strings_length || len > strings_length - off) {
            return 0;
        }
    }
    const int32_t seq0 = sequences[0];
    for (uint32_t r = 0u; r < row_count; ++r) {
        const uint32_t ek = expression_indexes[r];
        if (
            reading_equals[r] != 1u ||
            ek >= key_count ||
            reading_indexes[r] != ek ||
            sequences[r] != seq0 ||
            content_unique_indexes[r] >= unique_count
        ) {
            return 0;
        }
    }

    const uintptr_t aligned_base = ((uintptr_t)scratch_ptr + (uintptr_t)7u) & ~(uintptr_t)7u;
    uint16_t* const remap = (uint16_t*)aligned_base;
    uintptr_t p1 = aligned_base + (uintptr_t)remap_area;
    uint64_t* const packed = (uint64_t*)p1;
    p1 += (uintptr_t)((uint64_t)key_count * 8ull);
    uint64_t* const sort_scratch = (uint64_t*)p1;
    p1 += (uintptr_t)((uint64_t)key_count * 8ull);
    uint16_t* const order = (uint16_t*)p1;

    term_lookup_sort_keys(order, packed, key_count, strings, strings_length, string_offsets, string_lengths, sort_scratch, key_count);
    for (uint32_t i = 0u; i < key_count; ++i) {
        remap[order[i]] = (uint16_t)i;
    }

    uintptr_t p2 = aligned_base + (uintptr_t)remap_area;
    uint32_t* const counts = (uint32_t*)p2;
    p2 += (uintptr_t)counts_bytes;
    uint32_t* const perm = (uint32_t*)p2;
    p2 += (uintptr_t)perm_bytes;
    uint8_t* const tmp_buf = (uint8_t*)p2;

    memset(counts, 0, (uint32_t)(key_count + 1u) * sizeof(uint32_t));
    for (uint32_t r = 0u; r < row_count; ++r) {
        ++counts[(uint32_t)remap[expression_indexes[r]] + 1u];
    }
    for (uint32_t k = 1u; k <= key_count; ++k) {
        counts[k] += counts[k - 1u];
    }
    for (uint32_t r = 0u; r < row_count; ++r) {
        const uint32_t sk = remap[expression_indexes[r]];
        perm[counts[sk]++] = r;
    }

    uint32_t* const old_to_new = (uint32_t*)tmp_buf;
    uint32_t* const new_u_idx = old_to_new + unique_count;
    memset(old_to_new, 0xff, (uint32_t)unique_count * sizeof(uint32_t));
    uint32_t next_u = 0u;
    int identity = 1;
    int unique_unchanged = 1;
    for (uint32_t new_r = 0u; new_r < row_count; ++new_r) {
        const uint32_t old_r = perm[new_r];
        if (old_r != new_r) { identity = 0; }
        const uint32_t old_u = content_unique_indexes[old_r];
        uint32_t mapped = old_to_new[old_u];
        if (mapped == 0xffffffffu) {
            if (next_u >= unique_count) { return 0; }
            mapped = next_u++;
            old_to_new[old_u] = mapped;
        }
        new_u_idx[new_r] = mapped;
        if (mapped != content_unique_indexes[new_r]) { unique_unchanged = 0; }
    }
    if (next_u != unique_count) {
        return 0;
    }
    if (identity && unique_unchanged) {
        for (uint32_t u = 0u; u < unique_count; ++u) {
            const uint32_t ur = unique_row_indexes[u];
            if (ur >= row_count || content_unique_indexes[ur] != u) {
                unique_unchanged = 0;
                break;
            }
        }
        if (unique_unchanged) {
            return 1;
        }
    }

    // Commit renumbered unique indexes and first-occurrence row indexes.
    __builtin_memcpy(content_unique_indexes, new_u_idx, (uint32_t)row_count * sizeof(uint32_t));
    uint32_t seen_u = 0u;
    for (uint32_t new_r = 0u; new_r < row_count && seen_u < unique_count; ++new_r) {
        if (content_unique_indexes[new_r] == seen_u) {
            unique_row_indexes[seen_u++] = new_r;
        }
    }

    if (!identity) {
        uint32_t* const tmp_expr = (uint32_t*)tmp_buf;
        for (uint32_t new_r = 0u; new_r < row_count; ++new_r) {
            tmp_expr[new_r] = expression_indexes[perm[new_r]];
        }
        __builtin_memcpy(expression_indexes, tmp_expr, (uint32_t)row_count * sizeof(uint32_t));
        __builtin_memcpy(reading_indexes, tmp_expr, (uint32_t)row_count * sizeof(uint32_t));

        int32_t* const tmp_scores = (int32_t*)tmp_buf;
        for (uint32_t new_r = 0u; new_r < row_count; ++new_r) {
            tmp_scores[new_r] = scores[perm[new_r]];
        }
        __builtin_memcpy(scores, tmp_scores, (uint32_t)row_count * sizeof(int32_t));

        uint32_t* const tmp_meta = (uint32_t*)tmp_buf;
        for (uint32_t new_r = 0u; new_r < row_count; ++new_r) {
            const uint32_t so = perm[new_r] * 4u;
            const uint32_t doff = new_r * 4u;
            tmp_meta[doff] = content_metas[so];
            tmp_meta[doff + 1u] = content_metas[so + 1u];
            tmp_meta[doff + 2u] = content_metas[so + 2u];
            tmp_meta[doff + 3u] = content_metas[so + 3u];
        }
        __builtin_memcpy(content_metas, tmp_meta, (uint32_t)row_count * 4u * sizeof(uint32_t));
    }
    return 1;
}

__attribute__((visibility("default")))
int32_t encode_term_content_token_binary_dedup(
    uint32_t json_ptr,
    uint32_t metas_ptr,
    uint32_t row_count,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t row_meta_ptr,
    uint32_t hash_table_ptr,
    uint32_t hash_table_size,
    uint32_t unique_indexes_ptr,
    uint32_t unique_count_ptr
) {
    if (
        json_ptr == 0u ||
        metas_ptr == 0u ||
        out_ptr == 0u ||
        row_meta_ptr == 0u ||
        hash_table_ptr == 0u ||
        unique_indexes_ptr == 0u ||
        unique_count_ptr == 0u ||
        hash_table_size == 0u ||
        (hash_table_size & (hash_table_size - 1u)) != 0u
    ) {
        return -1;
    }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    const TermRowMeta* rows = (const TermRowMeta*)(uintptr_t)metas_ptr;
    uint8_t* out = (uint8_t*)(uintptr_t)out_ptr;
    uint32_t* row_meta = (uint32_t*)(uintptr_t)row_meta_ptr;
    uint32_t* hash_table = (uint32_t*)(uintptr_t)hash_table_ptr;
    uint32_t* unique_indexes = (uint32_t*)(uintptr_t)unique_indexes_ptr;
    uint32_t cursor = 0u;
    uint32_t unique_count = 0u;
    const uint32_t table_mask = hash_table_size - 1u;
    last_content_capacity = out_capacity;

    for (uint32_t row = 0u; row < row_count; ++row) {
        const uint32_t row_offset = row * 4u;
        const uint32_t start = cursor;
        uint32_t hash1 = 0u;
        uint32_t hash2 = 0u;
        while (!encode_term_content_token_binary_row(
            src,
            &rows[row],
            out,
            out_capacity,
            &cursor,
            &hash1,
            &hash2,
            0u,
            0,
            0u,
            0u
        )) {
            cursor = start;
            if (!grow_content_buffer(out_ptr, out_capacity, &out_capacity)) { return -2; }
        }
        const uint32_t length = cursor - start;
        const uint8_t gloss_marker = (
            rows[row].glossary_length >= 10u &&
            src[rows[row].glossary_start] == '[' &&
            src[rows[row].glossary_start + 1u] == '['
        ) ? mbr6_gloss_marker(out, start, length) : 0u;
        if (gloss_marker == 0x0Cu && length < 64u) {
            if (unique_count == 0xffffffffu) { return -3; }
            row_meta[row_offset + 0u] = start;
            row_meta[row_offset + 1u] = length;
            row_meta[row_offset + 2u] = hash1;
            row_meta[row_offset + 3u] = hash2;
            unique_indexes[row] = unique_count;
            ++unique_count;
            continue;
        }
        uint32_t mixed = hash1 ^ (hash2 * 0x9e3779b1u);
        mixed ^= mixed >> 16u;
        uint32_t slot = mixed & table_mask;
        uint32_t matched_row = 0xffffffffu;

        for (uint32_t probes = 0u; probes < hash_table_size; ++probes) {
            const uint32_t stored = hash_table[slot];
            if (stored == 0u) { break; }
            const uint32_t candidate_row = stored - 1u;
            if (candidate_row >= row) { return -3; }
            const uint32_t candidate_row_offset = candidate_row * 4u;
            if (
                row_meta[candidate_row_offset + 2u] == hash1 &&
                row_meta[candidate_row_offset + 3u] == hash2 &&
                row_meta[candidate_row_offset + 1u] == length &&
                content_bytes_equal(
                    out,
                    row_meta[candidate_row_offset + 0u],
                    start,
                    length
                )
            ) {
                matched_row = candidate_row;
                break;
            }
            slot = (slot + 1u) & table_mask;
        }

        if (matched_row != 0xffffffffu) {
            const uint32_t canonical_row_offset = matched_row * 4u;
            row_meta[row_offset + 0u] = row_meta[canonical_row_offset + 0u];
            row_meta[row_offset + 1u] = length;
            row_meta[row_offset + 2u] = hash1;
            row_meta[row_offset + 3u] = hash2;
            unique_indexes[row] = unique_indexes[matched_row];
            cursor = start;
        } else {
            if (hash_table[slot] != 0u || unique_count == 0xffffffffu) { return -3; }
            row_meta[row_offset + 0u] = start;
            row_meta[row_offset + 1u] = length;
            row_meta[row_offset + 2u] = hash1;
            row_meta[row_offset + 3u] = hash2;
            unique_indexes[row] = unique_count;
            hash_table[slot] = row + 1u;
            ++unique_count;
        }
    }
    *(uint32_t*)(uintptr_t)unique_count_ptr = unique_count;
    return (int32_t)cursor;
}

// Both paths share one interner. A variant already has validated literal
// keys and a tagged table, so the compiler can drop decoding and the extra
// previous-row comparison for these mostly distinct spelling pairs.
static inline __attribute__((always_inline)) int32_t intern_fused_keys(
    const uint8_t* src, const TermRowMeta* rows, uint32_t row_count, uint32_t metas_capacity,
    uint32_t key_escape_mask, uint32_t experiment_mask, uint32_t* experiment_stats,
    uint8_t* strings, uint32_t strings_capacity, uint16_t* string_lengths, uint32_t* string_offsets,
    uint32_t* string_hashes, uint32_t* string_hash_table, uint32_t string_hash_table_size,
    uint32_t* expression_indexes, uint32_t* reading_indexes, uint8_t* reading_equals,
    uint32_t* cursor_ptr, uint32_t* count_ptr, uint32_t row_count_ptr, int variant
) {
    const uint32_t string_table_mask = string_hash_table_size - 1u;
    const TermRowMeta* parsed_row = &rows[row_count];
    uint32_t strings_cursor = *cursor_ptr;
    uint32_t string_unique_count = *count_ptr;
    const uint32_t token_starts[2] = {
        parsed_row->expression_start,
        parsed_row->reading_start,
    };
    const uint32_t token_lengths[2] = {
        parsed_row->expression_length,
        parsed_row->reading_length,
    };
    uint32_t string_indexes[2] = {0u, 0u};
    int reading_equals_expression = (key_escape_mask & 16u) != 0u;
    if (
        !reading_equals_expression &&
        token_lengths[1] == 2u &&
        src[token_starts[1]] == '"' &&
        src[token_starts[1] + 1u] == '"'
    ) {
        reading_equals_expression = 1;
    }
    if (
        !reading_equals_expression &&
        token_lengths[0] == token_lengths[1] &&
        short_bytes_equal(src + token_starts[0], src + token_starts[1], token_lengths[0])
    ) {
        reading_equals_expression = 1;
    }
    const int use_tagged_string_table = variant || metas_capacity <= 0x7ffffu;
    for (uint32_t field = 0u; field < 2u; ++field) {
        if (field == 1u && reading_equals_expression) {
            string_indexes[1] = string_indexes[0];
            continue;
        }
        const uint32_t token_start = token_starts[field];
        const uint32_t token_length = token_lengths[field];
        // Cap the extra equality scan at 32 raw token-body bytes.
        if (!variant && row_count > 0u && token_length >= 2u && token_length <= 34u) {
            const TermRowMeta* previous_row = &rows[row_count - 1u];
            const uint32_t previous_start = field == 0u ?
                previous_row->expression_start : previous_row->reading_start;
            const uint32_t previous_length = field == 0u ?
                previous_row->expression_length : previous_row->reading_length;
            // Reuse only a validated adjacent raw key, keeping reading equality independent.
            if (token_length == previous_length && short_bytes_equal(
                    src + token_start + 1u, src + previous_start + 1u, token_length - 2u)) {
                string_indexes[field] = field == 0u ?
                    expression_indexes[row_count - 1u] : reading_indexes[row_count - 1u];
                continue;
            }
        }
        if (token_length < 2u) { *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5; }
        const uint8_t* value_source = src;
        uint32_t value_start = token_start + 1u;
        uint32_t value_length = token_length - 2u;
        if ((key_escape_mask & (1u << field)) != 0u) {
            if ((experiment_mask & EXPERIMENT_NATIVE_ESCAPED_KEYS) == 0u) { *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5; }
            const int32_t decoded_length = decode_escaped_key(
                src + token_start, token_length, strings + strings_cursor, strings_capacity - strings_cursor
            );
            if (decoded_length < 0) { *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5; }
            value_source = strings;
            value_start = strings_cursor;
            value_length = (uint32_t)decoded_length;
            if (experiment_stats != 0) { ++experiment_stats[0]; }
        }
        if (value_length > MAX_INTERNED_KEY_BYTES) { *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5; }
        const uint32_t string_hash = hash_short_xxh32_inline(value_source + value_start, value_length, FNV1A_OFFSET);
        uint32_t string_slot = mix_string_hash(string_hash, value_length) & string_table_mask;
        uint32_t matched_index = 0xffffffffu;
        const uint32_t slot_tag = use_tagged_string_table ? (string_hash & 0xfff00000u) : 0u;
        for (uint32_t probes = 0u; probes < string_hash_table_size; ++probes) {
            const uint32_t stored = string_hash_table[string_slot];
            if (stored == 0u) { break; }
            if (use_tagged_string_table && (stored & 0xfff00000u) != slot_tag) {
                string_slot = (string_slot + 1u) & string_table_mask;
                continue;
            }
            const uint32_t candidate = (use_tagged_string_table ? (stored & 0x000fffffu) : stored) - 1u;
            if (candidate >= string_unique_count) { return -3; }
            if (
                string_hashes[candidate] == string_hash &&
                string_lengths[candidate] == value_length &&
                short_bytes_equal(
                    strings + string_offsets[candidate],
                    value_source + value_start,
                    value_length
                )
            ) {
                matched_index = candidate;
                break;
            }
            string_slot = (string_slot + 1u) & string_table_mask;
        }
        if (matched_index != 0xffffffffu) {
            string_indexes[field] = matched_index;
            continue;
        }
        if (
            string_unique_count >= metas_capacity * 2u ||
            string_hash_table[string_slot] != 0u ||
            strings_cursor + value_length > strings_capacity
        ) {
            *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5;
        }
        if (value_source != strings) {
            // Fast-path proven UTF-8 literals directly; otherwise validate UTF-8
            // in the same pass that copies into the arena (with inline CJK 3-byte fast path).
            if ((key_escape_mask & (4u << field)) == 0u) {
                copy_term_span(strings + strings_cursor, value_source + value_start, value_length);
            } else {
                const uint8_t* const vsrc = value_source + value_start;
                uint8_t* const vdst = strings + strings_cursor;
                if (value_length >= 3u && vsrc[0] >= 0xe1u && vsrc[0] <= 0xefu && vsrc[0] != 0xedu) {
                    const int consumed = copy_valid_utf8_cjk_fast(vdst, vsrc, value_length);
                    if (consumed < 0) { *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5; }
                    if ((uint32_t)consumed != value_length && !copy_valid_utf8(vdst + consumed, vsrc + consumed, value_length - (uint32_t)consumed)) {
                        *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5;
                    }
                } else if (!copy_valid_utf8(vdst, vsrc, value_length)) {
                    *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5;
                }
            }
        }
        string_lengths[string_unique_count] = (uint16_t)value_length;
        string_offsets[string_unique_count] = strings_cursor;
        string_hashes[string_unique_count] = string_hash;
        string_hash_table[string_slot] = slot_tag | (string_unique_count + 1u);
        string_indexes[field] = string_unique_count;
        strings_cursor += value_length;
        ++string_unique_count;
    }
    expression_indexes[row_count] = string_indexes[0];
    reading_indexes[row_count] = string_indexes[1];
    reading_equals[row_count] = reading_equals_expression ? 1u : 0u;
    *cursor_ptr = strings_cursor;
    *count_ptr = string_unique_count;
    return 0;
}

static __attribute__((noinline)) int emit_monotonic_unique_row(
    uint32_t* row_meta, uint32_t row_offset, uint32_t start, uint32_t length,
    uint32_t hash1, uint32_t hash2, uint32_t* unique_indexes, uint32_t row_count,
    uint32_t* unique_row_indexes, uint32_t* unique_signatures, const uint8_t* out,
    uint32_t* unique_count_ptr
) {
    const uint32_t unique_count = *unique_count_ptr;
    if (unique_count == 0xffffffffu) { return -3; }
    row_meta[row_offset] = start;
    row_meta[row_offset + 1u] = length;
    row_meta[row_offset + 2u] = hash1;
    row_meta[row_offset + 3u] = hash2;
    unique_indexes[row_count] = unique_count;
    if (unique_row_indexes != 0) { unique_row_indexes[unique_count] = row_count; }
    if (unique_signatures != 0) {
        const uint32_t last_offset = length > 4u ? length - 4u : 0u;
        const uint32_t signature_offset = unique_count * 3u;
        unique_signatures[signature_offset] = read_content_signature(out + start, length, 0u);
        unique_signatures[signature_offset + 1u] = read_content_signature(out + start, length, last_offset / 2u);
        unique_signatures[signature_offset + 2u] = read_content_signature(out + start, length, last_offset);
    }
    *unique_count_ptr = unique_count + 1u;
    return 0;
}

__attribute__((visibility("default")))
int32_t parse_and_encode_term_bank_token_binary_dedup(
    uint32_t json_ptr,
    uint32_t json_len,
    uint32_t metas_ptr,
    uint32_t metas_capacity,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t row_meta_ptr,
    uint32_t hash_table_ptr,
    uint32_t hash_table_size,
    uint32_t unique_indexes_ptr,
    uint32_t unique_count_ptr,
    uint32_t unique_signatures_ptr,
    uint32_t row_count_ptr,
    uint32_t strings_ptr,
    uint32_t strings_capacity,
    uint32_t string_lengths_ptr,
    uint32_t string_offsets_ptr,
    uint32_t string_hashes_ptr,
    uint32_t expression_indexes_ptr,
    uint32_t reading_indexes_ptr,
    uint32_t string_hash_table_ptr,
    uint32_t string_hash_table_size,
    uint32_t string_unique_count_ptr,
    uint32_t string_bytes_count_ptr,
    uint32_t reading_equals_ptr,
    uint32_t scores_ptr,
    uint32_t sequences_ptr,
    uint32_t recent_content_hits_ptr,
    uint32_t media_hints,
    uint32_t experiment_mask,
    uint32_t bank_spans_ptr,
    uint32_t bank_count,
    uint32_t experiment_stats_ptr,
    uint32_t raw_content_hash_table_ptr,
    uint32_t raw_content_hash_table_size,
    uint32_t raw_content_hashes_ptr,
    uint32_t validate_glossary_types,
    uint32_t glossary_witnesses_ptr,
    uint32_t media_hint_present_ptr,
    uint32_t source_crc_results_ptr,
    uint32_t source_crc_signatures_ptr,
    uint32_t unique_row_indexes_ptr
) {
    source_crc_receipt_ready = 0u;
    if (
        json_ptr == 0u || json_len == 0u || metas_ptr == 0u || metas_capacity == 0u ||
        out_ptr == 0u || row_meta_ptr == 0u || hash_table_ptr == 0u ||
        unique_indexes_ptr == 0u || unique_count_ptr == 0u || row_count_ptr == 0u ||
        strings_ptr == 0u || string_lengths_ptr == 0u || string_offsets_ptr == 0u ||
        string_hashes_ptr == 0u || expression_indexes_ptr == 0u || reading_indexes_ptr == 0u ||
        string_hash_table_ptr == 0u || string_unique_count_ptr == 0u || string_bytes_count_ptr == 0u ||
        reading_equals_ptr == 0u || scores_ptr == 0u || sequences_ptr == 0u ||
        recent_content_hits_ptr == 0u ||
        hash_table_size == 0u || (hash_table_size & (hash_table_size - 1u)) != 0u ||
        string_hash_table_size == 0u || (string_hash_table_size & (string_hash_table_size - 1u)) != 0u
    ) {
        return -1;
    }
    if (((bank_spans_ptr == 0u) != (bank_count == 0u)) ||
        (bank_count != 0u && (experiment_mask & EXPERIMENT_BANK_SPANS) == 0u)) { return -1; }
    if ((experiment_mask & EXPERIMENT_GLOBAL_EXACT_CONTENT_REUSE) != 0u && (
        raw_content_hash_table_ptr == 0u ||
        raw_content_hashes_ptr == 0u ||
        raw_content_hash_table_size == 0u ||
        (raw_content_hash_table_size & (raw_content_hash_table_size - 1u)) != 0u
    )) { return -1; }
    uint32_t* experiment_stats = (uint32_t*)(uintptr_t)experiment_stats_ptr;
    if (experiment_stats != 0) {
        for (uint32_t i = 0u; i < 5u; ++i) { experiment_stats[i] = 0u; }
    }
    const uint8_t* src = (const uint8_t*)(uintptr_t)json_ptr;
    TermRowMeta* rows = (TermRowMeta*)(uintptr_t)metas_ptr;
    uint8_t* out = (uint8_t*)(uintptr_t)out_ptr;
    uint32_t* row_meta = (uint32_t*)(uintptr_t)row_meta_ptr;
    uint32_t* hash_table = (uint32_t*)(uintptr_t)hash_table_ptr;
    uint32_t* raw_content_hash_table = (uint32_t*)(uintptr_t)raw_content_hash_table_ptr;
    uint32_t* raw_content_hashes = (uint32_t*)(uintptr_t)raw_content_hashes_ptr;
    uint32_t* unique_indexes = (uint32_t*)(uintptr_t)unique_indexes_ptr;
    uint32_t* unique_row_indexes = (uint32_t*)(uintptr_t)unique_row_indexes_ptr;
    uint32_t* unique_signatures = (uint32_t*)(uintptr_t)unique_signatures_ptr;
    uint32_t* glossary_witnesses = (uint32_t*)(uintptr_t)glossary_witnesses_ptr;
    uint8_t* strings = (uint8_t*)(uintptr_t)strings_ptr;
    uint16_t* string_lengths = (uint16_t*)(uintptr_t)string_lengths_ptr;
    uint32_t* string_offsets = (uint32_t*)(uintptr_t)string_offsets_ptr;
    uint32_t* string_hashes = (uint32_t*)(uintptr_t)string_hashes_ptr;
    uint32_t* expression_indexes = (uint32_t*)(uintptr_t)expression_indexes_ptr;
    uint32_t* reading_indexes = (uint32_t*)(uintptr_t)reading_indexes_ptr;
    uint32_t* string_hash_table = (uint32_t*)(uintptr_t)string_hash_table_ptr;
    uint8_t* reading_equals = (uint8_t*)(uintptr_t)reading_equals_ptr;
    int32_t* scores = (int32_t*)(uintptr_t)scores_ptr;
    int32_t* sequences = (int32_t*)(uintptr_t)sequences_ptr;
    uint32_t cursor = 0u;
    uint32_t unique_count = 0u;
    uint32_t string_unique_count = 0u;
    uint32_t strings_cursor = 0u;
    uint32_t row_count = 0u;
    uint32_t recent_content_hits = 0u;
    // Without hint detection, absence has not been established.
    uint32_t media_hint_present = media_hints == 0u ? 1u : 0u;
    uint32_t media_hint_late_duplicate = 0u;
    const int use_tagged_string_table = metas_capacity <= 0x7ffffu;
    const int validated_glossary_reuse_enabled = (experiment_mask & EXPERIMENT_VALIDATED_GLOSSARY_REUSE) != 0u;
    uint32_t glossary_reuse_probe_budget = 0u;
    uint32_t recent_content_match_streak = 0u;
    int prev_row_expr_relative = 0;
    int bank_has_expr_relative = 0;
#if RECENT_CONTENT_DEDUP_WINDOW > 0
    uint32_t recent_content_signatures[RECENT_CONTENT_DEDUP_WINDOW] = {0};
    uint32_t recent_content_probes = 0u;
    uint32_t recent_window_hits = 0u;
#endif
    const uint32_t table_mask = hash_table_size - 1u;
    const uint32_t raw_content_table_mask = raw_content_hash_table_size > 0u ? raw_content_hash_table_size - 1u : 0u;
    last_parse_capacity = metas_capacity;
    last_content_capacity = out_capacity;

    TermBankCursor source = {src, (const uint32_t*)(uintptr_t)bank_spans_ptr,
        json_len, bank_count == 0u ? 1u : bank_count, 0u, 0u, 0u};
    const int defer_source_crc = (
        glossary_witnesses_ptr != 0u &&
        source_crc_signatures_ptr != 0u &&
        source_crc_results_ptr != 0u
    );
    uint32_t total_witness_hits = 0u;
    int status = next_term_bank(&source);
    while (status > 0) {
        if (row_count >= metas_capacity) {
            *(uint32_t*)(uintptr_t)row_count_ptr = row_count;
            return -4;
        }
        uint32_t row_end = 0u;
        uint32_t glossary_witness = 0xffffffffu;
        uint32_t glossary_lookback = 0u;
        if (validated_glossary_reuse_enabled && row_count > 0u) {
            if (glossary_reuse_probe_budget > 0u) {
                glossary_lookback = RECENT_CONTENT_DEDUP_WINDOW;
            } else if (row_count >= 2u &&
                       rows[row_count - 2u].glossary_length >= 96u &&
                       rows[row_count - 2u].glossary_length <= INTERLEAVED_GLOSSARY_MAX_PREVIOUS_BYTES &&
                       rows[row_count - 1u].glossary_length >= 2u &&
                       rows[row_count - 1u].glossary_length < INTERLEAVED_GLOSSARY_MAX_SEPARATOR_BYTES &&
                       src[rows[row_count - 2u].glossary_start + 1u] == '{' &&
                       src[rows[row_count - 1u].glossary_start + 1u] == '"') {
                // A short written-form list can separate duplicate structured definitions.
                // Compare both previous glossaries in original order using full bytes.
                glossary_lookback = 2u;
            } else if (rows[row_count - 1u].glossary_length >= VALIDATED_GLOSSARY_REUSE_MIN_PREVIOUS_BYTES) {
                // Adjacent spelling variants can have different tags yet
                // reuse the same long glossary and its validation result.
                glossary_lookback = 1u;
            }
        }
        uint32_t key_escape_mask;
        uint32_t score_token_end = 0u;
        uint32_t sequence_token_end = 0u;
        int32_t score_fast_value = 0;
        int score_fast_valid = 0;
        int32_t sequence_fast_value = -1;
        int sequence_fast_valid = 0;
        uint32_t pre_gloss_off = 0u;
        uint32_t pre_gloss_len = 0u;
        const int parsed = parse_row_single_pass(src, source.end, source.position, &rows[row_count], (media_hints != 0u ? 1 : 0) | (prev_row_expr_relative ? 2 : 0), &row_end,
                rows, row_count, glossary_lookback > 0u ? &glossary_witness : 0, glossary_lookback,
                validate_glossary_types != 0u, &key_escape_mask, &score_token_end, &sequence_token_end,
                &score_fast_value, &score_fast_valid, &sequence_fast_value, &sequence_fast_valid,
                validate_glossary_types != 0u ? out : 0, cursor, out_capacity, &pre_gloss_off, &pre_gloss_len);
        if (!parsed) { return -1; }
        if (parsed == FORMAT3_REUSED_TAIL) {
            score_fast_value = scores[row_count - 1u];
            sequence_fast_value = sequences[row_count - 1u];
            score_fast_valid = sequence_fast_valid = 1;
        }
        if (glossary_witnesses != 0) { glossary_witnesses[row_count] = glossary_witness; }
        if (glossary_witness != 0xffffffffu) {
            ++total_witness_hits;
            if (experiment_stats != 0) { ++experiment_stats[1]; }
        }
        if (validated_glossary_reuse_enabled && row_count > 0u) {
            if (glossary_witness != 0xffffffffu) {
                glossary_reuse_probe_budget = VALIDATED_GLOSSARY_REUSE_PROBE_BUDGET;
            } else if (glossary_reuse_probe_budget > 0u) {
                --glossary_reuse_probe_budget;
            }
        }

        const TermRowMeta* parsed_row = &rows[row_count];
        media_hint_present |= parsed_row->glossary_may_contain_media;
        const int32_t key_status = intern_fused_keys(
            src, rows, row_count, metas_capacity, key_escape_mask, experiment_mask, experiment_stats,
            strings, strings_capacity, string_lengths, string_offsets, string_hashes,
            string_hash_table, string_hash_table_size, expression_indexes, reading_indexes,
            reading_equals, &strings_cursor, &string_unique_count, row_count_ptr, 0);
        if (key_status != 0) { return key_status; }
        // The row parser already validated the JSON grammar of both numbers.
        int32_t score = score_fast_value;
        if (!score_fast_valid) {
            if (
                !parse_int32_token(src, parsed_row->score_start, score_token_end, 0, &score) ||
                // Integer storage cannot preserve a negative zero score. Use the
                // ordinary number-preserving path, even in otherwise integer banks.
                (score == 0 && src[parsed_row->score_start] == '-')
            ) {
                *(uint32_t*)(uintptr_t)row_count_ptr = row_count;
                return -5;
            }
        }
        scores[row_count] = score;
        int32_t sequence = sequence_fast_value;
        if (!sequence_fast_valid) {
            sequence = -1;
            if (parsed_row->sequence_start != 0xffffffffu) {
                if (!parse_int32_token(src, parsed_row->sequence_start, sequence_token_end, -1, &sequence)) {
                    *(uint32_t*)(uintptr_t)row_count_ptr = row_count;
                    return -5;
                }
            }
        }
        sequences[row_count] = sequence;

        const uint32_t row_offset = row_count * 4u;
        uint32_t recent_match = 0xffffffffu;
        if ((experiment_mask & EXPERIMENT_GLOBAL_EXACT_CONTENT_REUSE) != 0u) {
            const uint32_t raw_hash = raw_term_content_hash(src, parsed_row);
            raw_content_hashes[row_count] = raw_hash;
            uint32_t raw_slot = raw_hash & raw_content_table_mask;
            for (uint32_t probes = 0u; probes < raw_content_hash_table_size; ++probes) {
                const uint32_t stored = raw_content_hash_table[raw_slot];
                if (stored == 0u) {
                    raw_content_hash_table[raw_slot] = row_count + 1u;
                    break;
                }
                const uint32_t candidate = stored - 1u;
                if (candidate >= row_count) { return -3; }
                if (
                    raw_content_hashes[candidate] == raw_hash &&
                    raw_term_content_tokens_equal(src, parsed_row, &rows[candidate], candidate == glossary_witness) &&
                    (!bank_has_expr_relative || can_dedup_mbr6_candidate(src, parsed_row, &rows[candidate], out, row_meta[candidate * 4u], row_meta[candidate * 4u + 1u]))
                ) {
                    recent_match = candidate;
                    if (experiment_stats != 0) { ++experiment_stats[2]; }
                    break;
                }
                raw_slot = (raw_slot + 1u) & raw_content_table_mask;
            }
        } else {
#if RECENT_CONTENT_DEDUP_WINDOW > 0
            // The glossary witness is the newest matching raw glossary. If the
            // remaining fields match too, it is the newest full-content match.
            if (
                glossary_witness != 0xffffffffu &&
                (parsed == FORMAT3_REUSED_TAIL || raw_term_content_tokens_equal(src, parsed_row, &rows[glossary_witness], 1)) &&
                (!bank_has_expr_relative || can_dedup_mbr6_candidate(src, parsed_row, &rows[glossary_witness], out, row_meta[glossary_witness * 4u], row_meta[glossary_witness * 4u + 1u]))
            ) {
                recent_match = glossary_witness;
                recent_content_signatures[row_count % RECENT_CONTENT_DEDUP_WINDOW] =
                    recent_content_signatures[glossary_witness % RECENT_CONTENT_DEDUP_WINDOW];
            } else if (
                recent_content_probes < 512u ||
                recent_window_hits * 50u >= recent_content_probes ||
                (row_count & 15u) == 0u
            ) {
                ++recent_content_probes;
                const uint32_t raw_content_signature = raw_term_content_quick_signature(src, parsed_row);
                const uint32_t recent_start = row_count > RECENT_CONTENT_DEDUP_WINDOW ?
                    row_count - RECENT_CONTENT_DEDUP_WINDOW :
                    0u;
                // Reject eight misses together. On any possible match the
                // original newest-first walk still verifies every content byte.
                int possible = 1;
#if defined(__wasm_simd128__) && RECENT_CONTENT_DEDUP_WINDOW == 8
                const v128_t target = wasm_i32x4_splat((int32_t)raw_content_signature);
                possible = wasm_v128_any_true(wasm_v128_or(
                    wasm_i32x4_eq(wasm_v128_load(recent_content_signatures), target),
                    wasm_i32x4_eq(wasm_v128_load(recent_content_signatures + 4), target)
                ));
#endif
                if (possible) {
                    for (uint32_t candidate = row_count; candidate > recent_start;) {
                        --candidate;
                        if (
                            recent_content_signatures[candidate % RECENT_CONTENT_DEDUP_WINDOW] == raw_content_signature &&
                            raw_term_content_tokens_equal(src, parsed_row, &rows[candidate], candidate == glossary_witness) &&
                            (!bank_has_expr_relative || can_dedup_mbr6_candidate(src, parsed_row, &rows[candidate], out, row_meta[candidate * 4u], row_meta[candidate * 4u + 1u]))
                        ) {
                            recent_match = candidate;
                            ++recent_window_hits;
                            break;
                        }
                    }
                }
                recent_content_signatures[row_count % RECENT_CONTENT_DEDUP_WINDOW] = raw_content_signature;
            } else {
                recent_content_signatures[row_count % RECENT_CONTENT_DEDUP_WINDOW] = 0u;
            }
#endif
        }
        if (recent_match != 0xffffffffu) {
            // A dense duplicate run enables probing farther back. The
            // preceding long glossary can be checked independently, and
            // every reuse still requires full byte equality.
            if (validated_glossary_reuse_enabled &&
                (recent_content_match_streak >= VALIDATED_GLOSSARY_REUSE_ADMISSION_MATCHES ||
                    ++recent_content_match_streak >= VALIDATED_GLOSSARY_REUSE_ADMISSION_MATCHES)) {
                glossary_reuse_probe_budget = VALIDATED_GLOSSARY_REUSE_PROBE_BUDGET;
            }
            const uint32_t canonical_offset = recent_match * 4u;
            row_meta[row_offset] = row_meta[canonical_offset];
            row_meta[row_offset + 1u] = row_meta[canonical_offset + 1u];
            row_meta[row_offset + 2u] = row_meta[canonical_offset + 2u];
            row_meta[row_offset + 3u] = row_meta[canonical_offset + 3u];
            unique_indexes[row_count] = unique_indexes[recent_match];
            if (__builtin_expect(media_hints != 0u && media_hint_late_duplicate == 0u && parsed_row->glossary_may_contain_media != 0u && unique_row_indexes != 0, 0)) {
                if (rows[unique_row_indexes[unique_indexes[recent_match]]].glossary_may_contain_media == 0u) {
                    media_hint_late_duplicate = 1u;
                }
            }
            ++recent_content_hits;
            prev_row_expr_relative = bank_has_expr_relative ?
                is_expr_relative_marker(mbr6_gloss_marker(out, row_meta[canonical_offset], row_meta[canonical_offset + 1u])) :
                0;
        } else {
            recent_content_match_streak = 0u;
            const uint32_t start = cursor;
            uint32_t reused_gloss_off = 0u;
            uint32_t reused_gloss_len = 0u;
            if (
                glossary_witness != 0xffffffffu &&
                rows[row_count].glossary_length > 0u &&
                rows[row_count].glossary_requires_text_normalization == 0u &&
                rows[glossary_witness].glossary_requires_text_normalization == 0u &&
                (!bank_has_expr_relative ||
                 !is_expr_relative_marker(mbr6_gloss_marker(out, row_meta[glossary_witness * 4u], row_meta[glossary_witness * 4u + 1u])) ||
                 row_expressions_equal(src, parsed_row, &rows[glossary_witness]))
            ) {
                const uint32_t w_off = glossary_witness * 4u;
                const uint32_t w_start = row_meta[w_off];
                const uint32_t w_len = row_meta[w_off + 1u];
                if (w_len >= 7u && w_start <= start && w_len <= start - w_start) {
                    uint32_t p = w_start + 4u;
                    const uint32_t w_end = w_start + w_len;
                    uint32_t nuls = 0u;
                    while (p < w_end && nuls < 3u) {
                        if (out[p++] == 0u) { ++nuls; }
                    }
                    if (nuls == 3u && p < w_end) {
                        reused_gloss_off = p;
                        reused_gloss_len = w_end - p;
                    }
                }
            }
            const int pre_gloss_expr_rel = (pre_gloss_len & 0x80000000u) != 0u;
            pre_gloss_len &= 0x7fffffffu;
            if (reused_gloss_len == 0u && pre_gloss_len > 0u) {
                reused_gloss_off = pre_gloss_off;
                reused_gloss_len = pre_gloss_len;
            }
            uint32_t hash1 = 0u;
            uint32_t hash2 = 0u;
            const TermRowMeta* const cur_row = &rows[row_count];
            const uint32_t rules_len_fast = cur_row->rules_length;
            const uint32_t def_len_fast = cur_row->definition_tags_length;
            const uint32_t term_len_fast = cur_row->term_tags_length;
            const uint32_t header_assumed = 9u + rules_len_fast + def_len_fast;
            const uint32_t header_actual = 7u + rules_len_fast + def_len_fast + term_len_fast;
            uint8_t gloss_marker = 0u;
            if (
                reused_gloss_len > 0u &&
                cur_row->glossary_length > 0u &&
                cur_row->glossary_requires_text_normalization == 0u &&
                rules_len_fast >= 2u &&
                !is_null_token(src, cur_row->rules_start, rules_len_fast) &&
                term_len_fast >= 2u &&
                !is_null_token(src, cur_row->term_tags_start, term_len_fast) &&
                def_len_fast >= 2u &&
                !is_null_token(src, cur_row->definition_tags_start, def_len_fast) &&
                start <= out_capacity &&
                header_actual <= out_capacity - start &&
                reused_gloss_len <= out_capacity - start - header_actual &&
                reused_gloss_off == start + header_assumed
            ) {
                if (term_len_fast != 2u) {
                    __builtin_memmove(out + start + header_actual, out + reused_gloss_off, reused_gloss_len);
                }
                uint8_t* dst = out + start;
                if (rules_len_fast == 2u && src[cur_row->rules_start] == '"' && src[cur_row->rules_start + 1u] == '"') {
                    __builtin_memcpy(dst, "MBR6\"\"\0", 7u);
                    dst += 7u;
                } else {
                    __builtin_memcpy(dst, "MBR6", 4u);
                    dst += 4u;
                    copy_term_span(dst, src + cur_row->rules_start, rules_len_fast);
                    dst += rules_len_fast;
                    *dst++ = 0u;
                }
                if (def_len_fast == 2u) {
                    __builtin_memcpy(dst, src + cur_row->definition_tags_start, 2u);
                } else {
                    copy_term_span(dst, src + cur_row->definition_tags_start, def_len_fast);
                }
                dst += def_len_fast;
                if (term_len_fast == 2u && src[cur_row->term_tags_start] == '"' && src[cur_row->term_tags_start + 1u] == '"') {
                    __builtin_memcpy(dst, "\0\"\"\0", 4u);
                } else {
                    *dst++ = 0u;
                    copy_term_span(dst, src + cur_row->term_tags_start, term_len_fast);
                    dst += term_len_fast;
                    *dst++ = 0u;
                }
                cursor = start + header_actual + reused_gloss_len;
                if (__builtin_expect(pre_gloss_expr_rel, 0)) {
                    gloss_marker = out[start + header_actual];
                }
                hash_content_xxh32_pair(out + start, cursor - start, FNV1A_OFFSET, MIX_OFFSET, &hash1, &hash2);
                if ((hash1 | hash2) == 0u) { hash1 = 1u; }
            } else {
                while (!encode_term_content_token_binary_row(
                    src,
                    &rows[row_count],
                    out,
                    out_capacity,
                    &cursor,
                    &hash1,
                    &hash2,
                    experiment_mask,
                    experiment_stats,
                    reused_gloss_off,
                    reused_gloss_len
                )) {
                    cursor = start;
                    if (!grow_content_buffer(out_ptr, out_capacity, &out_capacity)) { return -2; }
                }
                if (cur_row->glossary_length >= 10u && src[cur_row->glossary_start] == '[') {
                    const uint8_t g1 = src[cur_row->glossary_start + 1u];
                    if (__builtin_expect(
                        g1 == '[' ||
                        (g1 == '{' && cur_row->glossary_length >= 30u &&
                         src[cur_row->glossary_start + 2u] == '"' &&
                         src[cur_row->glossary_start + 3u] == 't' &&
                         src[cur_row->glossary_start + 9u] == '"') ||
                        is_ws(g1),
                        0
                    )) {
                        gloss_marker = mbr6_expr_relative_marker(out, start, cursor - start);
                    }
                }
            }
            const uint32_t length = cursor - start;
            if (__builtin_expect(gloss_marker != 0u, 0)) {
                prev_row_expr_relative = is_expr_relative_marker(gloss_marker);
                bank_has_expr_relative |= prev_row_expr_relative;
            } else if (__builtin_expect(prev_row_expr_relative, 0)) {
                prev_row_expr_relative = 0;
            }
            if (__builtin_expect(gloss_marker == 0x0Cu && length < 64u, 0)) {
                /* Keep short headword-relative inflection rows monotonic so
                 * MRF5 stays ~40 B instead of paying random-access dedup refs. */
                const int emit_status = emit_monotonic_unique_row(
                    row_meta, row_offset, start, length, hash1, hash2,
                    unique_indexes, row_count, unique_row_indexes, unique_signatures,
                    out, &unique_count
                );
                if (emit_status != 0) { return emit_status; }
            } else {
            uint32_t mixed = hash1 ^ (hash2 * 0x9e3779b1u);
            mixed ^= mixed >> 16u;
            uint32_t slot = mixed & table_mask;
            uint32_t matched_row = 0xffffffffu;
            const uint32_t content_tag = use_tagged_string_table ? (hash1 & 0xfff00000u) : 0u;
            for (uint32_t probes = 0u; probes < hash_table_size; ++probes) {
                const uint32_t stored = hash_table[slot];
                if (stored == 0u) { break; }
                if (use_tagged_string_table && (stored & 0xfff00000u) != content_tag) {
                    slot = (slot + 1u) & table_mask;
                    continue;
                }
                const uint32_t candidate_row = (use_tagged_string_table ? (stored & 0x000fffffu) : stored) - 1u;
                if (candidate_row >= row_count) { return -3; }
                const uint32_t candidate_offset = candidate_row * 4u;
                if (
                    row_meta[candidate_offset + 2u] == hash1 &&
                    row_meta[candidate_offset + 3u] == hash2 &&
                    row_meta[candidate_offset + 1u] == length &&
                    content_bytes_equal(out, row_meta[candidate_offset], start, length)
                ) {
                    matched_row = candidate_row;
                    break;
                }
                slot = (slot + 1u) & table_mask;
            }
            if (matched_row != 0xffffffffu) {
#if RECENT_CONTENT_DEDUP_WINDOW > 0
                if (row_count - matched_row <= RECENT_CONTENT_DEDUP_WINDOW) {
                    recent_content_probes = 0u;
                    recent_window_hits = 0u;
                }
#endif
                const uint32_t canonical_offset = matched_row * 4u;
                row_meta[row_offset] = row_meta[canonical_offset];
                row_meta[row_offset + 1u] = length;
                row_meta[row_offset + 2u] = hash1;
                row_meta[row_offset + 3u] = hash2;
                unique_indexes[row_count] = unique_indexes[matched_row];
                if (__builtin_expect(media_hints != 0u && media_hint_late_duplicate == 0u && parsed_row->glossary_may_contain_media != 0u && unique_row_indexes != 0, 0)) {
                    if (rows[unique_row_indexes[unique_indexes[matched_row]]].glossary_may_contain_media == 0u) {
                        media_hint_late_duplicate = 1u;
                    }
                }
                cursor = start;
            } else {
                if (hash_table[slot] != 0u || unique_count == 0xffffffffu) { return -3; }
                row_meta[row_offset] = start;
                row_meta[row_offset + 1u] = length;
                row_meta[row_offset + 2u] = hash1;
                row_meta[row_offset + 3u] = hash2;
                unique_indexes[row_count] = unique_count;
                if (unique_row_indexes != 0) { unique_row_indexes[unique_count] = row_count; }
                if (unique_signatures != 0) {
                    const uint32_t last_offset = length > 4u ? length - 4u : 0u;
                    const uint32_t signature_offset = unique_count * 3u;
                    unique_signatures[signature_offset] = read_content_signature(out + start, length, 0u);
                    unique_signatures[signature_offset + 1u] = read_content_signature(out + start, length, last_offset / 2u);
                    unique_signatures[signature_offset + 2u] = read_content_signature(out + start, length, last_offset);
                }
                hash_table[slot] = content_tag | (row_count + 1u);
                ++unique_count;
            }
            }
        }

        ++row_count;
        status = next_term_row(&source, row_end);
#if defined(__wasm_simd128__) && RECENT_CONTENT_DEDUP_WINDOW > 0
        // One byte-identical tail is enough to try another adjacent variant.
        // For other content matches keep the longer admission streak. A miss
        // leaves the cursor untouched for the ordinary parser.
        if (validate_glossary_types && validated_glossary_reuse_enabled &&
            (parsed == FORMAT3_REUSED_TAIL || recent_content_match_streak >= VALIDATED_GLOSSARY_REUSE_ADMISSION_MATCHES) &&
            !prev_row_expr_relative &&
            metas_capacity <= 0x7ffffu && (experiment_mask & EXPERIMENT_GLOBAL_EXACT_CONTENT_REUSE) == 0u &&
            parsed_row->glossary_length >= VALIDATED_GLOSSARY_REUSE_MIN_PREVIOUS_BYTES) {
            while (status > 0 && row_count < metas_capacity) {
                row_end = parse_adjacent_variant(src, source.end, source.position, &rows[row_count]);
                if (row_end == 0u) { break; }
                const int32_t variant_status = intern_fused_keys(
                    src, rows, row_count, metas_capacity, 0u, experiment_mask, experiment_stats,
                    strings, strings_capacity, string_lengths, string_offsets, string_hashes,
                    string_hash_table, string_hash_table_size, expression_indexes, reading_indexes,
                    reading_equals, &strings_cursor, &string_unique_count, row_count_ptr, 1);
                if (variant_status != 0) { return variant_status; }
                const uint32_t previous = row_count - 1u;
                if (glossary_witnesses != 0) { glossary_witnesses[row_count] = previous; }
                ++total_witness_hits;
                if (experiment_stats != 0) { ++experiment_stats[1]; }
                glossary_reuse_probe_budget = VALIDATED_GLOSSARY_REUSE_PROBE_BUDGET;
                scores[row_count] = scores[previous];
                sequences[row_count] = sequences[previous];
                recent_content_signatures[row_count % RECENT_CONTENT_DEDUP_WINDOW] =
                    recent_content_signatures[previous % RECENT_CONTENT_DEDUP_WINDOW];
                __builtin_memcpy(row_meta + row_count * 4u, row_meta + previous * 4u, 16u);
                unique_indexes[row_count] = unique_indexes[previous];
                ++recent_content_hits;
                ++row_count;
                status = next_term_row(&source, row_end);
            }
        }
#endif
    }
    if (status < 0) { return -1; }
    *(uint32_t*)(uintptr_t)unique_count_ptr = unique_count;
    *(uint32_t*)(uintptr_t)row_count_ptr = row_count;
    *(uint32_t*)(uintptr_t)string_unique_count_ptr = string_unique_count;
    *(uint32_t*)(uintptr_t)string_bytes_count_ptr = strings_cursor;
    *(uint32_t*)(uintptr_t)recent_content_hits_ptr = recent_content_hits;
    // Publish only after every bank has passed validation. Older callers omit
    // this optional output pointer and retain their per-row hint scan.
    if (media_hint_present_ptr != 0u) {
        *(uint32_t*)(uintptr_t)media_hint_present_ptr =
            4u | (media_hint_present != 0u ? 1u : 0u) | (media_hint_late_duplicate << 1u);
    }
    if (defer_source_crc && row_count != 0u) {
        uint32_t reused_bytes = 0u;
        uint32_t reused_glossaries = 0u;
        if (source_crc_compute_post_parse(
            src, json_len, source.spans, bank_count,
            (uint32_t*)(uintptr_t)source_crc_results_ptr,
            rows, glossary_witnesses, row_count, total_witness_hits,
            &reused_bytes, &reused_glossaries
        )) {
            source_crc_receipt = (SourceCrcReceipt){
                source_crc_epoch, json_ptr, json_len, bank_spans_ptr, bank_count,
                source_crc_signatures_ptr, metas_ptr, row_count, glossary_witnesses_ptr,
                source_crc_results_ptr, reused_bytes, reused_glossaries
            };
            /* Publish last: partial parsing, output traps, and tail failures must
             * leave the ordinary full-source verifier available. */
            source_crc_receipt_ready = 1u;
        }
    }
    return (int32_t)cursor;
}

/* Segment compaction consumes only parser-owned columns. Each call revalidates
 * the source arena and row references; the next call resets dirty remap scratch.
 * The caller reuses ONE segment arena rather than retaining per-run WASM slabs. */
__attribute__((visibility("default")))
int32_t compact_term_lookup_keys(
    uint32_t strings_ptr, uint32_t strings_length,
    uint32_t lengths_ptr, uint32_t offsets_ptr, uint32_t hashes_ptr, uint32_t key_count,
    uint32_t expressions_ptr, uint32_t readings_ptr, uint32_t equals_ptr, uint32_t row_count,
    uint32_t remap_ptr, uint32_t out_lengths_ptr, uint32_t out_offsets_ptr,
    uint32_t out_hashes_ptr, uint32_t out_expressions_ptr, uint32_t out_readings_ptr,
    uint32_t out_strings_ptr, uint32_t out_strings_capacity, uint32_t out_key_capacity,
    uint32_t info_ptr
) {
    if (row_count == 0u || row_count >= 0xffffu || key_count == 0u ||
        out_key_capacity >= 0xffffu || strings_ptr == 0u || lengths_ptr == 0u ||
        offsets_ptr == 0u || hashes_ptr == 0u || expressions_ptr == 0u || readings_ptr == 0u ||
        equals_ptr == 0u || remap_ptr == 0u || info_ptr == 0u ||
        out_lengths_ptr == 0u || out_offsets_ptr == 0u || out_hashes_ptr == 0u ||
        out_expressions_ptr == 0u || out_readings_ptr == 0u || out_strings_ptr == 0u ||
        key_count > UINT32_MAX / sizeof(uint32_t)) { return -1; }
    const uint8_t* strings = (const uint8_t*)(uintptr_t)strings_ptr;
    const uint16_t* lengths = (const uint16_t*)(uintptr_t)lengths_ptr;
    const uint32_t* offsets = (const uint32_t*)(uintptr_t)offsets_ptr;
    const uint32_t* hashes = (const uint32_t*)(uintptr_t)hashes_ptr;
    const uint32_t* expressions = (const uint32_t*)(uintptr_t)expressions_ptr;
    const uint32_t* readings = (const uint32_t*)(uintptr_t)readings_ptr;
    const uint8_t* equals = (const uint8_t*)(uintptr_t)equals_ptr;
    uint16_t* remap = (uint16_t*)(uintptr_t)remap_ptr;
    uint16_t* out_lengths = (uint16_t*)(uintptr_t)out_lengths_ptr;
    uint32_t* out_offsets = (uint32_t*)(uintptr_t)out_offsets_ptr;
    uint32_t* out_hashes = (uint32_t*)(uintptr_t)out_hashes_ptr;
    uint32_t* out_expressions = (uint32_t*)(uintptr_t)out_expressions_ptr;
    uint32_t* out_readings = (uint32_t*)(uintptr_t)out_readings_ptr;
    uint8_t* out_strings = (uint8_t*)(uintptr_t)out_strings_ptr;
    uint32_t* info = (uint32_t*)(uintptr_t)info_ptr;
    uint32_t expected = 0u;
    for (uint32_t key = 0u; key < key_count; ++key) {
        if (offsets[key] != expected || expected > strings_length || lengths[key] > strings_length - expected) { return -2; }
        expected += lengths[key];
    }
    if (expected != strings_length) { return -2; }
    memset(remap, 0, key_count * sizeof(uint16_t));
    uint32_t count = 0u, cursor = 0u;
    for (uint32_t row = 0u; row < row_count; ++row) {
        if (equals[row] > 1u) { return -3; }
        const uint32_t expr_key = expressions[row];
        if (expr_key >= key_count || lengths[expr_key] == 0u) { return -3; }
        uint32_t expr_mapped = remap[expr_key];
        if (expr_mapped == 0u) {
            const uint32_t klen = lengths[expr_key];
            const uint32_t koff = offsets[expr_key];
            if (count >= out_key_capacity || klen > out_strings_capacity - cursor) { return -4; }
            out_lengths[count] = (uint16_t)klen;
            out_offsets[count] = cursor;
            out_hashes[count] = hashes[expr_key];
            if (klen <= 8u && out_strings_capacity - cursor >= 8u && strings_length - koff >= 8u) {
                __builtin_memcpy(out_strings + cursor, strings + koff, 8u);
            } else {
                copy_term_span(out_strings + cursor, strings + koff, klen);
            }
            cursor += klen;
            expr_mapped = ++count;
            remap[expr_key] = (uint16_t)expr_mapped;
        }
        const uint32_t expr_out = expr_mapped - 1u;
        out_expressions[row] = expr_out;
        if (equals[row] != 0u) {
            out_readings[row] = expr_out;
            continue;
        }
        const uint32_t read_key = readings[row];
        if (read_key >= key_count || lengths[read_key] == 0u) { return -3; }
        uint32_t read_mapped = remap[read_key];
        if (read_mapped == 0u) {
            const uint32_t klen = lengths[read_key];
            const uint32_t koff = offsets[read_key];
            if (count >= out_key_capacity || klen > out_strings_capacity - cursor) { return -4; }
            out_lengths[count] = (uint16_t)klen;
            out_offsets[count] = cursor;
            out_hashes[count] = hashes[read_key];
            if (klen <= 8u && out_strings_capacity - cursor >= 8u && strings_length - koff >= 8u) {
                __builtin_memcpy(out_strings + cursor, strings + koff, 8u);
            } else {
                copy_term_span(out_strings + cursor, strings + koff, klen);
            }
            cursor += klen;
            read_mapped = ++count;
            remap[read_key] = (uint16_t)read_mapped;
        }
        out_readings[row] = read_mapped - 1u;
    }
    info[0] = cursor;
    return (int32_t)count;
}

__attribute__((visibility("default")))
int32_t build_term_lookup_filter(
    uint32_t hashes_ptr,
    uint32_t key_count,
    uint32_t out_words_ptr,
    uint32_t out_word_capacity
) {
    if (key_count == 0u || key_count >= 0xffffu || hashes_ptr == 0u || out_words_ptr == 0u) {
        return 0;
    }
    const uint32_t word_count = (key_count * 20u + 31u) >> 5u;
    if (out_word_capacity < 1u + word_count) { return 0; }
    const uint32_t* const hashes = (const uint32_t*)(uintptr_t)hashes_ptr;
    uint32_t* const words = (uint32_t*)(uintptr_t)out_words_ptr;
    memset(words, 0, (1u + word_count) * sizeof(uint32_t));
    words[0] = key_count;
    const uint64_t wc64 = (uint64_t)word_count;
    for (uint32_t i = 0u; i < key_count; ++i) {
        const uint32_t hash = hashes[i];
        const uint32_t word = (uint32_t)(((uint64_t)(hash & 0xfffffu) * wc64) >> 20u);
        const uint32_t idx = hash >> 20u;
        const uint32_t mask =
            (1u << (idx & 7u)) |
            (1u << (8u + ((idx >> 3u) & 7u))) |
            (1u << (16u + ((idx >> 6u) & 7u))) |
            (1u << (24u + (idx >> 9u)));
        words[1u + word] |= mask;
        const uint32_t h2 = (hash ^ (hash >> 16u)) * 0x85ebca6bu;
        const uint32_t word2 = (uint32_t)(((uint64_t)(h2 & 0xfffffu) * wc64) >> 20u);
        words[1u + word2] |= (1u << ((h2 >> 20u) & 15u)) | (1u << (16u + ((h2 >> 24u) & 7u))) | (1u << (24u + ((h2 >> 27u) & 7u)));
        const uint32_t h3 = (h2 ^ (h2 >> 13u)) * 0xc2b2ae35u;
        const uint32_t word3 = (uint32_t)(((uint64_t)(h3 & 0xfffffu) * wc64) >> 20u);
        words[1u + word3] |= (1u << ((h3 >> 20u) & 15u)) | (1u << (16u + ((h3 >> 24u) & 7u))) | (1u << (24u + ((h3 >> 27u) & 7u)));
        const uint32_t h4 = (h3 ^ (h3 >> 16u)) * 0x27d4eb2du;
        const uint32_t word4 = (uint32_t)(((uint64_t)(h4 & 0xfffffu) * wc64) >> 20u);
        words[1u + word4] |= (1u << ((h4 >> 20u) & 31u)) | (1u << ((h4 >> 25u) & 31u));
    }
    return (int32_t)(1u + word_count);
}

/* Encodes MRF5 packed record fields (offset runs, reference runs, and
 * raw-block-v4/v5 inline block runs when bit 31 of block_count is set)
 * directly inside the parser worker WASM instance. Output is bit-identical to
 * JS encodePrecompressedPackedRecordFields.
 * Returns: >0 byte length on success, 0 if ineligible / fallback to JS. */
__attribute__((visibility("default")))
int32_t encode_precompressed_packed_record_fields(
    uint32_t row_count,
    uint32_t unique_count,
    uint32_t block_count,
    uint32_t unique_index_list_ptr,
    uint32_t unique_lengths_ptr,
    uint32_t block_start_indexes_ptr,
    uint32_t score_list_ptr,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t scratch_ptr
) {
    enum {
        MRF5_MAGIC_P = 0x3546524du,
        MRF5_HEADER_P = 28u,
        MRF5_FORMAT_P = 5u,
        MRF5_FLAG_UNIFORM_SCORE_P = 1u,
        MRF5_FLAG_U8_SCORE_KEYS_P = 2u,
        MRF5_FLAG_REF_RUNS_P = 4u,
        MRF5_FLAG_OFFSET_RUNS_P = 8u,
        MRF5_FLAG_U8_LENGTHS_P = 16u,
        MRF5_FLAG_INLINE_BLOCK_RUNS_P = 32u,
        MRF5_FLAG_UNIT_LENGTHS_P = 64u,
        MRF5_REF_RUN_MAX_LEN_P = 32768u,
        MRF5_INLINE_BLOCK_RUN_MAX_LEN_P = 256u,
        MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN_P = 65536u,
        MRF5_MAX_OFFSET_DELTA_P = 0xfffffffeu,
        MRF5_MAX_PACKED_BYTES_P = 512u * 1024u,
        MRF5_SCORE_HASH_SIZE_P = 4096u,
        MRF5_SCORE_HASH_MASK_P = 4095u,
        MRF5_SCORE_HASH_MAX_LOAD_P = 2048u,
        PACKED_BLOCK_HEADER_BYTES_P = 16u,
        PACKED_BLOCK_REF_BYTES_P = 4u,
        PACKED_BLOCK_MAX_GROUP_ENTRIES_P = 4096u,
        INLINE_BLOCK_MAX_BATCH_BLOCKS_P = 4095u,
        INLINE_BLOCK_MAX_ENTRY_OFFSET_P = 0xfffffu,
    };
    const uint32_t inline_block_offsets = (block_count & 0x80000000u) != 0u ? 1u : 0u;
    const uint32_t unit_lengths_flag = (block_count & 0x40000000u) != 0u ? 1u : 0u;
    const uint32_t actual_block_count = block_count & 0x3fffffffu;
    if (
        row_count < 512u || row_count >= MRF5_MAX_PACKED_BYTES_P || unique_count == 0u || actual_block_count == 0u ||
        (inline_block_offsets != 0u && actual_block_count > INLINE_BLOCK_MAX_BATCH_BLOCKS_P) ||
        unique_index_list_ptr == 0u || (unit_lengths_flag == 0u && unique_lengths_ptr == 0u) ||
        block_start_indexes_ptr == 0u || score_list_ptr == 0u ||
        out_ptr == 0u || scratch_ptr == 0u
    ) {
        return 0;
    }

    const uint32_t* const unique_index_list = (const uint32_t*)(uintptr_t)unique_index_list_ptr;
    const uint32_t* const unique_lengths = unit_lengths_flag != 0u ? 0 : (const uint32_t*)(uintptr_t)unique_lengths_ptr;
    const uint32_t* const block_start_indexes = (const uint32_t*)(uintptr_t)block_start_indexes_ptr;
    const int32_t* const score_list = (const int32_t*)(uintptr_t)score_list_ptr;
    uint8_t* const out = (uint8_t*)(uintptr_t)out_ptr;

    uint32_t min_len = unit_lengths_flag != 0u ? 1u : 0xffffffffu;
    uint32_t max_len = unit_lengths_flag != 0u ? 1u : 0u;
    if (unit_lengths_flag == 0u) {
        for (uint32_t u = 0u; u < unique_count; ++u) {
            const uint32_t len = unique_lengths[u];
            if (len >= 0xffffu) { return 0; }
            if (len < min_len) { min_len = len; }
            if (len > max_len) { max_len = len; }
        }
    }

    uint32_t* const delta_offsets = (uint32_t*)(uintptr_t)scratch_ptr;
    uint16_t* const score_keys = (uint16_t*)(delta_offsets + unique_count);
    uint8_t* const score_scratch = (uint8_t*)score_keys + align4(row_count * 2u);
    int32_t* const score_hash_keys = (int32_t*)score_scratch;
    uint16_t* const score_hash_vals = (uint16_t*)(score_hash_keys + MRF5_SCORE_HASH_SIZE_P);
    int32_t* const scores_buf = (int32_t*)(score_hash_vals + MRF5_SCORE_HASH_SIZE_P);

    if (block_start_indexes[0] != 0u || block_start_indexes[actual_block_count] != unique_count) { return 0; }
    if (inline_block_offsets != 0u) {
        for (uint32_t b = 0u; b < actual_block_count; ++b) {
            const uint32_t block_start = block_start_indexes[b];
            const uint32_t block_end = block_start_indexes[b + 1u];
            if (block_end <= block_start || block_end > unique_count) { return 0; }
            if (unit_lengths_flag != 0u) {
                const uint32_t block_len = block_end - block_start;
                if (block_len - 1u > INLINE_BLOCK_MAX_ENTRY_OFFSET_P) { return 0; }
                const uint32_t block_hi = b << 20u;
                for (uint32_t i = block_start; i < block_end; ++i) {
                    delta_offsets[i] = block_hi | (i - block_start);
                }
            } else {
                uint64_t block_len = 0ull;
                for (uint32_t i = block_start; i < block_end; ++i) {
                    block_len += (uint64_t)unique_lengths[i];
                }
                uint64_t entry_off = 0ull;
                for (uint32_t i = block_start; i < block_end; ++i) {
                    const uint64_t encoded_off = (entry_off == block_len) ? 0ull : entry_off;
                    if (encoded_off > (uint64_t)INLINE_BLOCK_MAX_ENTRY_OFFSET_P) { return 0; }
                    delta_offsets[i] = (b << 20u) | (uint32_t)encoded_off;
                    entry_off += (uint64_t)unique_lengths[i];
                }
            }
        }
    } else {
        uint64_t rel_off = 0ull;
        int first_group = 1;
        for (uint32_t b = 0u; b < actual_block_count; ++b) {
            const uint32_t block_start = block_start_indexes[b];
            const uint32_t block_end = block_start_indexes[b + 1u];
            if (block_end <= block_start || block_end > unique_count) { return 0; }
            for (uint32_t gs = block_start; gs < block_end; gs += PACKED_BLOCK_MAX_GROUP_ENTRIES_P) {
                uint32_t ge = gs + PACKED_BLOCK_MAX_GROUP_ENTRIES_P;
                if (ge > block_end) { ge = block_end; }
                if (first_group) {
                    first_group = 0;
                } else {
                    rel_off += PACKED_BLOCK_HEADER_BYTES_P;
                }
                for (uint32_t i = gs; i < ge; ++i, rel_off += PACKED_BLOCK_REF_BYTES_P) {
                    if (rel_off > (uint64_t)MRF5_MAX_OFFSET_DELTA_P) { return 0; }
                    delta_offsets[i] = (uint32_t)rel_off;
                }
            }
        }
    }

    uint32_t score_count = 1u;
    const int32_t first_score = score_list[0];
    scores_buf[0] = first_score;
    uint32_t first_diff = 1u;
    while (first_diff < row_count && score_list[first_diff] == first_score) { ++first_diff; }
    if (first_diff < row_count) {
        memset(score_keys, 0, first_diff * sizeof(uint16_t));
        memset(score_hash_vals, 0, MRF5_SCORE_HASH_SIZE_P * sizeof(uint16_t));
        uint32_t used_count = 1u;
        const uint32_t first_slot = (((uint32_t)first_score * 0x9e3779b1u) >> 20u) & MRF5_SCORE_HASH_MASK_P;
        score_hash_keys[first_slot] = first_score;
        score_hash_vals[first_slot] = 1u;
        int32_t last_score = first_score;
        uint16_t last_key = 0u;
        for (uint32_t i = first_diff; i < row_count; ++i) {
            const int32_t score = score_list[i];
            if (score == last_score) {
                score_keys[i] = last_key;
                continue;
            }
            uint32_t slot = (((uint32_t)score * 0x9e3779b1u) >> 20u) & MRF5_SCORE_HASH_MASK_P;
            uint16_t key = 0u;
            for (;;) {
                const uint16_t stored = score_hash_vals[slot];
                if (stored == 0u) {
                    if (used_count >= MRF5_SCORE_HASH_MAX_LOAD_P) { return 0; }
                    key = (uint16_t)score_count;
                    scores_buf[score_count++] = score;
                    score_hash_keys[slot] = score;
                    score_hash_vals[slot] = (uint16_t)(key + 1u);
                    ++used_count;
                    break;
                }
                if (score_hash_keys[slot] == score) {
                    key = (uint16_t)(stored - 1u);
                    break;
                }
                slot = (slot + 1u) & MRF5_SCORE_HASH_MASK_P;
            }
            last_score = score;
            last_key = key;
            score_keys[i] = key;
        }
    }

    const uint32_t compact_byte_length = 16u + score_count * 4u + row_count * 8u;
    if (score_count >= 0xffffu || compact_byte_length >= row_count * 12u) { return 0; }
    uint32_t max_byte_length = compact_byte_length < MRF5_MAX_PACKED_BYTES_P ? compact_byte_length : MRF5_MAX_PACKED_BYTES_P;
    if (out_capacity < max_byte_length) { max_byte_length = out_capacity; }

    const uint32_t use_unit_lengths = (min_len == 1u && max_len == 1u) ? 1u : 0u;
    const uint32_t use_u8_lengths = (use_unit_lengths == 0u && max_len <= 255u) ? 1u : 0u;
    const uint32_t uniform_score = score_count == 1u ? 1u : 0u;
    const uint32_t u8_scores = (!uniform_score && score_count <= 256u) ? 1u : 0u;
    const uint32_t score_key_bytes = uniform_score ? 0u : align4(u8_scores ? row_count : row_count * 2u);

    for (uint32_t i = 0u; i < row_count; ++i) {
        if (unique_index_list[i] >= unique_count) { return 0; }
    }

    if ((uint64_t)unique_count * 2ull <= (uint64_t)row_count && unique_count < 0xffffu) {
        const uint32_t ref_lengths_bytes = align4(unique_count * 2u);
        const uint32_t ref_base_bytes = MRF5_HEADER_P + score_count * 4u + unique_count * 4u + ref_lengths_bytes + score_key_bytes;
        if (max_byte_length > ref_base_bytes + 4u) {
            const uint32_t ref_max_runs = (max_byte_length - 1u - ref_base_bytes) / 4u;
            const uint32_t runs_offset = MRF5_HEADER_P + score_count * 4u + unique_count * 4u + ref_lengths_bytes;
            uint32_t* const ref_runs_out = (uint32_t*)(out + runs_offset);
            uint32_t run_count = 0u;
            uint32_t i = 0u;
            int ref_ok = 1;
            while (i < row_count) {
                if (run_count >= ref_max_runs) { ref_ok = 0; break; }
                const uint32_t start_ref = unique_index_list[i];
                uint32_t j = i + 1u;
                uint32_t mode = 0u;
                if (j < row_count && unique_index_list[j] == start_ref) {
                    const uint32_t limit = (row_count - i < MRF5_REF_RUN_MAX_LEN_P) ? row_count : (i + MRF5_REF_RUN_MAX_LEN_P);
                    ++j;
                    while (j < limit && unique_index_list[j] == start_ref) { ++j; }
                } else if (j < row_count && unique_index_list[j] == start_ref + 1u) {
                    mode = 1u;
                    const uint32_t limit = (row_count - i < MRF5_REF_RUN_MAX_LEN_P) ? row_count : (i + MRF5_REF_RUN_MAX_LEN_P);
                    uint32_t expected = start_ref + 2u;
                    ++j;
                    while (j < limit && unique_index_list[j] == expected) {
                        ++expected;
                        ++j;
                    }
                }
                const uint32_t run_len = j - i;
                ref_runs_out[run_count++] = start_ref | (mode << 16u) | ((run_len - 1u) << 17u);
                i = j;
            }
            const uint32_t byte_length = ref_base_bytes + run_count * 4u;
            if (ref_ok && byte_length < max_byte_length) {
                const uint32_t flags =
                    MRF5_FLAG_REF_RUNS_P |
                    (uniform_score ? MRF5_FLAG_UNIFORM_SCORE_P : (u8_scores ? MRF5_FLAG_U8_SCORE_KEYS_P : 0u));
                uint32_t* const header = (uint32_t*)out;
                header[0] = MRF5_MAGIC_P;
                header[1] = row_count;
                header[2] = score_count;
                header[3] = MRF5_FORMAT_P;
                header[4] = flags;
                header[5] = unique_count;
                header[6] = run_count;

                uint32_t cursor = MRF5_HEADER_P;
                int32_t* const out_scores = (int32_t*)(out + cursor);
                for (uint32_t s = 0u; s < score_count; ++s) { out_scores[s] = scores_buf[s]; }
                cursor += score_count * 4u;

                uint32_t* const out_offsets = (uint32_t*)(out + cursor);
                for (uint32_t u = 0u; u < unique_count; ++u) { out_offsets[u] = delta_offsets[u]; }
                cursor += unique_count * 4u;

                uint16_t* const out_ref_lens = (uint16_t*)(out + cursor);
                if (unit_lengths_flag != 0u) {
                    for (uint32_t u = 0u; u < unique_count; ++u) { out_ref_lens[u] = 1u; }
                } else {
                    for (uint32_t u = 0u; u < unique_count; ++u) { out_ref_lens[u] = (uint16_t)unique_lengths[u]; }
                }
                for (uint32_t p = unique_count * 2u; p < ref_lengths_bytes; ++p) { out[cursor + p] = 0u; }
                cursor += ref_lengths_bytes;

                cursor += run_count * 4u;
                if (!uniform_score) {
                    if (u8_scores) {
                        uint8_t* const dst_sk = out + cursor;
                        for (uint32_t r = 0u; r < row_count; ++r) { dst_sk[r] = (uint8_t)score_keys[r]; }
                        for (uint32_t p = row_count; p < score_key_bytes; ++p) { dst_sk[p] = 0u; }
                    } else {
                        uint16_t* const dst_sk = (uint16_t*)(out + cursor);
                        for (uint32_t r = 0u; r < row_count; ++r) { dst_sk[r] = score_keys[r]; }
                        for (uint32_t p = row_count * 2u; p < score_key_bytes; ++p) { out[cursor + p] = 0u; }
                    }
                }
                return (int32_t)byte_length;
            }
        }
    }

    const uint32_t lengths_bytes = use_unit_lengths != 0u ? 0u : align4(use_u8_lengths ? row_count : row_count * 2u);
    const uint32_t base_bytes = MRF5_HEADER_P + score_count * 4u + lengths_bytes + score_key_bytes;
    if (max_byte_length <= base_bytes + 1u) { return 0; }
    const uint32_t max_runs = (max_byte_length - 1u - base_bytes) / 8u;
    if (max_runs == 0u) { return 0; }

    uint32_t* const runs_out = (uint32_t*)(out + MRF5_HEADER_P + score_count * 4u);
    uint32_t run_count = 0u;
    uint32_t i = 0u;
    while (i < row_count) {
        if (run_count >= max_runs) { return 0; }
        const uint32_t start_delta = delta_offsets[unique_index_list[i]];
        uint32_t j = i + 1u;
        uint32_t mode = 0u;
        if (j < row_count) {
            const uint32_t d1 = delta_offsets[unique_index_list[j]];
            if (d1 == start_delta) {
                ++j;
                while (j < row_count && delta_offsets[unique_index_list[j]] == start_delta) { ++j; }
            } else if (inline_block_offsets != 0u) {
                const uint32_t len0 = unit_lengths_flag != 0u ? 1u : unique_lengths[unique_index_list[i]];
                const uint32_t block_hi = start_delta >> 20u;
                const uint32_t next_in_block = (start_delta & INLINE_BLOCK_MAX_ENTRY_OFFSET_P) + len0;
                if (
                    next_in_block <= INLINE_BLOCK_MAX_ENTRY_OFFSET_P &&
                    d1 == ((block_hi << 20u) | next_in_block)
                ) {
                    mode = 1u;
                    const uint32_t inline_max = use_unit_lengths != 0u ? MRF5_INLINE_BLOCK_UNIT_RUN_MAX_LEN_P : MRF5_INLINE_BLOCK_RUN_MAX_LEN_P;
                    const uint32_t limit = (row_count - i < inline_max) ?
                        row_count :
                        (i + inline_max);
                    if (unit_lengths_flag != 0u) {
                        uint32_t cur_in_block = next_in_block + 1u;
                        ++j;
                        const uint32_t base_hi = block_hi << 20u;
                        while (j < limit && cur_in_block <= INLINE_BLOCK_MAX_ENTRY_OFFSET_P) {
                            if (delta_offsets[unique_index_list[j]] != (base_hi | cur_in_block)) { break; }
                            ++cur_in_block;
                            ++j;
                        }
                    } else {
                        uint32_t cur_in_block = next_in_block + unique_lengths[unique_index_list[j]];
                        ++j;
                        while (j < limit && cur_in_block <= INLINE_BLOCK_MAX_ENTRY_OFFSET_P) {
                            const uint32_t uj = unique_index_list[j];
                            if (delta_offsets[uj] != ((block_hi << 20u) | cur_in_block)) { break; }
                            cur_in_block += unique_lengths[uj];
                            ++j;
                        }
                    }
                }
            } else if (d1 == start_delta + 4u && start_delta <= MRF5_MAX_OFFSET_DELTA_P - 4u) {
                mode = 1u;
                uint64_t expected = (uint64_t)start_delta + 8ull;
                ++j;
                while (j < row_count && expected <= (uint64_t)MRF5_MAX_OFFSET_DELTA_P && (uint64_t)delta_offsets[unique_index_list[j]] == expected) {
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
        MRF5_FLAG_OFFSET_RUNS_P |
        (inline_block_offsets != 0u ? MRF5_FLAG_INLINE_BLOCK_RUNS_P : 0u) |
        (use_unit_lengths != 0u ? MRF5_FLAG_UNIT_LENGTHS_P : (use_u8_lengths ? MRF5_FLAG_U8_LENGTHS_P : 0u)) |
        (uniform_score ? MRF5_FLAG_UNIFORM_SCORE_P : (u8_scores ? MRF5_FLAG_U8_SCORE_KEYS_P : 0u));

    uint32_t* const header = (uint32_t*)out;
    header[0] = MRF5_MAGIC_P;
    header[1] = row_count;
    header[2] = score_count;
    header[3] = MRF5_FORMAT_P;
    header[4] = flags;
    header[5] = 0u;
    header[6] = run_count;

    int32_t* const out_scores = (int32_t*)(out + MRF5_HEADER_P);
    for (uint32_t s = 0u; s < score_count; ++s) { out_scores[s] = scores_buf[s]; }

    uint32_t cursor = MRF5_HEADER_P + score_count * 4u + run_count * 8u;
    if (use_unit_lengths == 0u) {
        if (use_u8_lengths) {
            uint8_t* const dst_len = out + cursor;
            for (uint32_t r = 0u; r < row_count; ++r) {
                dst_len[r] = (uint8_t)unique_lengths[unique_index_list[r]];
            }
            for (uint32_t p = row_count; p < lengths_bytes; ++p) { dst_len[p] = 0u; }
        } else {
            uint16_t* const dst_len = (uint16_t*)(out + cursor);
            for (uint32_t r = 0u; r < row_count; ++r) {
                dst_len[r] = (uint16_t)unique_lengths[unique_index_list[r]];
            }
            for (uint32_t p = row_count * 2u; p < lengths_bytes; ++p) { out[cursor + p] = 0u; }
        }
        cursor += lengths_bytes;
    }

    if (!uniform_score) {
        if (u8_scores) {
            uint8_t* const dst_sk = out + cursor;
            for (uint32_t r = 0u; r < row_count; ++r) { dst_sk[r] = (uint8_t)score_keys[r]; }
            for (uint32_t p = row_count; p < score_key_bytes; ++p) { dst_sk[p] = 0u; }
        } else {
            uint16_t* const dst_sk = (uint16_t*)(out + cursor);
            for (uint32_t r = 0u; r < row_count; ++r) { dst_sk[r] = score_keys[r]; }
            for (uint32_t p = row_count * 2u; p < score_key_bytes; ++p) { out[cursor + p] = 0u; }
        }
    }
    return (int32_t)byte_length;
}

/* Fused native MRF5 -> MRF7 (LZ4) encoder + XXH32 checksum in one WASM call.
 * Writes [total_bytes, format (5 or 7), xxh32_hash] into out_summary_ptr.
 * Returns 1 on success, 0 on failure. */
__attribute__((visibility("default")))
int32_t encode_precompressed_packed_record_fields_lz4(
    uint32_t row_count,
    uint32_t unique_count,
    uint32_t block_count,
    uint32_t unique_index_list_ptr,
    uint32_t unique_lengths_ptr,
    uint32_t block_start_indexes_ptr,
    uint32_t score_list_ptr,
    uint32_t mrf5_ptr,
    uint32_t mrf5_capacity,
    uint32_t scratch_ptr,
    uint32_t out_ptr,
    uint32_t out_capacity,
    uint32_t out_summary_ptr
) {
    enum {
        MRF7_MAGIC_P = 0x3746524du,
        MRF7_HEADER_P = 20u,
        MRF7_FORMAT_P = 7u,
        MRF5_FORMAT_P = 5u,
        MRF7_MIN_RAW_BYTES_P = 1024u,
    };
    if (mrf5_ptr == 0u || out_ptr == 0u || out_summary_ptr == 0u) { return 0; }
    const int32_t mrf5_len_i = encode_precompressed_packed_record_fields(
        row_count,
        unique_count,
        block_count,
        unique_index_list_ptr,
        unique_lengths_ptr,
        block_start_indexes_ptr,
        score_list_ptr,
        mrf5_ptr,
        mrf5_capacity,
        scratch_ptr
    );
    if (mrf5_len_i <= 0) { return 0; }
    const uint32_t mrf5_len = (uint32_t)mrf5_len_i;
    const uint8_t* const mrf5 = (const uint8_t*)(uintptr_t)mrf5_ptr;
    uint8_t* const out = (uint8_t*)(uintptr_t)out_ptr;
    uint32_t* const summary = (uint32_t*)(uintptr_t)out_summary_ptr;

    if (mrf5_len >= MRF7_MIN_RAW_BYTES_P && out_capacity >= MRF7_HEADER_P + mrf5_len) {
        const uint32_t comp_len = term_lookup_lz4_compress(
            mrf5,
            mrf5_len,
            out + MRF7_HEADER_P,
            mrf5_len - 1u
        );
        const uint32_t padded_comp = align4(comp_len);
        const uint32_t total_len = MRF7_HEADER_P + padded_comp;
        if (
            comp_len > 0u &&
            comp_len < mrf5_len &&
            total_len + 64u < mrf5_len &&
            total_len <= out_capacity
        ) {
            uint32_t* const hdr = (uint32_t*)out;
            hdr[0] = MRF7_MAGIC_P;
            hdr[1] = row_count;
            hdr[2] = mrf5_len;
            hdr[3] = MRF7_FORMAT_P;
            hdr[4] = comp_len;
            for (uint32_t p = MRF7_HEADER_P + comp_len; p < total_len; ++p) { out[p] = 0u; }
            summary[0] = total_len;
            summary[1] = MRF7_FORMAT_P;
            summary[2] = hash_term_lookup_index_section(out_ptr, total_len);
            return 1;
        }
    }
    if (mrf5_len > out_capacity) { return 0; }
    __builtin_memcpy(out, mrf5, mrf5_len);
    summary[0] = mrf5_len;
    summary[1] = MRF5_FORMAT_P;
    summary[2] = hash_term_lookup_index_section(out_ptr, mrf5_len);
    return 1;
}

/* Single-pass validation, block partitioning, and contiguous-run coalescing
 * for group-local unique term content spans (bit-identical to JS worker loop).
 * Returns 1 on success, 0 on validation failure. */
__attribute__((visibility("default")))
int32_t pack_precompressed_content_spans(
    uint32_t content_meta_ptr,
    uint32_t content_meta_u32_len,
    uint32_t unique_row_indexes_ptr,
    uint32_t unique_count,
    uint32_t use_unique_meta,
    uint32_t source_byte_length,
    uint32_t target_bytes,
    uint32_t run_capacity,
    uint32_t out_unique_lengths_ptr,
    uint32_t out_unique_hash1s_ptr,
    uint32_t out_unique_hash2s_ptr,
    uint32_t out_run_offsets_ptr,
    uint32_t out_run_lengths_ptr,
    uint32_t out_block_starts_ptr,
    uint32_t out_block_lengths_ptr,
    uint32_t out_run_block_starts_ptr,
    uint32_t out_summary_ptr
) {
    if (
        content_meta_ptr == 0u || unique_count == 0u || target_bytes == 0u ||
        (use_unique_meta == 0u && unique_row_indexes_ptr == 0u) ||
        out_unique_lengths_ptr == 0u || out_unique_hash1s_ptr == 0u || out_unique_hash2s_ptr == 0u ||
        out_run_offsets_ptr == 0u || out_block_starts_ptr == 0u || out_block_lengths_ptr == 0u ||
        out_summary_ptr == 0u || (run_capacity > 0u && (out_run_lengths_ptr == 0u || out_run_block_starts_ptr == 0u))
    ) {
        return 0;
    }
    const uint32_t* const content_meta = (const uint32_t*)(uintptr_t)content_meta_ptr;
    const uint32_t* const unique_row_indexes = (const uint32_t*)(uintptr_t)unique_row_indexes_ptr;
    uint32_t* const unique_lengths = (uint32_t*)(uintptr_t)out_unique_lengths_ptr;
    uint32_t* const unique_hash1s = (uint32_t*)(uintptr_t)out_unique_hash1s_ptr;
    uint32_t* const unique_hash2s = (uint32_t*)(uintptr_t)out_unique_hash2s_ptr;
    uint32_t* const run_offsets = (uint32_t*)(uintptr_t)out_run_offsets_ptr;
    uint32_t* const run_lengths = (uint32_t*)(uintptr_t)out_run_lengths_ptr;
    uint32_t* const block_starts = (uint32_t*)(uintptr_t)out_block_starts_ptr;
    uint32_t* const block_lengths = (uint32_t*)(uintptr_t)out_block_lengths_ptr;
    uint32_t* const run_block_starts = (uint32_t*)(uintptr_t)out_run_block_starts_ptr;
    uint32_t* const summary = (uint32_t*)(uintptr_t)out_summary_ptr;

    int using_runs = run_capacity > 0u ? 1 : 0;
    uint32_t block_count = 0u;
    block_starts[0] = 0u;
    if (using_runs) { run_block_starts[0] = 0u; }
    uint32_t run_count = 0u;
    uint32_t run_end = 0u;
    uint32_t first_block_run = 0u;
    uint64_t block_bytes = 0u;
    uint64_t uncompressed_bytes = 0u;

    for (uint32_t u = 0u; u < unique_count; ++u) {
        const uint32_t row_idx = use_unique_meta ? u : unique_row_indexes[u];
        if (row_idx >= (content_meta_u32_len >> 2u)) { return 0; }
        const uint32_t meta_index = row_idx * 4u;
        const uint32_t offset = content_meta[meta_index];
        const uint32_t length = content_meta[meta_index + 1u];
        if (offset > source_byte_length || length > source_byte_length - offset) { return 0; }
        unique_lengths[u] = length;
        unique_hash1s[u] = content_meta[meta_index + 2u];
        unique_hash2s[u] = content_meta[meta_index + 3u];
        uncompressed_bytes += (uint64_t)length;
        if (block_bytes > 0u && block_bytes + (uint64_t)length > (uint64_t)target_bytes && length > 0u) {
            if (block_bytes > 0xffffffffu) { return 0; }
            block_lengths[block_count] = (uint32_t)block_bytes;
            ++block_count;
            block_starts[block_count] = u;
            if (using_runs) { run_block_starts[block_count] = run_count; }
            block_bytes = 0u;
            first_block_run = run_count;
        }
        block_bytes += (uint64_t)length;
        if (using_runs) {
            if (run_count > first_block_run && offset == run_end) {
                run_lengths[run_count - 1u] += length;
            } else if (run_count < run_capacity) {
                run_offsets[run_count] = offset;
                run_lengths[run_count] = length;
                ++run_count;
            } else {
                for (uint32_t k = 0u; k < u; ++k) {
                    const uint32_t prev_row = use_unique_meta ? k : unique_row_indexes[k];
                    run_offsets[k] = content_meta[prev_row * 4u];
                }
                run_offsets[u] = offset;
                using_runs = 0;
            }
            run_end = offset + length;
        } else {
            run_offsets[u] = offset;
        }
    }
    if (block_bytes == 0u || block_bytes > 0xffffffffu || uncompressed_bytes == 0u) { return 0; }
    block_lengths[block_count] = (uint32_t)block_bytes;
    ++block_count;
    block_starts[block_count] = unique_count;
    if (using_runs) { run_block_starts[block_count] = run_count; }
    summary[0] = block_count;
    summary[1] = using_runs ? run_count : unique_count;
    summary[2] = (uint32_t)using_runs;
    summary[3] = (uint32_t)(uncompressed_bytes & 0xffffffffu);
    summary[4] = (uint32_t)(uncompressed_bytes >> 32u);
    return 1;
}

static inline uint32_t mbc5_leb128_size(uint32_t v) {
    return v < 128u ? 1u : (v < 16384u ? 2u : 3u);
}

/* Lossless Compact UTF-8 Kana encoder:
 *   ASCII (0x00..0x7F)   -> verbatim (1 B)
 *   E3 81 [80..BF]       -> [80..BF] (1 B, Hiragana block)
 *   E3 82 [80..BF]       -> C0 [80..BF] (2 B, Katakana block 1)
 *   E3 83 [80..BF]       -> C1 [80..BF] (2 B, Katakana block 2)
 *   All other valid UTF-8 sequences are copied verbatim.
 *   Never emits 0x00 (unless src contains 0x00) and strictly length-non-increasing.
 * Returns encoded byte length (>= 0) or -1 on invalid/truncated UTF-8. */
static int block_has_kana_sample(
    const uint8_t* src,
    const uint32_t* entry_gloss_offs,
    const uint32_t* entry_gloss_lens,
    uint32_t block_entries,
    uint64_t gloss_bytes_total
) {
    if (gloss_bytes_total < 16384ull) { return 1; }
    const uint32_t stride = block_entries > 64u ? (block_entries >> 6u) : 1u;
    uint32_t sampled_bytes = 0u;
    uint32_t kana_bytes = 0u;
#if defined(__wasm_simd128__)
    const v128_t target_e3 = wasm_i8x16_splat((int8_t)0xe3);
#endif
    for (uint32_t e = 0u; e < block_entries; e += stride) {
        const uint8_t* const p = src + entry_gloss_offs[e];
        const uint32_t glen = entry_gloss_lens[e];
        const uint32_t scan_len = glen < 512u ? glen : 512u;
        sampled_bytes += scan_len;
        uint32_t j = 0u;
#if defined(__wasm_simd128__)
        for (; j + 16u <= scan_len; j += 16u) {
            const v128_t v = wasm_v128_load(p + j);
            uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, target_e3));
            while (mask != 0u) {
                const uint32_t bit = (uint32_t)__builtin_ctz(mask);
                const uint32_t pos = j + bit;
                if (glen - pos >= 3u) {
                    const uint8_t b1 = p[pos + 1u];
                    if (b1 == 0x81u || b1 == 0x82u || b1 == 0x83u) {
                        kana_bytes += 3u;
                    }
                }
                mask &= mask - 1u;
            }
        }
#endif
        for (; j + 3u <= scan_len; ++j) {
            if (p[j] == 0xe3u) {
                const uint8_t b1 = p[j + 1u];
                if (b1 == 0x81u || b1 == 0x82u || b1 == 0x83u) {
                    kana_bytes += 3u;
                }
            }
        }
    }
    return sampled_bytes > 0u && kana_bytes * 100u >= sampled_bytes * 12u ? 1 : 0;
}

static int32_t compact_kana_encode_utf8(const uint8_t* src, uint32_t src_len, uint8_t* dst) {
    uint32_t i = 0u;
    uint32_t out = 0u;
    while (i < src_len) {
        const uint8_t b0 = src[i];
        if (b0 < 0x80u) {
#if defined(__wasm_simd128__)
            while (i + 16u <= src_len) {
                const v128_t v = wasm_v128_load(src + i);
                if (wasm_i8x16_bitmask(v) != 0) { break; }
                wasm_v128_store(dst + out, v);
                i += 16u;
                out += 16u;
            }
#endif
            while (i + 8u <= src_len) {
                uint64_t w;
                __builtin_memcpy(&w, src + i, 8u);
                if ((w & UINT64_C(0x8080808080808080)) != 0ull) { break; }
                __builtin_memcpy(dst + out, &w, 8u);
                i += 8u;
                out += 8u;
            }
            while (i < src_len && src[i] < 0x80u) {
                dst[out++] = src[i++];
            }
            continue;
        }
        if (b0 >= 0xe1u && b0 <= 0xefu && b0 != 0xedu) {
#if defined(__wasm_simd128__)
            if (b0 == 0xe3u && i + 12u <= src_len) {
                const v128_t h_mask = wasm_u8x16_make(0xff, 0xff, 0xc0, 0xff, 0xff, 0xc0, 0xff, 0xff, 0xc0, 0xff, 0xff, 0xc0, 0, 0, 0, 0);
                const v128_t h_expect = wasm_u8x16_make(0xe3, 0x81, 0x80, 0xe3, 0x81, 0x80, 0xe3, 0x81, 0x80, 0xe3, 0x81, 0x80, 0, 0, 0, 0);
                const v128_t k_mask = wasm_u8x16_make(0xff, 0xfe, 0xc0, 0xff, 0xfe, 0xc0, 0xff, 0xfe, 0xc0, 0xff, 0xfe, 0xc0, 0, 0, 0, 0);
                const v128_t k_expect = wasm_u8x16_make(0xe3, 0x82, 0x80, 0xe3, 0x82, 0x80, 0xe3, 0x82, 0x80, 0xe3, 0x82, 0x80, 0, 0, 0, 0);
                const v128_t k_add = wasm_u8x16_make(0, 0x3e, 0, 0, 0x3e, 0, 0, 0x3e, 0, 0, 0x3e, 0, 0, 0, 0, 0);
                while (i + 12u <= src_len) {
                    const v128_t v = wasm_v128_load32_lane(src + i + 8u, wasm_v128_load64_zero(src + i), 2);
                    if (wasm_i8x16_all_true(wasm_i8x16_eq(wasm_v128_and(v, h_mask), h_expect))) {
                        const v128_t packed = wasm_i8x16_shuffle(v, v, 2, 5, 8, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
                        const uint32_t lane0 = wasm_u32x4_extract_lane(packed, 0);
                        __builtin_memcpy(dst + out, &lane0, 4u);
                        i += 12u;
                        out += 4u;
                        continue;
                    }
                    if (wasm_i8x16_all_true(wasm_i8x16_eq(wasm_v128_and(v, k_mask), k_expect))) {
                        const v128_t va = wasm_i8x16_add(v, k_add);
                        const v128_t packed = wasm_i8x16_shuffle(va, va, 1, 2, 4, 5, 7, 8, 10, 11, 0, 0, 0, 0, 0, 0, 0, 0);
                        const uint64_t lane0 = wasm_u64x2_extract_lane(packed, 0);
                        __builtin_memcpy(dst + out, &lane0, 8u);
                        i += 12u;
                        out += 8u;
                        continue;
                    }
                    break;
                }
                if (i >= src_len) { break; }
                const uint8_t nb0 = src[i];
                if (nb0 != b0) { continue; }
            } else if (b0 >= 0xe4u && b0 <= 0xecu && i + 12u <= src_len) {
                const v128_t cjk_base = wasm_u8x16_make(0xe4, 0x80, 0x80, 0xe4, 0x80, 0x80, 0xe4, 0x80, 0x80, 0xe4, 0x80, 0x80, 0, 0, 0, 0);
                const v128_t cjk_max = wasm_u8x16_make(8, 0x3f, 0x3f, 8, 0x3f, 0x3f, 8, 0x3f, 0x3f, 8, 0x3f, 0x3f, 0xff, 0xff, 0xff, 0xff);
                int progressed = 0;
                while (i + 12u <= src_len) {
                    const v128_t v = wasm_v128_load32_lane(src + i + 8u, wasm_v128_load64_zero(src + i), 2);
                    if (!wasm_i8x16_all_true(wasm_u8x16_le(wasm_i8x16_sub(v, cjk_base), cjk_max))) { break; }
                    uint64_t lo;
                    uint32_t hi;
                    __builtin_memcpy(&lo, src + i, 8u);
                    __builtin_memcpy(&hi, src + i + 8u, 4u);
                    __builtin_memcpy(dst + out, &lo, 8u);
                    __builtin_memcpy(dst + out + 8u, &hi, 4u);
                    i += 12u;
                    out += 12u;
                    progressed = 1;
                }
                if (progressed) { continue; }
            }
#endif
            if (i + 6u <= src_len) {
                uint32_t w0;
                uint16_t w1;
                __builtin_memcpy(&w0, src + i, 4u);
                __builtin_memcpy(&w1, src + i + 4u, 2u);
                if ((w0 & 0xffc0ffffu) == 0xe38081e3u && (w1 & 0xc0ffu) == 0x8081u) {
                    dst[out] = (uint8_t)(w0 >> 16u);
                    dst[out + 1u] = (uint8_t)(w1 >> 8u);
                    i += 6u;
                    out += 2u;
                    continue;
                }
                if ((w0 & 0xffc0feffu) == 0xe38082e3u && (w1 & 0xc0feu) == 0x8082u) {
                    dst[out] = (uint8_t)(((w0 >> 8u) & 0xffu) + 0x3eu);
                    dst[out + 1u] = (uint8_t)(w0 >> 16u);
                    dst[out + 2u] = (uint8_t)((w1 & 0xffu) + 0x3eu);
                    dst[out + 3u] = (uint8_t)(w1 >> 8u);
                    i += 6u;
                    out += 4u;
                    continue;
                }
                if (
                    (uint8_t)((w0 & 0xffu) - 0xe4u) <= 8u &&
                    (uint8_t)((w0 >> 24u) - 0xe4u) <= 8u &&
                    (w0 & 0x00c0c000u) == 0x00808000u &&
                    (w1 & 0xc0c0u) == 0x8080u
                ) {
                    __builtin_memcpy(dst + out, &w0, 4u);
                    __builtin_memcpy(dst + out + 4u, &w1, 2u);
                    i += 6u;
                    out += 6u;
                    continue;
                }
            }
            if (src_len - i < 3u) { return -1; }
            const uint8_t b1 = src[i + 1u];
            const uint8_t b2 = src[i + 2u];
            if ((((b1 ^ 0x80u) | (b2 ^ 0x80u)) & 0xc0u) != 0u) { return -1; }
            // Mixed keys change scripts frequently. Advance by zero for each
            // omitted byte so the next store replaces it within this triplet.
            const int compact = (b0 == 0xe3u) & ((uint32_t)(b1 - 0x81u) < 3u);
            dst[out] = b0;
            out += !compact;
            dst[out] = (uint8_t)(b1 + (compact ? 0x3eu : 0u));
            out += !(compact & (b1 == 0x81u));
            dst[out++] = b2;
            i += 3u;
            continue;
        }
        if (b0 == 0xe0u || b0 == 0xedu) {
            if (src_len - i < 3u) { return -1; }
            const uint8_t b1 = src[i + 1u];
            const uint8_t b2 = src[i + 2u];
            if ((b1 & 0xc0u) != 0x80u || (b2 & 0xc0u) != 0x80u ||
                (b0 == 0xe0u && b1 < 0xa0u) ||
                (b0 == 0xedu && b1 > 0x9fu)) { return -1; }
            dst[out++] = b0;
            dst[out++] = b1;
            dst[out++] = b2;
            i += 3u;
            continue;
        }
        if (b0 >= 0xc2u && b0 <= 0xdfu) {
            if (src_len - i < 2u || (src[i + 1u] & 0xc0u) != 0x80u) { return -1; }
            dst[out++] = b0;
            dst[out++] = src[i + 1u];
            i += 2u;
            continue;
        }
        if (b0 >= 0xf0u && b0 <= 0xf4u) {
            if (src_len - i < 4u) { return -1; }
            const uint8_t b1 = src[i + 1u];
            const uint8_t b2 = src[i + 2u];
            const uint8_t b3 = src[i + 3u];
            if ((b1 & 0xc0u) != 0x80u || (b2 & 0xc0u) != 0x80u || (b3 & 0xc0u) != 0x80u ||
                (b0 == 0xf0u && b1 < 0x90u) || (b0 == 0xf4u && b1 > 0x8fu)) { return -1; }
            dst[out++] = b0;
            dst[out++] = b1;
            dst[out++] = b2;
            dst[out++] = b3;
            i += 4u;
            continue;
        }
        return -1;
    }
    return (int32_t)out;
}

__attribute__((visibility("default")))
int32_t build_term_lookup_lead_byte_mask(
    uint32_t strings_ptr,
    uint32_t strings_len,
    uint32_t offsets_ptr,
    uint32_t lengths_ptr,
    uint32_t key_count,
    uint32_t out_mask_ptr
) {
    const uint64_t memory_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if (
        strings_ptr == 0u || offsets_ptr == 0u || lengths_ptr == 0u || out_mask_ptr == 0u ||
        key_count == 0u ||
        (uint64_t)strings_ptr + strings_len > memory_bytes ||
        (uint64_t)offsets_ptr + (uint64_t)key_count * 4u > memory_bytes ||
        (uint64_t)lengths_ptr + (uint64_t)key_count * 2u > memory_bytes ||
        (uint64_t)out_mask_ptr + 32u > memory_bytes
    ) {
        return -1;
    }
    const uint8_t* const strings = (const uint8_t*)(uintptr_t)strings_ptr;
    const uint32_t* const offsets = (const uint32_t*)(uintptr_t)offsets_ptr;
    const uint16_t* const lengths = (const uint16_t*)(uintptr_t)lengths_ptr;
    uint32_t mask[8] = {0};
    uint32_t has_any = 0u;
    for (uint32_t k = 0u; k < key_count; ++k) {
        if (lengths[k] == 0u) { continue; }
        const uint32_t off = offsets[k];
        if (off >= strings_len) { return -1; }
        const uint32_t b = strings[off];
        mask[b >> 5u] |= 1u << (b & 31u);
        has_any = 1u;
    }
    uint32_t* const out = (uint32_t*)(uintptr_t)out_mask_ptr;
    for (uint32_t i = 0u; i < 8u; ++i) { out[i] = mask[i]; }
    return has_any != 0u ? 1 : 0;
}

__attribute__((visibility("default")))
int32_t encode_compact_kana_utf8(uint32_t src_ptr, uint32_t src_len, uint32_t dst_ptr) {
    if (src_ptr == 0u || dst_ptr == 0u || src_len > 0x7fffffffu) { return -1; }
    return compact_kana_encode_utf8((const uint8_t*)(uintptr_t)src_ptr, src_len, (uint8_t*)(uintptr_t)dst_ptr);
}

__attribute__((visibility("default")))
int32_t compact_kana_encode_string_plan(
    uint32_t strings_ptr,
    uint32_t strings_len,
    uint32_t lengths_ptr,
    uint32_t offsets_ptr,
    uint32_t key_count,
    uint32_t out_strings_ptr,
    uint32_t out_lengths_ptr,
    uint32_t out_offsets_ptr
) {
    if (
        strings_ptr == 0u || lengths_ptr == 0u || offsets_ptr == 0u ||
        out_strings_ptr == 0u || out_lengths_ptr == 0u || out_offsets_ptr == 0u ||
        key_count == 0u || strings_len == 0u || strings_len > 0x7fffffffu
    ) {
        return 0;
    }
    const uint8_t* const strings = (const uint8_t*)(uintptr_t)strings_ptr;
    const uint16_t* const lengths = (const uint16_t*)(uintptr_t)lengths_ptr;
    const uint32_t* const offsets = (const uint32_t*)(uintptr_t)offsets_ptr;
    uint8_t* const out_strings = (uint8_t*)(uintptr_t)out_strings_ptr;
    uint16_t* const out_lengths = (uint16_t*)(uintptr_t)out_lengths_ptr;
    uint32_t* const out_offsets = (uint32_t*)(uintptr_t)out_offsets_ptr;
    if (strings_len >= 16384u) {
        int found_kana = 0;
        const uint32_t stride = key_count > 64u ? (key_count >> 6u) : 1u;
#if defined(__wasm_simd128__)
        const v128_t target_e3 = wasm_i8x16_splat((int8_t)0xe3);
#endif
        for (uint32_t k = 0u; k < key_count && !found_kana; k += stride) {
            const uint32_t off = offsets[k];
            const uint32_t len = lengths[k];
            if (len == 0u || off > strings_len || len > strings_len - off) { return 0; }
            const uint8_t* const p = strings + off;
            const uint32_t scan_len = len < 256u ? len : 256u;
            uint32_t j = 0u;
#if defined(__wasm_simd128__)
            for (; j + 16u <= scan_len; j += 16u) {
                const v128_t v = wasm_v128_load(p + j);
                uint32_t mask = (uint32_t)wasm_i8x16_bitmask(wasm_i8x16_eq(v, target_e3));
                while (mask != 0u) {
                    const uint32_t bit = (uint32_t)__builtin_ctz(mask);
                    const uint32_t pos = j + bit;
                    if (len - pos >= 3u) {
                        const uint8_t b1 = p[pos + 1u];
                        if (b1 == 0x81u || b1 == 0x82u || b1 == 0x83u) {
                            found_kana = 1;
                            break;
                        }
                    }
                    mask &= mask - 1u;
                }
                if (found_kana) { break; }
            }
#endif
            for (; !found_kana && j + 3u <= scan_len; ++j) {
                if (p[j] == 0xe3u) {
                    const uint8_t b1 = p[j + 1u];
                    if (b1 == 0x81u || b1 == 0x82u || b1 == 0x83u) {
                        found_kana = 1;
                        break;
                    }
                }
            }
        }
        if (!found_kana) { return 0; }
    }
    uint32_t out_pos = 0u;
    for (uint32_t k = 0u; k < key_count; ++k) {
        const uint32_t off = offsets[k];
        const uint32_t len = lengths[k];
        if (len == 0u || off > strings_len || len > strings_len - off) { return 0; }
        const int32_t encoded = compact_kana_encode_utf8(strings + off, len, out_strings + out_pos);
        if (encoded <= 0 || (uint32_t)encoded > len) { return 0; }
        out_offsets[k] = out_pos;
        out_lengths[k] = (uint16_t)encoded;
        out_pos += (uint32_t)encoded;
    }
    if ((uint64_t)out_pos * 100ull > (uint64_t)strings_len * 96ull) { return 0; }
    return (int32_t)out_pos;
}

static inline uint32_t hash_short_meta_transient(const uint8_t* p, uint32_t len) {
    uint32_t h = FNV1A_OFFSET ^ (len * 2654435761u);
    uint32_t i = 0u;
    while (i + 8u <= len) {
        uint64_t w;
        __builtin_memcpy(&w, p + i, 8u);
        h = (h ^ (uint32_t)w) * 2246822519u;
        h = (h ^ (uint32_t)(w >> 32u)) * 3266489917u;
        i += 8u;
    }
    if (i + 4u <= len) {
        uint32_t w;
        __builtin_memcpy(&w, p + i, 4u);
        h = (h ^ w) * 2246822519u;
        i += 4u;
    }
    while (i < len) {
        h = (h ^ (uint32_t)p[i++]) * 16777619u;
    }
    h ^= h >> 15u;
    h *= 2246822519u;
    h ^= h >> 13u;
    return h;
}

/* Packs unique MBR6 (raw-v6) term-content entries into columnar MBC5 blocks:
 *   [24B header: 'MBC5', N, M, metaTableBytes, metaIdsBytes, flagsAndCheckpointStride]
 *   flags: 0x80000000 = 0x07 glossary backrefs, 0x40000000 = split (rules, defTags, termTags) meta planes,
 *          0x20000000 = compact UTF-8 Kana on non-backref Plane 3 glossaries
 *   Lower 29 bits: checkpointStride (0 or 256).
 *   use_unique_meta bits: 1 = unique meta, 2 = no_nul_guaranteed, 4 = enable_compact_kana.
 * Returns 1 on success, 0 if ineligible (caller falls back to raw-block-v4). */
__attribute__((visibility("default")))
int32_t pack_columnar_content_blocks(
    uint32_t source_ptr,
    uint32_t source_byte_length,
    uint32_t content_meta_ptr,
    uint32_t content_meta_u32_len,
    uint32_t unique_row_indexes_ptr,
    uint32_t unique_count,
    uint32_t use_unique_meta,
    uint32_t target_bytes,
    uint32_t out_buf_ptr,
    uint32_t out_buf_capacity,
    uint32_t out_unique_hash1s_ptr,
    uint32_t out_unique_hash2s_ptr,
    uint32_t out_block_starts_ptr,
    uint32_t out_block_offsets_ptr,
    uint32_t out_block_lengths_ptr,
    uint32_t scratch_ptr,
    uint32_t scratch_capacity,
    uint32_t out_summary_ptr
) {
    enum {
        MBC5_MAGIC = 0x3543424du,
        MBR6_MAGIC = 0x3652424du,
        MBC5_HEADER_BYTES = 24u,
        MBC5_CHECKPOINT_STRIDE = 256u,
        MBC5_FLAG_GLOSS_BACKREFS = 0x80000000u,
        MBC5_FLAG_SPLIT_META = 0x40000000u,
        MBC5_FLAG_COMPACT_KANA = 0x20000000u,
        MBC5_MAX_BLOCK_ENTRIES = 65536u,
        MBC5_META_HASH_SIZE = 32768u,
        MBC5_META_HASH_MASK = 32767u,
        MBC5_GLOSS_HASH_SIZE = 65536u,
        MBC5_GLOSS_HASH_MASK = 65535u,
        MBC5_MAX_UNIQUE_META = 16384u,
        MBC5_MIN_SPLIT_META = 128u,
    };
    const uint32_t no_nul_guaranteed = (use_unique_meta & 2u) != 0u ? 1u : 0u;
    const uint32_t enable_compact_kana = (use_unique_meta & 4u) != 0u ? 1u : 0u;
    use_unique_meta &= 1u;
    const uint32_t enable_compact_dedup = (target_bytes & 0x80000000u) != 0u ? 1u : 0u;
    const uint32_t actual_target_bytes = target_bytes & 0x7fffffffu;
    if (
        source_ptr == 0u || content_meta_ptr == 0u || unique_count == 0u || actual_target_bytes == 0u ||
        (use_unique_meta == 0u && unique_row_indexes_ptr == 0u) ||
        out_buf_ptr == 0u || out_unique_hash1s_ptr == 0u || out_unique_hash2s_ptr == 0u ||
        out_block_starts_ptr == 0u || out_block_offsets_ptr == 0u || out_block_lengths_ptr == 0u ||
        scratch_ptr == 0u || out_summary_ptr == 0u
    ) {
        return 0;
    }
    const uint32_t base_scratch =
        (MBC5_META_HASH_SIZE * 4u) +
        (MBC5_MAX_UNIQUE_META * 16u) + /* meta_off, meta_len, meta_freq, meta_order */
        (MBC5_MAX_UNIQUE_META * 4u) +  /* meta_remap */
        (MBC5_MAX_BLOCK_ENTRIES * 12u) + /* entry_meta_id, entry_gloss_off, entry_gloss_len */
        (MBC5_MAX_UNIQUE_META * 32u); /* split-meta component tables */
    const uint32_t needed_scratch = enable_compact_dedup != 0u ?
        (base_scratch + (MBC5_GLOSS_HASH_SIZE * 4u) + (MBC5_MAX_BLOCK_ENTRIES * 4u)) :
        base_scratch;
    if (scratch_capacity < needed_scratch) { return 0; }

    const uint8_t* const src = (const uint8_t*)(uintptr_t)source_ptr;
    const uint32_t* const content_meta = (const uint32_t*)(uintptr_t)content_meta_ptr;
    const uint32_t* const unique_row_indexes = (const uint32_t*)(uintptr_t)unique_row_indexes_ptr;
    uint8_t* const out_buf = (uint8_t*)(uintptr_t)out_buf_ptr;
    uint32_t* const unique_hash1s = (uint32_t*)(uintptr_t)out_unique_hash1s_ptr;
    uint32_t* const unique_hash2s = (uint32_t*)(uintptr_t)out_unique_hash2s_ptr;
    uint32_t* const block_starts = (uint32_t*)(uintptr_t)out_block_starts_ptr;
    uint32_t* const block_offsets = (uint32_t*)(uintptr_t)out_block_offsets_ptr;
    uint32_t* const block_lengths = (uint32_t*)(uintptr_t)out_block_lengths_ptr;
    uint32_t* const summary = (uint32_t*)(uintptr_t)out_summary_ptr;

    uint32_t* const hash_table = (uint32_t*)(uintptr_t)scratch_ptr;
    uint32_t* const meta_offs = hash_table + MBC5_META_HASH_SIZE;
    uint32_t* const meta_lens = meta_offs + MBC5_MAX_UNIQUE_META;
    uint32_t* const meta_freqs = meta_lens + MBC5_MAX_UNIQUE_META;
    uint32_t* const meta_order = meta_freqs + MBC5_MAX_UNIQUE_META;
    uint32_t* const meta_remap = meta_order + MBC5_MAX_UNIQUE_META;
    uint32_t* const entry_meta_ids = meta_remap + MBC5_MAX_UNIQUE_META;
    uint32_t* const entry_gloss_offs = entry_meta_ids + MBC5_MAX_BLOCK_ENTRIES;
    uint32_t* const entry_gloss_lens = entry_gloss_offs + MBC5_MAX_BLOCK_ENTRIES;
    uint16_t* const m_comp_ids = (uint16_t*)(entry_gloss_lens + MBC5_MAX_BLOCK_ENTRIES);
    uint16_t* const comp_first_m = m_comp_ids + (MBC5_MAX_UNIQUE_META * 3u);
    uint32_t* const comp_freq = (uint32_t*)(comp_first_m + (MBC5_MAX_UNIQUE_META * 3u));
    uint32_t* const comp_order = comp_freq + MBC5_MAX_UNIQUE_META;
    uint32_t* const comp_remap = comp_order + MBC5_MAX_UNIQUE_META;
    uint32_t* const part_offs = comp_remap + MBC5_MAX_UNIQUE_META;
    uint32_t* const part_lens = part_offs + MBC5_MAX_UNIQUE_META;
    uint32_t* const gloss_hash_table = enable_compact_dedup != 0u ? (part_lens + MBC5_MAX_UNIQUE_META) : 0;
    uint32_t* const entry_gloss_backref = enable_compact_dedup != 0u ? (gloss_hash_table + MBC5_GLOSS_HASH_SIZE) : 0;

    uint32_t block_count = 0u;
    uint32_t out_cursor = 0u;
    uint64_t raw_uncompressed_total = 0ull;
    block_starts[0] = 0u;
    memset(hash_table, 0, MBC5_META_HASH_SIZE * sizeof(uint32_t));
    uint32_t meta_gen = 1u;
    uint32_t gloss_gen = 1u;
    uint32_t gloss_table_zeroed = 0u;

    uint32_t u = 0u;
    while (u < unique_count) {
        if (block_count >= 4095u) { return 0; }
        if (meta_gen >= 0xffffu) {
            memset(hash_table, 0, MBC5_META_HASH_SIZE * sizeof(uint32_t));
            meta_gen = 1u;
        }
        const uint32_t meta_tag = meta_gen << 16u;
        uint32_t gloss_tag = 0u;
        if (enable_compact_dedup != 0u) {
            if (gloss_gen >= 0x7fffu) {
                if (gloss_table_zeroed != 0u) {
                    memset(gloss_hash_table, 0, MBC5_GLOSS_HASH_SIZE * sizeof(uint32_t));
                }
                gloss_gen = 1u;
            }
            gloss_tag = gloss_gen << 17u;
        }
        uint32_t block_entries = 0u;
        uint32_t unique_meta_count = 0u;
        uint64_t meta_table_bytes = 0ull;
        uint64_t gloss_bytes_total = 0ull;
        uint64_t backref_saved_bytes = 0ull;
        uint64_t est_block_bytes = MBC5_HEADER_BYTES;
        uint32_t has_literal_0x07 = 0u;
        uint32_t gloss_ge_48_count = 0u;
        uint32_t backref_hit_count = 0u;
        uint32_t prev_meta_id = 0xffffffffu;
        uint32_t prev_meta_off = 0u;
        uint32_t prev_meta_len = 0u;

        while (u < unique_count && block_entries < MBC5_MAX_BLOCK_ENTRIES) {
            const uint32_t row_idx = use_unique_meta ? u : unique_row_indexes[u];
            if (row_idx >= (content_meta_u32_len >> 2u)) { return 0; }
            const uint32_t mi = row_idx * 4u;
            const uint32_t off = content_meta[mi];
            const uint32_t len = content_meta[mi + 1u];
            if (len < 8u || off > source_byte_length || len > source_byte_length - off) { return 0; }
            if (load_u32_unaligned(src + off) != MBR6_MAGIC) { return 0; }

            /* Locate the 3 NUL terminators for rules\0defTags\0termTags\0. */
            uint32_t p = off + 4u;
            const uint32_t end = off + len;
            int nuls = 0;
            uint32_t nul0_end = 0u;
            uint32_t nul1_end = 0u;
#if defined(__wasm_simd128__)
            if (end - p >= 16u) {
                const uint32_t zmask = (uint32_t)wasm_i8x16_bitmask(
                    wasm_i8x16_eq(wasm_v128_load(src + p), wasm_i8x16_splat(0))
                );
                if (zmask != 0u) {
                    uint32_t m = zmask;
                    const uint32_t z0 = (uint32_t)__builtin_ctz(m);
                    m &= m - 1u;
                    if (m != 0u) {
                        const uint32_t z1 = (uint32_t)__builtin_ctz(m);
                        m &= m - 1u;
                        if (m != 0u) {
                            nul0_end = z0 + 1u;
                            nul1_end = z1 + 1u;
                            p += (uint32_t)__builtin_ctz(m) + 1u;
                            nuls = 3;
                        }
                    }
                }
            }
#endif
            while (nuls < 3 && p < end) {
                if (src[p++] == 0u) {
                    if (nuls == 0) {
                        nul0_end = p - (off + 4u);
                    } else if (nuls == 1) {
                        nul1_end = p - (off + 4u);
                    }
                    ++nuls;
                }
            }
            if (nuls != 3 || p >= end) { return 0; }
            const uint32_t meta_off = off + 4u;
            const uint32_t meta_len = p - meta_off;
            const uint32_t gloss_off = p;
            const uint32_t gloss_len = end - gloss_off;

            /* Verify glossary contains no raw NUL byte (0x00) unless caller guarantees it. */
            const uint8_t* const gp = src + gloss_off;
            if (no_nul_guaranteed == 0u) {
                uint32_t gi = 0u;
#if defined(__wasm_simd128__)
                for (; gi + 64u <= gloss_len; gi += 64u) {
                    const v128_t v0 = wasm_v128_load(gp + gi);
                    const v128_t v1 = wasm_v128_load(gp + gi + 16u);
                    const v128_t v2 = wasm_v128_load(gp + gi + 32u);
                    const v128_t v3 = wasm_v128_load(gp + gi + 48u);
                    const v128_t m = wasm_u8x16_min(wasm_u8x16_min(v0, v1), wasm_u8x16_min(v2, v3));
                    if (!wasm_i8x16_all_true(m)) {
                        return 0;
                    }
                }
                for (; gi + 16u <= gloss_len; gi += 16u) {
                    if (!wasm_i8x16_all_true(wasm_v128_load(gp + gi))) {
                        return 0;
                    }
                }
#endif
                for (; gi < gloss_len; ++gi) {
                    if (gp[gi] == 0u) { return 0; }
                }
            }

            if (block_entries > 0u && est_block_bytes + (uint64_t)gloss_len + 3ull > (uint64_t)actual_target_bytes) {
                break;
            }

            /* Intern meta tuple inside this block (fast path for adjacent identical meta). */
            uint32_t matched_id = 0xffffffffu;
            uint32_t slot = 0u;
            if (
                prev_meta_id != 0xffffffffu &&
                prev_meta_len == meta_len &&
                content_bytes_equal(src, prev_meta_off, meta_off, meta_len)
            ) {
                matched_id = prev_meta_id;
            } else {
                uint32_t h;
                if (__builtin_expect(meta_len <= 16u, 1)) {
                    uint64_t w0 = 0ull, w1 = 0ull;
                    if (meta_len >= 8u) {
                        __builtin_memcpy(&w0, src + meta_off, 8u);
                        __builtin_memcpy(&w1, src + meta_off + meta_len - 8u, 8u);
                    } else if (meta_len >= 4u) {
                        uint32_t a, b;
                        __builtin_memcpy(&a, src + meta_off, 4u);
                        __builtin_memcpy(&b, src + meta_off + meta_len - 4u, 4u);
                        w0 = (uint64_t)a | ((uint64_t)b << 32u);
                    } else {
                        for (uint32_t k = 0u; k < meta_len; ++k) { w0 = (w0 << 8u) | src[meta_off + k]; }
                    }
                    uint64_t hm = (w0 ^ (w1 * 0x9e3779b97f4a7c15ull)) ^ ((uint64_t)meta_len * 0xbf58476d1ce4e5b9ull);
                    hm ^= hm >> 30u; hm *= 0x94d049bb133111ebull;
                    h = (uint32_t)hm ^ (uint32_t)(hm >> 32u);
                } else {
                    h = hash_short_meta_transient(src + meta_off, meta_len);
                }
                slot = (h ^ (h >> 15u)) & MBC5_META_HASH_MASK;
                for (uint32_t probes = 0u; probes < MBC5_META_HASH_SIZE; ++probes) {
                    const uint32_t stored = hash_table[slot];
                    if ((stored & 0xffff0000u) != meta_tag) { break; }
                    const uint32_t cid = (stored & 0xffffu) - 1u;
                    if (meta_lens[cid] == meta_len) {
                        if (__builtin_expect(meta_len >= 8u && meta_len <= 16u, 1)) {
                            uint64_t a0, a1, b0, b1;
                            __builtin_memcpy(&a0, src + meta_offs[cid], 8u);
                            __builtin_memcpy(&a1, src + meta_offs[cid] + meta_len - 8u, 8u);
                            __builtin_memcpy(&b0, src + meta_off, 8u);
                            __builtin_memcpy(&b1, src + meta_off + meta_len - 8u, 8u);
                            if (((a0 ^ b0) | (a1 ^ b1)) == 0ull) { matched_id = cid; break; }
                        } else if (content_bytes_equal(src, meta_offs[cid], meta_off, meta_len)) {
                            matched_id = cid;
                            break;
                        }
                    }
                    slot = (slot + 1u) & MBC5_META_HASH_MASK;
                }
            }
            if (matched_id == 0xffffffffu) {
                if (block_entries > 0u && est_block_bytes + (uint64_t)meta_len + (uint64_t)gloss_len + 3ull > (uint64_t)actual_target_bytes) {
                    break;
                }
                if (unique_meta_count >= MBC5_MAX_UNIQUE_META || (hash_table[slot] & 0xffff0000u) == meta_tag) {
                    if (block_entries == 0u) { return 0; }
                    break;
                }
                matched_id = unique_meta_count++;
                meta_offs[matched_id] = meta_off;
                meta_lens[matched_id] = meta_len;
                meta_freqs[matched_id] = 0u;
                meta_order[matched_id] = nul0_end;
                meta_remap[matched_id] = nul1_end;
                hash_table[slot] = meta_tag | (matched_id + 1u);
                meta_table_bytes += (uint64_t)meta_len;
                est_block_bytes += (uint64_t)meta_len;
            }
            prev_meta_id = matched_id;
            prev_meta_off = meta_off;
            prev_meta_len = meta_len;

            /* Check for literal 0x07 byte; backref hashing runs after meta scan
             * only when unique_meta_count > 1 (single-meta unique rows cannot
             * share a glossary). */
            if (enable_compact_dedup != 0u) {
                if (gp[0] == 0x07u) {
                    has_literal_0x07 = 1u;
                }
                if (gloss_len >= 48u) {
                    ++gloss_ge_48_count;
                }
            }

            unique_hash1s[u] = content_meta[mi + 2u];
            unique_hash2s[u] = content_meta[mi + 3u];
            raw_uncompressed_total += (uint64_t)len;
            meta_freqs[matched_id] += 1u;
            entry_meta_ids[block_entries] = matched_id;
            entry_gloss_offs[block_entries] = gloss_off;
            entry_gloss_lens[block_entries] = gloss_len;
            gloss_bytes_total += (uint64_t)gloss_len + 1ull;
            est_block_bytes += (uint64_t)gloss_len + 2ull;
            ++block_entries;
            ++u;
        }
        ++meta_gen;
        if (block_entries == 0u || unique_meta_count == 0u) { return 0; }

        if (enable_compact_dedup != 0u && has_literal_0x07 == 0u && unique_meta_count > 1u && gloss_ge_48_count >= 2u) {
            if (gloss_table_zeroed == 0u) {
                memset(gloss_hash_table, 0, MBC5_GLOSS_HASH_SIZE * sizeof(uint32_t));
                gloss_table_zeroed = 1u;
            }
            memset(entry_gloss_backref, 0, block_entries * sizeof(uint32_t));
            for (uint32_t e = 0u; e < block_entries; ++e) {
                const uint32_t e_off = entry_gloss_offs[e];
                const uint32_t e_len = entry_gloss_lens[e];
                if (e_len < 48u) { continue; }
                const uint8_t* gp_ = src + e_off;
                uint64_t m0 = (uint64_t)e_len * 0x9e3779b97f4a7c15ull;
                uint64_t m1 = m0 ^ 0xbf58476d1ce4e5b9ull;
                uint64_t m2 = m0 ^ 0x94d049bb133111ebull;
                uint64_t m3 = m0 ^ 0x517cc1b727220a95ull;
                uint32_t gi_ = 0u;
                while (gi_ + 32u <= e_len) {
                    uint64_t w0, w1, w2, w3;
                    __builtin_memcpy(&w0, gp_ + gi_, 8u);
                    __builtin_memcpy(&w1, gp_ + gi_ + 8u, 8u);
                    __builtin_memcpy(&w2, gp_ + gi_ + 16u, 8u);
                    __builtin_memcpy(&w3, gp_ + gi_ + 24u, 8u);
                    m0 = (m0 ^ w0) * 0xbf58476d1ce4e5b9ull;
                    m1 = (m1 ^ w1) * 0x94d049bb133111ebull;
                    m2 = (m2 ^ w2) * 0x517cc1b727220a95ull;
                    m3 = (m3 ^ w3) * 0x9e3779b97f4a7c15ull;
                    gi_ += 32u;
                }
                uint64_t gm = (m0 ^ m1) + (m2 ^ m3);
                while (gi_ + 8u <= e_len) {
                    uint64_t w; __builtin_memcpy(&w, gp_ + gi_, 8u);
                    gm = (gm ^ w) * 0xbf58476d1ce4e5b9ull;
                    gi_ += 8u;
                }
                if (gi_ < e_len) {
                    uint64_t w; __builtin_memcpy(&w, gp_ + e_len - 8u, 8u);
                    gm = (gm ^ w) * 0x94d049bb133111ebull;
                }
                gm ^= gm >> 30u; gm *= 0x94d049bb133111ebull;
                const uint32_t gh = (uint32_t)gm ^ (uint32_t)(gm >> 32u);
                uint32_t gslot = (gh ^ (gh >> 16u)) & MBC5_GLOSS_HASH_MASK;
                uint32_t empty_slot = 0xffffffffu;
                uint32_t backref_delta = 0u;
                for (uint32_t probes = 0u; probes < 8u; ++probes) {
                    const uint32_t gstored = gloss_hash_table[gslot];
                    if ((gstored & 0xfffe0000u) != gloss_tag) {
                        empty_slot = gslot;
                        break;
                    }
                    const uint32_t prev = (gstored & 0x1ffffu) - 1u;
                    if (
                        entry_gloss_backref[prev] == 0u &&
                        entry_gloss_lens[prev] == e_len &&
                        content_bytes_equal(src, entry_gloss_offs[prev], e_off, e_len)
                    ) {
                        const uint32_t delta = e - prev;
                        const uint32_t ref_bytes = 2u + mbc5_leb128_size(delta);
                        if (ref_bytes < e_len + 1u) {
                            backref_delta = delta;
                            backref_saved_bytes += (uint64_t)(e_len + 1u - ref_bytes);
                        }
                        break;
                    }
                    gslot = (gslot + 1u) & MBC5_GLOSS_HASH_MASK;
                }
                if (backref_delta == 0u && empty_slot != 0xffffffffu) {
                    gloss_hash_table[empty_slot] = gloss_tag | (e + 1u);
                }
                if (backref_delta != 0u) {
                    ++backref_hit_count;
                    entry_gloss_backref[e] = backref_delta;
                }
            }
            ++gloss_gen;
        }

        const uint32_t use_gloss_backrefs = (enable_compact_dedup != 0u && has_literal_0x07 == 0u && backref_hit_count > 0u) ? 1u : 0u;
        if (use_gloss_backrefs != 0u) {
            gloss_bytes_total -= backref_saved_bytes;
        }

        const uint32_t checkpoint_stride = block_entries > MBC5_CHECKPOINT_STRIDE ? MBC5_CHECKPOINT_STRIDE : 0u;
        const uint32_t checkpoint_count = checkpoint_stride != 0u ? ((block_entries + MBC5_CHECKPOINT_STRIDE - 1u) >> 8u) : 0u;

        /* Attempt split meta planes (rules, defTags, termTags) when beneficial. */
        uint32_t use_split_meta = 0u;
        uint32_t comp_counts[3] = {0u, 0u, 0u};
        uint32_t comp_tbl_bytes[3] = {0u, 0u, 0u};
        uint32_t comp_ids_bytes[3] = {0u, 0u, 0u};
        if (unique_meta_count > MBC5_MIN_SPLIT_META) {
            int split_ok = 1;
            for (uint32_t c = 0u; c < 3u && split_ok; ++c) {
                if (meta_gen >= 0xffffu) {
                    memset(hash_table, 0, MBC5_META_HASH_SIZE * sizeof(uint32_t));
                    meta_gen = 1u;
                }
                const uint32_t split_tag = meta_gen++ << 16u;
                uint16_t* const m_ids = m_comp_ids + (c * MBC5_MAX_UNIQUE_META);
                uint16_t* const first_m = comp_first_m + (c * MBC5_MAX_UNIQUE_META);
                uint32_t count = 0u;
                uint64_t tbl_bytes = 0ull;
                for (uint32_t m = 0u; m < unique_meta_count; ++m) {
                    uint32_t p_off;
                    uint32_t p_len;
                    if (c == 0u) {
                        p_off = meta_offs[m];
                        p_len = meta_order[m];
                    } else if (c == 1u) {
                        p_off = meta_offs[m] + meta_order[m];
                        p_len = meta_remap[m] - meta_order[m];
                    } else {
                        p_off = meta_offs[m] + meta_remap[m];
                        p_len = meta_lens[m] - meta_remap[m];
                    }
                    part_offs[m] = p_off;
                    part_lens[m] = p_len;
                    const uint32_t ph = hash_short_meta_transient(src + p_off, p_len);
                    uint32_t pslot = (ph ^ (ph >> 15u)) & MBC5_META_HASH_MASK;
                    uint32_t found = 0xffffffffu;
                    for (uint32_t probes = 0u; probes < MBC5_META_HASH_SIZE; ++probes) {
                        const uint32_t stored = hash_table[pslot];
                        if ((stored & 0xffff0000u) != split_tag) { break; }
                        const uint32_t cid = (stored & 0xffffu) - 1u;
                        const uint32_t rep_m = first_m[cid];
                        if (part_lens[rep_m] == p_len && content_bytes_equal(src, part_offs[rep_m], p_off, p_len)) {
                            found = cid;
                            break;
                        }
                        pslot = (pslot + 1u) & MBC5_META_HASH_MASK;
                    }
                    if (found == 0xffffffffu) {
                        if (count >= MBC5_MAX_UNIQUE_META || (hash_table[pslot] & 0xffff0000u) == split_tag) {
                            split_ok = 0;
                            break;
                        }
                        found = count++;
                        first_m[found] = (uint16_t)m;
                        comp_freq[found] = 0u;
                        hash_table[pslot] = split_tag | (found + 1u);
                        tbl_bytes += (uint64_t)p_len;
                    }
                    m_ids[m] = (uint16_t)found;
                    comp_freq[found] += meta_freqs[m];
                }
                if (!split_ok || count == 0u || tbl_bytes > 0x3fffffffu) {
                    split_ok = 0;
                    break;
                }
                for (uint32_t i = 0u; i < count; ++i) { comp_order[i] = i; }
                for (uint32_t gap = count >> 1u; gap > 0u; gap >>= 1u) {
                    for (uint32_t i = gap; i < count; ++i) {
                        const uint32_t key = comp_order[i];
                        const uint32_t kf = comp_freq[key];
                        uint32_t j = i;
                        while (j >= gap && comp_freq[comp_order[j - gap]] < kf) {
                            comp_order[j] = comp_order[j - gap];
                            j -= gap;
                        }
                        comp_order[j] = key;
                    }
                }
                for (uint32_t nw = 0u; nw < count; ++nw) {
                    comp_remap[comp_order[nw]] = nw;
                }
                for (uint32_t m = 0u; m < unique_meta_count; ++m) {
                    m_ids[m] = (uint16_t)comp_remap[m_ids[m]];
                }
                uint32_t ids_bytes = 0u;
                for (uint32_t nw = 0u; nw < count; ++nw) {
                    ids_bytes += comp_freq[comp_order[nw]] * mbc5_leb128_size(nw);
                }
                comp_counts[c] = count;
                comp_tbl_bytes[c] = (uint32_t)tbl_bytes;
                comp_ids_bytes[c] = ids_bytes;
            }
            if (split_ok && (comp_counts[0] + comp_counts[1] + comp_counts[2]) < unique_meta_count) {
                use_split_meta = 1u;
            }
        }

        const uint32_t flags =
            (use_gloss_backrefs != 0u ? MBC5_FLAG_GLOSS_BACKREFS : 0u) |
            (use_split_meta != 0u ? MBC5_FLAG_SPLIT_META : 0u);
        uint32_t header_meta_count = 0u;
        uint32_t final_meta_table_bytes = 0u;
        uint32_t final_meta_ids_bytes = 0u;
        uint32_t checkpoint_bytes = 0u;

        if (use_split_meta != 0u) {
            const uint64_t sm_tbl = 12ull + (uint64_t)comp_tbl_bytes[0] + (uint64_t)comp_tbl_bytes[1] + (uint64_t)comp_tbl_bytes[2];
            const uint64_t sm_ids = 12ull + (uint64_t)comp_ids_bytes[0] + (uint64_t)comp_ids_bytes[1] + (uint64_t)comp_ids_bytes[2];
            checkpoint_bytes = checkpoint_count * 16u;
            const uint64_t total_block_bytes_64 = (uint64_t)MBC5_HEADER_BYTES + sm_tbl + sm_ids + (uint64_t)checkpoint_bytes + gloss_bytes_total;
            if (sm_tbl > 0x7fffffffu || sm_ids > 0x7fffffffu || total_block_bytes_64 > 0x7fffffffu || total_block_bytes_64 > (uint64_t)(out_buf_capacity - out_cursor)) {
                return 0;
            }
            header_meta_count = comp_counts[0] + comp_counts[1] + comp_counts[2];
            final_meta_table_bytes = (uint32_t)sm_tbl;
            final_meta_ids_bytes = (uint32_t)sm_ids;

            uint8_t* const block_start_ptr = out_buf + out_cursor;
            uint8_t* dst = block_start_ptr;
            const uint32_t hdr[6] = {
                MBC5_MAGIC,
                block_entries,
                header_meta_count,
                final_meta_table_bytes,
                final_meta_ids_bytes,
                checkpoint_stride | flags,
            };
            __builtin_memcpy(dst, hdr, MBC5_HEADER_BYTES);
            dst += MBC5_HEADER_BYTES;

            /* Plane 1: [u32 rCount, u32 dCount, u32 tCount] + 3 frequency-sorted NUL-terminated tables. */
            __builtin_memcpy(dst, comp_counts, 12u);
            dst += 12u;
            for (uint32_t c = 0u; c < 3u; ++c) {
                const uint32_t count = comp_counts[c];
                const uint16_t* const m_ids = m_comp_ids + (c * MBC5_MAX_UNIQUE_META);
                const uint16_t* const first_m = comp_first_m + (c * MBC5_MAX_UNIQUE_META);
                /* Recover exact sorted representative index using remapped m_ids -> old_first_m via comp_remap. */
                for (uint32_t old_cid = 0u; old_cid < count; ++old_cid) {
                    /* Compute old_cid's new id from its representative combined meta tuple. */
                    comp_remap[old_cid] = m_ids[first_m[old_cid]];
                }
                for (uint32_t old_cid = 0u; old_cid < count; ++old_cid) {
                    comp_order[comp_remap[old_cid]] = old_cid;
                }
                for (uint32_t nw = 0u; nw < count; ++nw) {
                    const uint32_t rep_m = first_m[comp_order[nw]];
                    uint32_t p_off;
                    uint32_t p_len;
                    if (c == 0u) {
                        p_off = meta_offs[rep_m];
                        p_len = meta_order[rep_m];
                    } else if (c == 1u) {
                        p_off = meta_offs[rep_m] + meta_order[rep_m];
                        p_len = meta_remap[rep_m] - meta_order[rep_m];
                    } else {
                        p_off = meta_offs[rep_m] + meta_remap[rep_m];
                        p_len = meta_lens[rep_m] - meta_remap[rep_m];
                    }
                    __builtin_memcpy(dst, src + p_off, p_len);
                    dst += p_len;
                }
            }

            /* Plane 2: [u32 rIdsBytes, u32 dIdsBytes, u32 tIdsBytes] + 3 LEB128 streams. */
            __builtin_memcpy(dst, comp_ids_bytes, 12u);
            dst += 12u;
            uint8_t* const r_dst = dst;
            uint8_t* const d_dst = r_dst + comp_ids_bytes[0];
            uint8_t* const t_dst = d_dst + comp_ids_bytes[1];
            uint8_t* const checkpoints_dst = t_dst + comp_ids_bytes[2];
            const uint16_t* const mr = m_comp_ids;
            const uint16_t* const md = m_comp_ids + MBC5_MAX_UNIQUE_META;
            const uint16_t* const mt = m_comp_ids + (MBC5_MAX_UNIQUE_META * 2u);
            uint32_t r_pos = 0u;
            uint32_t d_pos = 0u;
            uint32_t t_pos = 0u;
            if (comp_counts[0] <= 128u && comp_counts[1] <= 128u && comp_counts[2] <= 128u) {
                for (uint32_t e = 0u; e < block_entries; ++e) {
                    const uint32_t em = entry_meta_ids[e];
                    r_dst[e] = (uint8_t)mr[em];
                    d_dst[e] = (uint8_t)md[em];
                    t_dst[e] = (uint8_t)mt[em];
                }
                if (checkpoint_stride != 0u) {
                    for (uint32_t cp_idx = 0u; cp_idx < checkpoint_count; ++cp_idx) {
                        const uint32_t cp_pos = cp_idx << 8u;
                        const uint32_t triple[3] = {cp_pos, cp_pos, cp_pos};
                        __builtin_memcpy(checkpoints_dst + (cp_idx * 16u), triple, 12u);
                    }
                }
                r_pos = block_entries;
                d_pos = block_entries;
                t_pos = block_entries;
            } else {
                for (uint32_t e_base = 0u; e_base < block_entries; e_base += MBC5_CHECKPOINT_STRIDE) {
                    if (checkpoint_stride != 0u) {
                        const uint32_t cp_idx = e_base >> 8u;
                        const uint32_t triple[3] = {r_pos, d_pos, t_pos};
                        __builtin_memcpy(checkpoints_dst + (cp_idx * 16u), triple, 12u);
                    }
                    const uint32_t e_end = (e_base + MBC5_CHECKPOINT_STRIDE < block_entries) ? (e_base + MBC5_CHECKPOINT_STRIDE) : block_entries;
                    for (uint32_t e = e_base; e < e_end; ++e) {
                        const uint32_t em = entry_meta_ids[e];
                        uint32_t vr = mr[em];
                        if (vr < 128u) {
                            r_dst[r_pos++] = (uint8_t)vr;
                        } else {
                            while (vr >= 128u) { r_dst[r_pos++] = (uint8_t)((vr & 127u) | 128u); vr >>= 7u; }
                            r_dst[r_pos++] = (uint8_t)vr;
                        }
                        uint32_t vd = md[em];
                        if (vd < 128u) {
                            d_dst[d_pos++] = (uint8_t)vd;
                        } else {
                            while (vd >= 128u) { d_dst[d_pos++] = (uint8_t)((vd & 127u) | 128u); vd >>= 7u; }
                            d_dst[d_pos++] = (uint8_t)vd;
                        }
                        uint32_t vt = mt[em];
                        if (vt < 128u) {
                            t_dst[t_pos++] = (uint8_t)vt;
                        } else {
                            while (vt >= 128u) { t_dst[t_pos++] = (uint8_t)((vt & 127u) | 128u); vt >>= 7u; }
                            t_dst[t_pos++] = (uint8_t)vt;
                        }
                    }
                }
            }
            dst = checkpoints_dst + checkpoint_bytes;

            /* Plane 3: NUL-delimited glossaries (with optional 0x07 backrefs & compact Kana). */
            uint8_t* const gloss_plane_start_ptr = checkpoints_dst + checkpoint_bytes;
            dst = gloss_plane_start_ptr;
            uint32_t use_compact_kana = 0u;
            if (
                enable_compact_kana != 0u &&
                block_has_kana_sample(src, entry_gloss_offs, entry_gloss_lens, block_entries, gloss_bytes_total)
            ) {
                uint64_t kana_saved = 0ull;
                int kana_ok = 1;
                uint32_t g_rel = 0u;
                for (uint32_t e_base = 0u; e_base < block_entries && kana_ok; e_base += MBC5_CHECKPOINT_STRIDE) {
                    if (checkpoint_stride != 0u) {
                        const uint32_t cp_idx = e_base >> 8u;
                        __builtin_memcpy(checkpoints_dst + (cp_idx * 16u) + 12u, &g_rel, 4u);
                    }
                    const uint32_t e_end = (e_base + MBC5_CHECKPOINT_STRIDE < block_entries) ? (e_base + MBC5_CHECKPOINT_STRIDE) : block_entries;
                    if (use_gloss_backrefs == 0u) {
                        for (uint32_t e = e_base; e < e_end; ++e) {
                            const uint32_t glen = entry_gloss_lens[e];
                            const int32_t enc_len = compact_kana_encode_utf8(src + entry_gloss_offs[e], glen, dst);
                            if (enc_len <= 0 || (uint32_t)enc_len > glen) {
                                kana_ok = 0;
                                break;
                            }
                            kana_saved += (uint64_t)(glen - (uint32_t)enc_len);
                            dst += (uint32_t)enc_len;
                            *dst++ = 0u;
                            g_rel += (uint32_t)enc_len + 1u;
                        }
                    } else {
                        for (uint32_t e = e_base; e < e_end; ++e) {
                            const uint32_t delta = entry_gloss_backref[e];
                            if (delta != 0u) {
                                *dst++ = 0x07u;
                                uint32_t dv = delta;
                                while (dv >= 128u) { *dst++ = (uint8_t)((dv & 127u) | 128u); dv >>= 7u; }
                                *dst++ = (uint8_t)dv;
                                *dst++ = 0u;
                                g_rel += 2u + mbc5_leb128_size(delta);
                            } else {
                                const uint32_t glen = entry_gloss_lens[e];
                                const int32_t enc_len = compact_kana_encode_utf8(src + entry_gloss_offs[e], glen, dst);
                                if (enc_len <= 0 || (uint32_t)enc_len > glen) {
                                    kana_ok = 0;
                                    break;
                                }
                                kana_saved += (uint64_t)(glen - (uint32_t)enc_len);
                                dst += (uint32_t)enc_len;
                                *dst++ = 0u;
                                g_rel += (uint32_t)enc_len + 1u;
                            }
                        }
                    }
                }
                const uint64_t min_kana_saved = gloss_bytes_total >= 16384ull ? (gloss_bytes_total >> 8u) : 64ull;
                if (kana_ok && kana_saved >= min_kana_saved) {
                    use_compact_kana = 1u;
                } else {
                    dst = gloss_plane_start_ptr;
                }
            }
            if (use_compact_kana == 0u) {
                uint32_t g_rel = 0u;
                for (uint32_t e_base = 0u; e_base < block_entries; e_base += MBC5_CHECKPOINT_STRIDE) {
                    if (checkpoint_stride != 0u) {
                        const uint32_t cp_idx = e_base >> 8u;
                        __builtin_memcpy(checkpoints_dst + (cp_idx * 16u) + 12u, &g_rel, 4u);
                    }
                    const uint32_t e_end = (e_base + MBC5_CHECKPOINT_STRIDE < block_entries) ? (e_base + MBC5_CHECKPOINT_STRIDE) : block_entries;
                    if (use_gloss_backrefs == 0u) {
                        for (uint32_t e = e_base; e < e_end; ++e) {
                            const uint32_t glen = entry_gloss_lens[e];
                            copy_term_span(dst, src + entry_gloss_offs[e], glen);
                            dst += glen;
                            *dst++ = 0u;
                            g_rel += glen + 1u;
                        }
                    } else {
                        for (uint32_t e = e_base; e < e_end; ++e) {
                            const uint32_t delta = entry_gloss_backref[e];
                            if (delta != 0u) {
                                *dst++ = 0x07u;
                                uint32_t dv = delta;
                                while (dv >= 128u) { *dst++ = (uint8_t)((dv & 127u) | 128u); dv >>= 7u; }
                                *dst++ = (uint8_t)dv;
                                *dst++ = 0u;
                                g_rel += 2u + mbc5_leb128_size(delta);
                            } else {
                                const uint32_t glen = entry_gloss_lens[e];
                                copy_term_span(dst, src + entry_gloss_offs[e], glen);
                                dst += glen;
                                *dst++ = 0u;
                                g_rel += glen + 1u;
                            }
                        }
                    }
                }
            } else {
                const uint32_t final_flags_word = checkpoint_stride | flags | MBC5_FLAG_COMPACT_KANA;
                __builtin_memcpy(block_start_ptr + 20u, &final_flags_word, 4u);
            }
            const uint32_t total_block_bytes = (uint32_t)(dst - block_start_ptr);
            block_offsets[block_count] = out_cursor;
            block_lengths[block_count] = total_block_bytes;
            ++block_count;
            block_starts[block_count] = u;
            out_cursor += total_block_bytes;
            continue;
        }

        /* Sort meta IDs by descending frequency so top-128 use 1-byte varints. */
        for (uint32_t m = 0u; m < unique_meta_count; ++m) { meta_order[m] = m; }
        for (uint32_t gap = unique_meta_count >> 1u; gap > 0u; gap >>= 1u) {
            for (uint32_t i = gap; i < unique_meta_count; ++i) {
                const uint32_t key = meta_order[i];
                const uint32_t kf = meta_freqs[key];
                uint32_t j = i;
                while (j >= gap && meta_freqs[meta_order[j - gap]] < kf) {
                    meta_order[j] = meta_order[j - gap];
                    j -= gap;
                }
                meta_order[j] = key;
            }
        }
        for (uint32_t nw = 0u; nw < unique_meta_count; ++nw) {
            meta_remap[meta_order[nw]] = nw;
        }

        /* Compute exact LEB128 varint metaIds byte length and 256-entry checkpoints. */
        checkpoint_bytes = checkpoint_count * 8u;
        uint32_t meta_ids_bytes = 0u;
        for (uint32_t nw = 0u; nw < unique_meta_count; ++nw) {
            meta_ids_bytes += meta_freqs[meta_order[nw]] * mbc5_leb128_size(nw);
        }

        const uint64_t total_block_bytes_64 =
            (uint64_t)MBC5_HEADER_BYTES + meta_table_bytes +
            (uint64_t)meta_ids_bytes + (uint64_t)checkpoint_bytes +
            gloss_bytes_total;
        if (
            meta_table_bytes > 0x7fffffffu ||
            total_block_bytes_64 > 0x7fffffffu ||
            total_block_bytes_64 > (uint64_t)(out_buf_capacity - out_cursor)
        ) {
            return 0;
        }
        uint8_t* const block_start_ptr = out_buf + out_cursor;
        uint8_t* dst = block_start_ptr;

        /* 24-byte MBC5 header */
        const uint32_t hdr[6] = {
            MBC5_MAGIC,
            block_entries,
            unique_meta_count,
            (uint32_t)meta_table_bytes,
            meta_ids_bytes,
            checkpoint_stride | flags,
        };
        __builtin_memcpy(dst, hdr, MBC5_HEADER_BYTES);
        dst += MBC5_HEADER_BYTES;

        /* Plane 1: unique meta tuples (each ends with 3 NULs) */
        for (uint32_t nw = 0u; nw < unique_meta_count; ++nw) {
            const uint32_t old_id = meta_order[nw];
            const uint32_t mlen = meta_lens[old_id];
            __builtin_memcpy(dst, src + meta_offs[old_id], mlen);
            dst += mlen;
        }

        /* Plane 2: LEB128 varint metaIds (recording checkpoint offsets) */
        uint8_t* const checkpoints_dst = dst + meta_ids_bytes;
        uint32_t meta_id_pos = 0u;
        if (unique_meta_count <= 128u) {
            for (uint32_t e = 0u; e < block_entries; ++e) {
                dst[e] = (uint8_t)meta_remap[entry_meta_ids[e]];
            }
            if (checkpoint_stride != 0u) {
                for (uint32_t cp_idx = 0u; cp_idx < checkpoint_count; ++cp_idx) {
                    const uint32_t cp_pos = cp_idx << 8u;
                    __builtin_memcpy(checkpoints_dst + (cp_idx * 8u), &cp_pos, 4u);
                }
            }
            meta_id_pos = block_entries;
        } else {
            for (uint32_t e_base = 0u; e_base < block_entries; e_base += MBC5_CHECKPOINT_STRIDE) {
                if (checkpoint_stride != 0u) {
                    const uint32_t cp_idx = e_base >> 8u;
                    __builtin_memcpy(checkpoints_dst + (cp_idx * 8u), &meta_id_pos, 4u);
                }
                const uint32_t e_end = (e_base + MBC5_CHECKPOINT_STRIDE < block_entries) ? (e_base + MBC5_CHECKPOINT_STRIDE) : block_entries;
                for (uint32_t e = e_base; e < e_end; ++e) {
                    uint32_t v = meta_remap[entry_meta_ids[e]];
                    if (v < 128u) {
                        dst[meta_id_pos++] = (uint8_t)v;
                    } else {
                        while (v >= 128u) {
                            dst[meta_id_pos++] = (uint8_t)((v & 127u) | 128u);
                            v >>= 7u;
                        }
                        dst[meta_id_pos++] = (uint8_t)v;
                    }
                }
            }
        }
        dst += meta_ids_bytes + checkpoint_bytes;

        /* Plane 3: NUL-delimited glossaries (with optional 0x07 backrefs & compact Kana). */
        uint8_t* const gloss_plane_start_ptr = checkpoints_dst + checkpoint_bytes;
        dst = gloss_plane_start_ptr;
        uint32_t use_compact_kana = 0u;
        if (
            enable_compact_kana != 0u &&
            block_has_kana_sample(src, entry_gloss_offs, entry_gloss_lens, block_entries, gloss_bytes_total)
        ) {
            uint64_t kana_saved = 0ull;
            int kana_ok = 1;
            uint32_t g_rel = 0u;
            for (uint32_t e_base = 0u; e_base < block_entries && kana_ok; e_base += MBC5_CHECKPOINT_STRIDE) {
                if (checkpoint_stride != 0u) {
                    const uint32_t cp_idx = e_base >> 8u;
                    __builtin_memcpy(checkpoints_dst + (cp_idx * 8u) + 4u, &g_rel, 4u);
                }
                const uint32_t e_end = (e_base + MBC5_CHECKPOINT_STRIDE < block_entries) ? (e_base + MBC5_CHECKPOINT_STRIDE) : block_entries;
                if (use_gloss_backrefs == 0u) {
                    for (uint32_t e = e_base; e < e_end; ++e) {
                        const uint32_t glen = entry_gloss_lens[e];
                        const int32_t enc_len = compact_kana_encode_utf8(src + entry_gloss_offs[e], glen, dst);
                        if (enc_len <= 0 || (uint32_t)enc_len > glen) {
                            kana_ok = 0;
                            break;
                        }
                        kana_saved += (uint64_t)(glen - (uint32_t)enc_len);
                        dst += (uint32_t)enc_len;
                        *dst++ = 0u;
                        g_rel += (uint32_t)enc_len + 1u;
                    }
                } else {
                    for (uint32_t e = e_base; e < e_end; ++e) {
                        const uint32_t delta = entry_gloss_backref[e];
                        if (delta != 0u) {
                            *dst++ = 0x07u;
                            uint32_t dv = delta;
                            while (dv >= 128u) { *dst++ = (uint8_t)((dv & 127u) | 128u); dv >>= 7u; }
                            *dst++ = (uint8_t)dv;
                            *dst++ = 0u;
                            g_rel += 2u + mbc5_leb128_size(delta);
                        } else {
                            const uint32_t glen = entry_gloss_lens[e];
                            const int32_t enc_len = compact_kana_encode_utf8(src + entry_gloss_offs[e], glen, dst);
                            if (enc_len <= 0 || (uint32_t)enc_len > glen) {
                                kana_ok = 0;
                                break;
                            }
                            kana_saved += (uint64_t)(glen - (uint32_t)enc_len);
                            dst += (uint32_t)enc_len;
                            *dst++ = 0u;
                            g_rel += (uint32_t)enc_len + 1u;
                        }
                    }
                }
            }
            const uint64_t min_kana_saved = gloss_bytes_total >= 16384ull ? (gloss_bytes_total >> 8u) : 64ull;
            if (kana_ok && kana_saved >= min_kana_saved) {
                use_compact_kana = 1u;
            } else {
                dst = gloss_plane_start_ptr;
            }
        }
        if (use_compact_kana == 0u) {
            uint32_t g_rel = 0u;
            for (uint32_t e_base = 0u; e_base < block_entries; e_base += MBC5_CHECKPOINT_STRIDE) {
                if (checkpoint_stride != 0u) {
                    const uint32_t cp_idx = e_base >> 8u;
                    __builtin_memcpy(checkpoints_dst + (cp_idx * 8u) + 4u, &g_rel, 4u);
                }
                const uint32_t e_end = (e_base + MBC5_CHECKPOINT_STRIDE < block_entries) ? (e_base + MBC5_CHECKPOINT_STRIDE) : block_entries;
                if (use_gloss_backrefs == 0u) {
                    for (uint32_t e = e_base; e < e_end; ++e) {
                        const uint32_t glen = entry_gloss_lens[e];
                        copy_term_span(dst, src + entry_gloss_offs[e], glen);
                        dst += glen;
                        *dst++ = 0u;
                        g_rel += glen + 1u;
                    }
                } else {
                    for (uint32_t e = e_base; e < e_end; ++e) {
                        const uint32_t delta = entry_gloss_backref[e];
                        if (delta != 0u) {
                            *dst++ = 0x07u;
                            uint32_t dv = delta;
                            while (dv >= 128u) { *dst++ = (uint8_t)((dv & 127u) | 128u); dv >>= 7u; }
                            *dst++ = (uint8_t)dv;
                            *dst++ = 0u;
                            g_rel += 2u + mbc5_leb128_size(delta);
                        } else {
                            const uint32_t glen = entry_gloss_lens[e];
                            copy_term_span(dst, src + entry_gloss_offs[e], glen);
                            dst += glen;
                            *dst++ = 0u;
                            g_rel += glen + 1u;
                        }
                    }
                }
            }
        } else {
            const uint32_t final_flags_word = checkpoint_stride | flags | MBC5_FLAG_COMPACT_KANA;
            __builtin_memcpy(block_start_ptr + 20u, &final_flags_word, 4u);
        }

        const uint32_t total_block_bytes = (uint32_t)(dst - block_start_ptr);
        block_offsets[block_count] = out_cursor;
        block_lengths[block_count] = total_block_bytes;
        ++block_count;
        block_starts[block_count] = u;
        out_cursor += total_block_bytes;
    }

    summary[0] = block_count;
    summary[1] = out_cursor;
    summary[2] = (uint32_t)(raw_uncompressed_total & 0xffffffffu);
    summary[3] = (uint32_t)(raw_uncompressed_total >> 32u);
    return 1;
}

/* SIMD128 zigzag + byte-plane transposition for v9 lookup delta columns.
 * Matches JS encodeV9DeltaPlanes() in term-lookup-index.js bit-for-bit. */
__attribute__((visibility("default")))
int32_t encode_v9_delta_planes(
    uint32_t src_ptr,
    uint32_t src_len,
    uint32_t dst_ptr,
    uint32_t flags,
    uint32_t row_count,
    uint32_t key_count
) {
    if (src_ptr == 0u || dst_ptr == 0u) { return -1; }
    if (src_len > 0x7fffffffu) { return -1; }
    const uint64_t memory_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if ((uint64_t)src_ptr + src_len > memory_bytes || (uint64_t)dst_ptr + src_len > memory_bytes) { return -1; }
    if ((uint64_t)src_ptr < (uint64_t)dst_ptr + (uint64_t)src_len && (uint64_t)dst_ptr < (uint64_t)src_ptr + (uint64_t)src_len) { return -1; }
    const uint64_t start64 = (flags & 8u) != 0u ? (((uint64_t)key_count + 3ull) & ~3ull) : ((uint64_t)key_count * 2ull);
    const uint64_t n64 = (uint64_t)row_count * ((flags & 4u) != 0u ? 2ull : 3ull);
    const uint64_t row_end64 = start64 + n64 * 2ull;
    const uint64_t seq_start64 = (row_end64 + 3ull) & ~3ull;
    if (seq_start64 > (uint64_t)src_len || (((uint64_t)src_len - seq_start64) & 3ull) != 0ull) {
        return -1;
    }
    const uint32_t start = (uint32_t)start64;
    const uint32_t n = (uint32_t)n64;
    const uint32_t row_end = (uint32_t)row_end64;
    const uint32_t seq_start = (uint32_t)seq_start64;
    const uint32_t m = (src_len - seq_start) >> 2u;

    const uint8_t* const src = (const uint8_t*)(uintptr_t)src_ptr;
    uint8_t* const dst = (uint8_t*)(uintptr_t)dst_ptr;

    if (start > 0u) {
        __builtin_memcpy(dst, src, start);
    }
    if (seq_start > row_end) {
        memset(dst + row_end, 0, seq_start - row_end);
    }

    uint32_t i = 0u;
#if defined(__wasm_simd128__)
    while (i + 8u <= n) {
        const v128_t v = wasm_v128_load(src + start + i * 2u);
        const v128_t z = wasm_v128_xor(wasm_i16x8_shl(v, 1), wasm_i16x8_shr(v, 15));
        const v128_t p = wasm_i8x16_shuffle(z, z, 0, 2, 4, 6, 8, 10, 12, 14, 1, 3, 5, 7, 9, 11, 13, 15);
        wasm_v128_store64_lane(dst + start + i, p, 0);
        wasm_v128_store64_lane(dst + start + n + i, p, 1);
        i += 8u;
    }
#endif
    for (; i < n; ++i) {
        int16_t raw = 0;
        __builtin_memcpy(&raw, src + start + i * 2u, 2u);
        const uint16_t z = (uint16_t)(((uint32_t)(int32_t)raw << 1u) ^ (uint32_t)((int32_t)raw >> 15));
        dst[start + i] = (uint8_t)(z & 0xffu);
        dst[start + n + i] = (uint8_t)(z >> 8u);
    }

    uint32_t j = 0u;
#if defined(__wasm_simd128__)
    while (j + 4u <= m) {
        const v128_t v = wasm_v128_load(src + seq_start + j * 4u);
        const v128_t z = wasm_v128_xor(wasm_i32x4_shl(v, 1), wasm_i32x4_shr(v, 31));
        const v128_t p = wasm_i8x16_shuffle(z, z, 0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15);
        wasm_v128_store32_lane(dst + seq_start + j, p, 0);
        wasm_v128_store32_lane(dst + seq_start + m + j, p, 1);
        wasm_v128_store32_lane(dst + seq_start + m * 2u + j, p, 2);
        wasm_v128_store32_lane(dst + seq_start + m * 3u + j, p, 3);
        j += 4u;
    }
#endif
    for (; j < m; ++j) {
        int32_t raw = 0;
        __builtin_memcpy(&raw, src + seq_start + j * 4u, 4u);
        const uint32_t z = ((uint32_t)raw << 1u) ^ (uint32_t)(raw >> 31);
        dst[seq_start + j] = (uint8_t)(z & 0xffu);
        dst[seq_start + m + j] = (uint8_t)((z >> 8u) & 0xffu);
        dst[seq_start + m * 2u + j] = (uint8_t)((z >> 16u) & 0xffu);
        dst[seq_start + m * 3u + j] = (uint8_t)(z >> 24u);
    }

    return (int32_t)src_len;
}

/* Wraps columnar MBC5 blocks into MBC2-enveloped RFC 8878 raw Zstd frames
 * (blockType = 0, single-segment header with 4-byte content size, no checksum).
 * Applies the exact zero-pair guard used by hashTermEntryContentBytesPair(). */
__attribute__((visibility("default")))
int32_t wrap_columnar_blocks_raw_zstd_mbc2(
    uint32_t packed_ptr,
    uint32_t packed_len,
    uint32_t block_offsets_ptr,
    uint32_t block_lengths_ptr,
    uint32_t block_count,
    uint32_t out_buf_ptr,
    uint32_t out_buf_capacity,
    uint32_t out_block_compressed_lengths_ptr
) {
    const uint64_t memory_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if (
        packed_ptr == 0u || packed_len == 0u ||
        block_offsets_ptr == 0u || block_lengths_ptr == 0u || block_count == 0u ||
        out_buf_ptr == 0u || out_buf_capacity == 0u ||
        out_block_compressed_lengths_ptr == 0u ||
        (uint64_t)packed_ptr + packed_len > memory_bytes ||
        (uint64_t)block_offsets_ptr + (uint64_t)block_count * 4u > memory_bytes ||
        (uint64_t)block_lengths_ptr + (uint64_t)block_count * 4u > memory_bytes ||
        (uint64_t)out_buf_ptr + out_buf_capacity > memory_bytes ||
        (uint64_t)out_block_compressed_lengths_ptr + (uint64_t)block_count * 4u > memory_bytes
    ) {
        return 0;
    }
    const uint8_t* const packed = (const uint8_t*)(uintptr_t)packed_ptr;
    const uint32_t* const block_offsets = (const uint32_t*)(uintptr_t)block_offsets_ptr;
    const uint32_t* const block_lengths = (const uint32_t*)(uintptr_t)block_lengths_ptr;
    uint8_t* const out_buf = (uint8_t*)(uintptr_t)out_buf_ptr;
    uint32_t* const out_block_compressed_lengths = (uint32_t*)(uintptr_t)out_block_compressed_lengths_ptr;
    const uint32_t mbc2_magic = 0x3243424du;
    const uint32_t zstd_magic = 0xfd2fb528u;
    if (out_buf_ptr == packed_ptr) {
        uint64_t total_wrapped_64 = 0ull;
        uint32_t prev_end = 0u;
        for (uint32_t b = 0u; b < block_count; ++b) {
            const uint32_t off = block_offsets[b];
            const uint32_t len = block_lengths[b];
            if (
                len == 0u || off > packed_len || len > packed_len - off ||
                off < prev_end || total_wrapped_64 < (uint64_t)off
            ) {
                return 0;
            }
            const uint64_t num_raw = ((uint64_t)len + 131071ull) >> 17u;
            const uint64_t frame_len_64 = 9ull + (num_raw * 3ull) + (uint64_t)len;
            const uint64_t total_len_64 = 12ull + frame_len_64;
            if (
                total_len_64 > 0x7fffffffull ||
                total_wrapped_64 + total_len_64 > (uint64_t)out_buf_capacity ||
                total_wrapped_64 + total_len_64 > 0x7fffffffull
            ) {
                return 0;
            }
            total_wrapped_64 += total_len_64;
            prev_end = off + len;
        }
        uint32_t dst_end_cursor = (uint32_t)total_wrapped_64;
        for (uint32_t bi = block_count; bi > 0u; --bi) {
            const uint32_t b = bi - 1u;
            const uint32_t off = block_offsets[b];
            const uint32_t len = block_lengths[b];
            const uint32_t num_raw = (uint32_t)(((uint64_t)len + 131071ull) >> 17u);
            const uint32_t frame_len = 9u + (num_raw * 3u) + len;
            const uint32_t total_len = 12u + frame_len;
            const uint32_t dst_cursor = dst_end_cursor - total_len;
            uint8_t* const out_ptr = out_buf + dst_cursor;
            const uint32_t tail_len = len - ((num_raw - 1u) * 131072u);
            for (uint32_t si = num_raw; si > 0u; --si) {
                const uint32_t s = si - 1u;
                const uint32_t src_off = s * 131072u;
                const uint32_t slice_len = (s + 1u == num_raw) ? tail_len : 131072u;
                const uint32_t is_last = (s + 1u == num_raw) ? 1u : 0u;
                const uint32_t bhdr = is_last | (slice_len << 3u);
                uint8_t* const dst_slice = out_ptr + 21u + (s * (131072u + 3u));
                __builtin_memmove(dst_slice + 3u, packed + off + src_off, slice_len);
                dst_slice[0] = (uint8_t)(bhdr & 0xffu);
                dst_slice[1] = (uint8_t)((bhdr >> 8u) & 0xffu);
                dst_slice[2] = (uint8_t)((bhdr >> 16u) & 0xffu);
            }
            __builtin_memcpy(out_ptr, &mbc2_magic, 4u);
            __builtin_memcpy(out_ptr + 12u, &zstd_magic, 4u);
            out_ptr[16u] = 0xa0u;
            __builtin_memcpy(out_ptr + 17u, &len, 4u);
            uint32_t h1 = 0u;
            uint32_t h2 = 0u;
            hash_content_xxh32_pair(out_ptr + 12u, frame_len, FNV1A_OFFSET, MIX_OFFSET, &h1, &h2);
            if ((h1 | h2) == 0u) { h1 = 1u; }
            __builtin_memcpy(out_ptr + 4u, &h1, 4u);
            __builtin_memcpy(out_ptr + 8u, &h2, 4u);
            out_block_compressed_lengths[b] = total_len;
            dst_end_cursor = dst_cursor;
        }
        return (int32_t)total_wrapped_64;
    }
    if (
        (uint64_t)out_buf_ptr + out_buf_capacity > (uint64_t)packed_ptr &&
        (uint64_t)packed_ptr + packed_len > (uint64_t)out_buf_ptr
    ) {
        return 0;
    }
    uint32_t out_cursor = 0u;
    for (uint32_t b = 0u; b < block_count; ++b) {
        const uint32_t off = block_offsets[b];
        const uint32_t len = block_lengths[b];
        if (len == 0u || off > packed_len || len > packed_len - off) { return 0; }
        const uint64_t num_raw = ((uint64_t)len + 131071ull) >> 17u;
        const uint64_t frame_len_64 = 9ull + (num_raw * 3ull) + (uint64_t)len;
        const uint64_t total_len_64 = 12ull + frame_len_64;
        if (
            total_len_64 > 0x7fffffffull ||
            (uint64_t)out_cursor + total_len_64 > (uint64_t)out_buf_capacity ||
            (uint64_t)out_cursor + total_len_64 > 0x7fffffffull
        ) {
            return 0;
        }
        const uint32_t frame_len = (uint32_t)frame_len_64;
        const uint32_t total_len = (uint32_t)total_len_64;
        uint8_t* const out_ptr = out_buf + out_cursor;
        __builtin_memcpy(out_ptr, &mbc2_magic, 4u);
        __builtin_memcpy(out_ptr + 12u, &zstd_magic, 4u);
        out_ptr[16u] = 0xa0u;
        __builtin_memcpy(out_ptr + 17u, &len, 4u);
        const uint8_t* src_p = packed + off;
        uint8_t* dst_p = out_ptr + 21u;
        uint32_t remaining = len;
        while (remaining > 0u) {
            const uint32_t slice_len = remaining > 131072u ? 131072u : remaining;
            const uint32_t is_last = (remaining == slice_len) ? 1u : 0u;
            const uint32_t bhdr = is_last | (slice_len << 3u);
            dst_p[0] = (uint8_t)(bhdr & 0xffu);
            dst_p[1] = (uint8_t)((bhdr >> 8u) & 0xffu);
            dst_p[2] = (uint8_t)((bhdr >> 16u) & 0xffu);
            __builtin_memcpy(dst_p + 3u, src_p, slice_len);
            src_p += slice_len;
            dst_p += 3u + slice_len;
            remaining -= slice_len;
        }
        uint32_t h1 = 0u;
        uint32_t h2 = 0u;
        hash_content_xxh32_pair(out_ptr + 12u, frame_len, FNV1A_OFFSET, MIX_OFFSET, &h1, &h2);
        if ((h1 | h2) == 0u) { h1 = 1u; }
        __builtin_memcpy(out_ptr + 4u, &h1, 4u);
        __builtin_memcpy(out_ptr + 8u, &h2, 4u);
        out_block_compressed_lengths[b] = total_len;
        out_cursor += total_len;
    }
    return (int32_t)out_cursor;
}

__attribute__((visibility("default")))
int32_t pack_media_batch_unescaped_paths(
    uint32_t json_ptr,
    uint32_t json_len,
    uint32_t spans_ptr,
    uint32_t rows_count,
    uint32_t out_ptr,
    uint32_t out_cap
) {
    const uint64_t memory_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    if (
        (uint64_t)json_ptr + (uint64_t)json_len > memory_bytes ||
        (uint64_t)spans_ptr + (uint64_t)rows_count * 8ull > memory_bytes ||
        (uint64_t)out_ptr + (uint64_t)out_cap > memory_bytes
    ) {
        return -1;
    }
    const uint8_t* const json = (const uint8_t*)(uintptr_t)json_ptr;
    const uint32_t* const spans = (const uint32_t*)(uintptr_t)spans_ptr;
    uint8_t* const out = (uint8_t*)(uintptr_t)out_ptr;
    uint32_t cursor = 0u;
    for (uint32_t i = 0u; i < rows_count; ++i) {
        const uint32_t len_flags = spans[i * 2u + 1u];
        if ((len_flags & MEDIA_SPAN_FLAG_UNESCAPED) == 0u) { continue; }
        const uint32_t raw_len = len_flags & 0x7fffffffu;
        const uint32_t start = spans[i * 2u];
        if (raw_len < 3u || start > json_len || raw_len > json_len - start) { return -1; }
        const uint32_t inner_len = raw_len - 2u;
        if (inner_len >= out_cap - cursor) { return -2; }
        __builtin_memcpy(out + cursor, json + start + 1u, inner_len);
        cursor += inner_len;
        out[cursor++] = 0u;
    }
    return (int32_t)cursor;
}

static inline uint32_t dense_zip_read_u16_le(const uint8_t* p) {
    uint16_t v;
    __builtin_memcpy(&v, p, sizeof(v));
    return (uint32_t)v;
}

__attribute__((visibility("default")))
int32_t parse_dense_zip_cd_strict(
    uint32_t cd_ptr,
    uint32_t cd_len,
    uint32_t count,
    uint32_t dir_offset,
    uint32_t meta_ptr,
    uint32_t fn_bytes_ptr,
    uint32_t fn_cap,
    uint32_t hash_slots_ptr,
    uint32_t hash_mask,
    uint32_t hash_tagged,
    uint32_t out_dup_start_ptr,
    uint32_t out_dup_end_ptr,
    uint32_t out_fn_len_ptr
) {
    const uint64_t memory_bytes = (uint64_t)__builtin_wasm_memory_size(0) * WASM_PAGE_SIZE;
    const uint64_t hash_slot_count = (uint64_t)hash_mask + 1ull;
    if (
        count == 0u || count > 250000u ||
        hash_slot_count < 2ull || (hash_slot_count & (hash_slot_count - 1ull)) != 0ull ||
        hash_slot_count <= (uint64_t)count ||
        (uint64_t)cd_ptr + (uint64_t)cd_len > memory_bytes ||
        (uint64_t)meta_ptr + (uint64_t)count * 24ull > memory_bytes ||
        (uint64_t)fn_bytes_ptr + (uint64_t)fn_cap > memory_bytes ||
        (uint64_t)hash_slots_ptr + hash_slot_count * 4ull > memory_bytes ||
        (uint64_t)out_dup_start_ptr + 4ull > memory_bytes ||
        (uint64_t)out_dup_end_ptr + 4ull > memory_bytes ||
        (uint64_t)out_fn_len_ptr + 4ull > memory_bytes
    ) {
        return -6;
    }
    const uint8_t* const cd = (const uint8_t*)(uintptr_t)cd_ptr;
    uint32_t* const meta = (uint32_t*)(uintptr_t)meta_ptr;
    uint8_t* const fn_bytes = (uint8_t*)(uintptr_t)fn_bytes_ptr;
    uint32_t* const hash_slots = (uint32_t*)(uintptr_t)hash_slots_ptr;
    uint32_t* const out_dup_start = (uint32_t*)(uintptr_t)out_dup_start_ptr;
    uint32_t* const out_dup_end = (uint32_t*)(uintptr_t)out_dup_end_ptr;
    uint32_t* const out_fn_len = (uint32_t*)(uintptr_t)out_fn_len_ptr;
    uint32_t pos = 0u;
    uint32_t fn_pos = 0u;
    uint64_t local_end = 0ull;
    uint32_t has_dup = 0u;
    const uint64_t dir_off64 = (uint64_t)dir_offset;
    for (uint32_t row = 0u; row < count; ++row) {
        if (pos > cd_len || cd_len - pos < 46u) { return -1; }
        const uint8_t* rec = cd + pos;
        if (read_u32_le(rec) != 0x02014b50u) { return -1; }
        const uint32_t flags = dense_zip_read_u16_le(rec + 8u);
        const uint32_t method = dense_zip_read_u16_le(rec + 10u);
        const uint32_t sig = read_u32_le(rec + 16u);
        const uint32_t csz = read_u32_le(rec + 20u);
        const uint32_t usz = read_u32_le(rec + 24u);
        const uint32_t nlen = dense_zip_read_u16_le(rec + 28u);
        const uint32_t elen = dense_zip_read_u16_le(rec + 30u);
        const uint32_t clen = dense_zip_read_u16_le(rec + 32u);
        const uint32_t disk = dense_zip_read_u16_le(rec + 34u);
        const uint32_t ext_attr = rec[38u];
        const uint32_t loff = read_u32_le(rec + 42u);
        const uint32_t fn_start = pos + 46u;
        const uint64_t rec_end64 = (uint64_t)fn_start + (uint64_t)nlen + (uint64_t)elen + (uint64_t)clen;
        const uint32_t flags_ok = (method == 8u) ? ((flags & ~0x806u) == 0u) : (flags == 0u || flags == 0x800u);
        if (!flags_ok || (method != 0u && method != 8u) || usz == 0xffffffffu ||
            nlen == 0u || elen != 0u || clen != 0u || disk != 0u || rec_end64 > (uint64_t)cd_len ||
            (ext_attr & 0x10u) != 0u || cd[fn_start + nlen - 1u] == 0x2fu ||
            (uint64_t)loff != local_end ||
            (uint64_t)loff + 30ull + (uint64_t)nlen + (uint64_t)csz > dir_off64) {
            return -2;
        }
        if (nlen > fn_cap - fn_pos) { return -3; }
        const uint8_t* src = cd + fn_start;
        uint8_t* dst = fn_bytes + fn_pos;
        uint32_t hash = 2166136261u ^ nlen;
        uint32_t i = 0u;
#if defined(__wasm_simd128__)
        while (nlen - i >= 16u) {
            const v128_t v20 = wasm_i8x16_splat(0x20);
            const v128_t v5e = wasm_i8x16_splat(0x5e);
            const v128_t v = wasm_v128_load(src + i);
            if (wasm_i8x16_bitmask(wasm_u8x16_gt(wasm_i8x16_sub(v, v20), v5e)) != 0) { return -4; }
            wasm_v128_store(dst + i, v);
            for (uint32_t k = 0u; k < 16u; ++k) {
                hash = (hash ^ dst[i + k]) * 16777619u;
            }
            i += 16u;
        }
#endif
        for (; i < nlen; ++i) {
            const uint8_t b = src[i];
            if ((uint32_t)(b - 0x20u) > 0x5eu) { return -4; }
            dst[i] = b;
            hash = (hash ^ b) * 16777619u;
        }
        const uint32_t base = row * 6u;
        meta[base] = loff;
        meta[base + 1u] = csz;
        meta[base + 2u] = usz;
        meta[base + 3u] = method;
        meta[base + 4u] = sig;
        meta[base + 5u] = fn_pos;
        const uint32_t tag = hash_tagged ? (hash & 0xfff00000u) : 0u;
        uint32_t slot = hash & hash_mask;
        for (;;) {
            const uint32_t stored = hash_slots[slot];
            if (stored == 0u) {
                hash_slots[slot] = tag | (row + 1u);
                break;
            }
            if (!hash_tagged || (stored & 0xfff00000u) == tag) {
                const uint32_t prev = (hash_tagged ? (stored & 0x000fffffu) : stored) - 1u;
                const uint32_t pstart = meta[prev * 6u + 5u];
                const uint32_t pend = (prev + 1u == row) ? fn_pos : meta[(prev + 1u) * 6u + 5u];
                if (pend - pstart == nlen) {
                    int eq = 1;
                    for (uint32_t k = 0u; k < nlen; ++k) {
                        if (fn_bytes[pstart + k] != dst[k]) { eq = 0; break; }
                    }
                    if (eq) {
                        if (!has_dup) {
                            has_dup = 1u;
                            *out_dup_start = fn_pos;
                            *out_dup_end = fn_pos + nlen;
                        }
                        break;
                    }
                }
            }
            slot = (slot + 1u) & hash_mask;
        }
        pos = (uint32_t)rec_end64;
        local_end = (uint64_t)loff + 30ull + (uint64_t)nlen + (uint64_t)csz;
        fn_pos += nlen;
    }
    if (pos != cd_len || local_end != dir_off64) { return -5; }
    *out_fn_len = fn_pos;
    return has_dup ? 1 : 0;
}
