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
static uint32_t crc32_multiply_mod(uint32_t a, uint32_t b) {
    uint32_t result = 0u;
    for (uint32_t bit = 0x80000000u; bit != 0u; bit >>= 1u) {
        if ((a & bit) != 0u) { result ^= b; }
        b = (b >> 1u) ^ ((b & 1u) != 0u ? 0xedb88320u : 0u);
    }
    return result;
}

typedef struct {
    uint32_t length;
    uint32_t table[8][16];
} Crc32Shift;

// These powers depend only on the CRC polynomial, not on imported content.
// Build them once instead of repeating the same squarings for every length.
static uint32_t crc32_shift_powers[32];
static uint32_t crc32_shift_powers_initialized;

static void crc32_prepare_shift(Crc32Shift* shift, uint32_t length) {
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
    uint32_t basis[32];
    basis[31] = factor;
    for (uint32_t i = 31u; i > 0u; --i) {
        const uint32_t previous = basis[i];
        basis[i - 1u] = (previous >> 1u) ^ ((previous & 1u) != 0u ? 0xedb88320u : 0u);
    }
    for (uint32_t nibble = 0u; nibble < 8u; ++nibble) {
        shift->table[nibble][0] = 0u;
        for (uint32_t value = 1u; value < 16u; ++value) {
            const uint32_t bit = (uint32_t)__builtin_ctz(value);
            shift->table[nibble][value] =
                shift->table[nibble][value & (value - 1u)] ^ basis[nibble * 4u + bit];
        }
    }
    shift->length = length;
}

static inline uint32_t crc32_shift(const Crc32Shift* shift, uint32_t crc) {
    return shift->table[0][crc & 15u] ^ shift->table[1][(crc >> 4u) & 15u] ^
        shift->table[2][(crc >> 8u) & 15u] ^ shift->table[3][(crc >> 12u) & 15u] ^
        shift->table[4][(crc >> 16u) & 15u] ^ shift->table[5][(crc >> 20u) & 15u] ^
        shift->table[6][(crc >> 24u) & 15u] ^ shift->table[7][crc >> 28u];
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

static __attribute__((always_inline)) inline uint32_t crc32_bytes_serial(const uint8_t* data, uint32_t length) {
    uint32_t crc = 0xffffffffu;
    uint32_t offset = 0u;
    while (length - offset >= 16u) {
        crc = crc32_step16(data + offset, crc);
        offset += 16u;
    }
    return ~crc32_tail_bytes(data, length, offset, crc);
}

/* Four interleaved eight-byte lanes using scalar uint32 splits cover medium
 * spans (>= 64 B) cleanly in registers. For larger spans (>= 16 KiB) with
 * WASM SIMD128, 32 structure-of-arrays lanes advance via nibble swizzles
 * (0.5 table ops/byte, zero L1D table lookups) over tiled 16x16 transposes. */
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
static Crc32Shift crc32_shift_512;
static Crc32Shift crc32_shift_1024;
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
    crc32_prepare_shift(&crc32_shift_512, 512u);
    crc32_prepare_shift(&crc32_shift_1024, 1024u);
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
    for (uint32_t off = 0u; off < lane_len; off += 64u) {
        crc32_simd_transpose16(chunk + off, lane_len, 4u, crc32_simd_tile_a);
        crc32_simd_transpose16(chunk + 16u * lane_len + off, lane_len, 4u, crc32_simd_tile_b);
        crc32_simd_step32(st, crc32_simd_tile_a, crc32_simd_tile_b, 64u);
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

static uint32_t crc32_update_bytes(uint32_t crc, const uint8_t* data, uint32_t length) {
    crc32_ensure_tables();
    uint32_t pos = 0u;
#if defined(__wasm_simd128__)
    if (length >= 16384u) {
        crc32_ensure_simd_tables();
        while (length - pos >= 32768u) {
            crc = crc32_simd_fold_chunk(crc, data + pos, 1024u, &crc32_shift_1024);
            pos += 32768u;
        }
        if (length - pos >= 16384u) {
            crc = crc32_simd_fold_chunk(crc, data + pos, 512u, &crc32_shift_512);
            pos += 16384u;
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

#if defined(TERM_BANK_CRC_TEST)
__attribute__((visibility("default")))
uint32_t term_bank_crc32_test(uint32_t data_ptr, uint32_t length) {
    return crc32_bytes((const uint8_t*)(uintptr_t)data_ptr, length);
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
static Crc32Shift source_crc_shifts[64];
static uint32_t source_crc_hot_length = 0u;
static uint32_t source_crc_hot_byte_table[4][256];

static void source_crc_promote_hot_shift(const Crc32Shift* shift) {
    for (uint32_t b = 0u; b < 4u; ++b) {
        const uint32_t* lo_tbl = shift->table[b * 2u];
        const uint32_t* hi_tbl = shift->table[b * 2u + 1u];
        uint32_t* dst = source_crc_hot_byte_table[b];
        for (uint32_t hi = 0u; hi < 16u; ++hi) {
            const uint32_t hv = hi_tbl[hi];
            const uint32_t base = hi << 4u;
            for (uint32_t lo = 0u; lo < 16u; ++lo) {
                dst[base | lo] = hv ^ lo_tbl[lo];
            }
        }
    }
    source_crc_hot_length = shift->length;
}

static inline uint32_t crc32_shift_hot(uint32_t crc) {
    return source_crc_hot_byte_table[0][crc & 0xffu] ^
        source_crc_hot_byte_table[1][(crc >> 8u) & 0xffu] ^
        source_crc_hot_byte_table[2][(crc >> 16u) & 0xffu] ^
        source_crc_hot_byte_table[3][crc >> 24u];
}

static Crc32Shift* source_crc_shift_for_length(Crc32Shift* previous, uint32_t length) {
    if (previous->length == length) { return previous; }
    Crc32Shift* slot = &source_crc_shifts[length % 64u];
    if (slot->length != length) { crc32_prepare_shift(slot, length); }
    return slot;
}

/* These gaps are usually short row fields, separators, or array wrappers.
 * Both the initial and returned state use the ordinary complemented CRC. */
static inline uint32_t crc32_update_gap(uint32_t crc, const uint8_t* data, uint32_t length) {
    if (length >= 64u) {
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
    Crc32Shift* shift;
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
    state->shift = &source_crc_shifts[0];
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
    if (source_crc_hot_length == length) {
        state->crc = crc32_shift_hot(state->crc) ^ glossary_crc;
    } else {
        const int repeated = state->shift->length == length;
        state->shift = source_crc_shift_for_length(state->shift, length);
        if (repeated && witness != 0xffffffffu) {
            source_crc_promote_hot_shift(state->shift);
            state->crc = crc32_shift_hot(state->crc) ^ glossary_crc;
        } else {
            state->crc = crc32_shift(state->shift, state->crc) ^ glossary_crc;
        }
    }
    state->cursor = start + length;
    /* Read a distance-window witness before replacing the same modulo slot. */
    state->ring[index % SOURCE_CRC_RING_SIZE] = (SourceCrcRingEntry){index, length, glossary_crc};
}

#if defined(TERM_BANK_CRC_TEST)
__attribute__((visibility("default")))
uint32_t term_bank_crc32_combine_test(uint32_t first, uint32_t second, uint32_t second_length) {
    Crc32Shift shift;
    crc32_prepare_shift(&shift, second_length);
    return crc32_shift(&shift, first) ^ second;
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
    Crc32Shift* shift = &source_crc_shifts[0];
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
                shift = source_crc_shift_for_length(shift, glossary_length);
                crc = crc32_shift(shift, crc) ^ glossary_crc;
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

static uint32_t skip_ws(const uint8_t* src, uint32_t len, uint32_t i) {
    while (i < len && is_ws(src[i])) { ++i; }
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

static __attribute__((always_inline)) inline int parse_string_span_with_escape(
    const uint8_t* src, uint32_t len, uint32_t start, uint32_t* out_end, uint32_t* out_has_escape
) {
    if (start >= len || src[start] != '"') { return 0; }
    uint32_t i = start + 1u;
    if (i < len && src[i] == '"') {
        *out_end = i + 1u;
        if (out_has_escape != 0) { *out_has_escape = 0u; }
        return 1;
    }
    uint32_t has_escape = 0u;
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
            const uint32_t mask = (uint32_t)wasm_i8x16_bitmask(special);
            if (mask != 0u) {
                i += (uint32_t)__builtin_ctz(mask);
                if (src[i] == '"') {
                    *out_end = i + 1u;
                    if (out_has_escape != 0) { *out_has_escape = has_escape; }
                    return 1;
                }
                goto handle_special;
            }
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
                // On little-endian WASM the first marked byte is exact, even
                // when subtraction borrows mark a later byte spuriously.
                i += (uint32_t)__builtin_ctzll(special) / 8u;
                break;
            }
            i += 8u;
        }
        if (i >= len) { break; }
#if defined(__wasm_simd128__)
    handle_special:;
#endif
        uint8_t c = src[i];
        if (c == '"') {
            *out_end = i + 1u;
            if (out_has_escape != 0) { *out_has_escape = has_escape; }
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
        ++i;
    }
    return 0;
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
            if (se + 1u >= len || src[se] != ',' || src[se + 1u] != ' ') { return 0; }
            const uint8_t f = src[p + 1u];
            if ((f == 'i' || f == '\\') && media_hint != 0 && *media_hint == 0u &&
                is_media_marker_at(src, se, p)) {
                local_media = 1u;
            }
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
                if (se + 1u >= len || src[se] != ',' || src[se + 1u] != ' ') { return 0; }
                const uint8_t f1 = src[dp + 1u];
                if ((f1 == 'i' || f1 == '\\') && media_hint != 0 && *media_hint == 0u &&
                    is_media_marker_at(src, se, dp)) {
                    local_media = 1u;
                }
                dp = se + 2u;
                if (consume_glossary_literal(src, len, &dp, code_open, sizeof(code_open) - 1u)) {
                    if (dp >= len || src[dp] != '"') { return 0; }
                    if (!parse_string_span(src, len, dp, &se)) { return 0; }
                    if (se + 1u >= len || src[se] != ',' || src[se + 1u] != ' ') { return 0; }
                    const uint8_t f2 = src[dp + 1u];
                    if ((f2 == 'i' || f2 == '\\') && media_hint != 0 && *media_hint == 0u &&
                        is_media_marker_at(src, se, dp)) {
                        local_media = 1u;
                    }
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
        } else if (consume_glossary_literal(src, len, &p, "details\",", 9u)) {
        } else {
            return COMPACT_TAG_MISS;
        }
    } else if (tag0 == 's') {
        if (consume_glossary_literal(src, len, &p, "span\",", 6u)) {
        } else if (consume_glossary_literal(src, len, &p, "summary\",", 9u)) {
        } else {
            return COMPACT_TAG_MISS;
        }
    } else if (tag0 == 'l') {
        if (!consume_glossary_literal(src, len, &p, "li\",", 4u)) { return COMPACT_TAG_MISS; }
    } else if (tag0 == 'o') {
        if (!consume_glossary_literal(src, len, &p, "ol\",", 4u)) { return COMPACT_TAG_MISS; }
    } else if (tag0 == 'u') {
        if (!consume_glossary_literal(src, len, &p, "ul\",", 4u)) { return COMPACT_TAG_MISS; }
    } else if (tag0 == 'a') {
        if (!consume_glossary_literal(src, len, &p, "a\",", 3u)) { return COMPACT_TAG_MISS; }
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

static int try_consume_spaced_div_or_ul_prefix(
    const uint8_t* src,
    uint32_t len,
    uint32_t start,
    uint32_t* out_value_start,
    uint32_t* media_hint
) {
    static const char div_data[] = "{\"tag\": \"div\", \"data\": {\"content\": ";
    static const char ul_glossary[] = "{\"tag\": \"ul\", \"data\": {\"content\": \"glossary\"}, \"content\": ";
    static const char after_data[] = "}, \"content\": ";
    uint32_t p = start;
    if (consume_glossary_literal(src, len, &p, ul_glossary, sizeof(ul_glossary) - 1u)) {
        *out_value_start = p;
        return 1;
    }
    p = start;
    if (consume_glossary_literal(src, len, &p, div_data, sizeof(div_data) - 1u)) {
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
                        uint32_t sp = i;
                        if (consume_glossary_literal(src, len, &sp, style_lst, sizeof(style_lst) - 1u) &&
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
            if (c == '{' && depth > 2u) {
                if (i + 12u < len && src[i + 1u] == '"' && src[i + 2u] == 't' && src[i + 7u] == ' ') {
                    const uint8_t tag_ch = src[i + 9u];
                    if (tag_ch == 'r' && depth + 2u < MAX_JSON_NESTING) {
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
                        if (try_consume_spaced_leaf_span(src, len, i, &span_end, media_hint)) {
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
                    } else if ((tag_ch == 'd' || tag_ch == 'u') && depth + 1u < MAX_JSON_NESTING) {
                        uint32_t value_start = 0u;
                        if (try_consume_spaced_div_or_ul_prefix(src, len, i, &value_start, media_hint)) {
                            if (normalization_hint != 0) { *normalization_hint = 1u; }
                            parents[depth - 1u] = next_state;
                            ++depth;
                            state = OBJECT_VALUE;
                            i = value_start;
                            continue;
                        }
                    }
                } else if (i + 13u < len && src[i + 1u] == '"' && src[i + 2u] == 't' && src[i + 7u] == '"' &&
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
                // Fast-consume leaf {"tag": "li", "content": "..."} items (and adjacent comma-separated siblings)
                // without pushing/popping container frames through the general state machine.
                static const char spaced_li_open[] = "{\"tag\": \"li\", \"content\": ";
                static const char compact_li_open[] = "{\"content\":";
                static const char compact_li_close[] = ",\"tag\":\"li\"}";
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
                } else {
                    p = i;
                    if (state != OBJECT_VALUE &&
                        consume_glossary_literal(src, len, &p, compact_li_open, sizeof(compact_li_open) - 1u) &&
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
                            state = ARRAY_AFTER_VALUE;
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
                            continue;
                        }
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
    uint32_t depth, uint32_t* out_end, GlossaryImagePath* out
) {
    *out = (GlossaryImagePath){0u, 0u, 0u};
    if (start >= len) { return 0; }
    const uint8_t first = src[start];
    if (first != '[' && first != '{') {
        return project_skip_value(src, len, start, out_end);
    }
    if (depth >= MAX_JSON_NESTING) { return 0; }
    if (first == '[') {
        if (role == MEDIA_GLOSSARY_ITEM) {
            return parse_composite_span(src, len, start, out_end);
        }
        uint32_t i = project_skip_ws(src, len, start + 1u);
        if (i < len && src[i] == ']') { *out_end = i + 1u; return 1; }
        while (i < len) {
            uint32_t end;
            GlossaryImagePath item;
            if (!project_glossary_image_value(src, len, i,
                role == MEDIA_GLOSSARY ? MEDIA_GLOSSARY_ITEM : MEDIA_STRUCTURED_CONTENT,
                depth + 1u, &end, &item)) { return 0; }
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
    uint32_t selector = 0u;
    GlossaryImagePath path = {0u, 0u, 0u};
    GlossaryImagePath content = {0u, 0u, 0u};
    uint32_t i = project_skip_ws(src, len, start + 1u);
    if (i < len && src[i] == '}') { *out_end = i + 1u; return 1; }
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
                depth + 1u, &value_end, &content)) { return 0; }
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
                    json_string_matches_ascii(src, value_start, value_end, "structured-content", 18u) ? 2u : 0u;
            } else {
                selector = json_string_matches_ascii(src, value_start, value_end, "img", 3u) ? 1u : 0u;
            }
        }
        i = project_skip_ws(src, len, value_end);
        if (i >= len) { return 0; }
        if (src[i] == '}') {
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
    if (!project_glossary_image_value(src, source_length, start, MEDIA_GLOSSARY, 0u, &end, &path) ||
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
 * Writes (abs_token_start, token_len | unescaped_flag) into out_spans[2*i..2*i+1].
 * Bit 31 of length is set when the quoted JSON string contains no backslashes
 * (direct UTF-8 inner bytes at start+1..start+len-1). Writes (0, 0) for rows
 * requiring the JS fallback (multi-image, empty, malformed, or unsupported). */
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
            out_spans[i * 2u + 1u] = 0u;
            continue;
        }
        const uint32_t g_start = metas[row_idx].glossary_start;
        const uint32_t g_len = metas[row_idx].glossary_length;
        if (g_len == 0u || g_start > json_length || g_len > json_length - g_start) {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = 0u;
            continue;
        }
        const uint8_t* const g = json + g_start;
        const uint32_t start = skip_ws(g, g_len, 0u);
        if (start >= g_len || g[start] != '[') {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = 0u;
            continue;
        }
        GlossaryImagePath path;
        uint32_t end;
        if (!project_glossary_image_value(g, g_len, start, MEDIA_GLOSSARY, 0u, &end, &path) ||
            skip_ws(g, g_len, end) != g_len || path.count != 1u || path.length < 2u ||
            path.length >= 0x80000000u) {
            out_spans[i * 2u] = 0u;
            out_spans[i * 2u + 1u] = 0u;
            continue;
        }
        uint32_t unescaped = 0x80000000u;
        const uint8_t* const p_bytes = g + path.start + 1u;
        const uint32_t inner_len = path.length - 2u;
        for (uint32_t j = 0u; j < inner_len; ++j) {
            if (p_bytes[j] == '\\') {
                unescaped = 0u;
                break;
            }
        }
        out_spans[i * 2u] = g_start + path.start;
        out_spans[i * 2u + 1u] = path.length | unescaped;
    }
    return 1u;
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
    if (i + 1u < len && src[i] == ',') {
        const uint8_t c1 = src[i + 1u];
        if (!is_ws(c1)) {
            *position = i + 1u;
            return 1;
        }
        if (c1 == ' ' && i + 2u < len && !is_ws(src[i + 2u])) {
            *position = i + 2u;
            return 1;
        }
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
    int* sequence_fast_valid
) {
    if (row_start >= len || src[row_start] != '[') { return 0; }
    uint32_t i = skip_ws(src, len, row_start + 1u);
    uint32_t end = 0u;
    uint32_t expression_escaped = 0u;
    uint32_t reading_escaped = 0u;

    if (!parse_string_span_with_escape(src, len, i, &end, &expression_escaped)) { return 0; }
    meta->expression_start = i;
    meta->expression_length = end - i;
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (!parse_string_span_with_escape(src, len, i, &end, &reading_escaped)) { return 0; }
    meta->reading_start = i;
    meta->reading_length = end - i;
    if (key_escape_mask != 0) { *key_escape_mask = expression_escaped | (reading_escaped << 1u); }
    i = end;
    if (!next_format3_field(src, len, &i)) { return 0; }

    if (prior_count > 0u) {
        const TermRowMeta* prev = &prior_rows[prior_count - 1u];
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
    if (
        !(glossary_witness != 0 && reuse_validated_glossary(
            src, len, i, prior_rows, prior_count, meta, &end, glossary_witness, glossary_lookback
        )) &&
        !(glossary_second == '{' && parse_compact_glossary_list(src, len, i, &end, media_hints)) &&
        !(glossary_second == '"' && parse_compact_plain_string_array(
            src, len, i, &end, media_hints ? &meta->glossary_may_contain_media : 0
        )) &&
        !parse_value_span_with_glossary_hints(
            src, len, i, &end,
            media_hints ? &meta->glossary_may_contain_media : 0,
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
    int* sequence_fast_valid
) {
    if (score_fast_valid != 0) { *score_fast_valid = 0; }
    if (sequence_fast_valid != 0) { *sequence_fast_valid = 0; }
    if (validate_glossary_types) {
        return parse_format3_row(
            src, len, row_start, out_meta, media_hints, out_next,
            prior_rows, prior_count, glossary_witness, glossary_lookback, key_escape_mask,
            score_token_end, sequence_token_end,
            score_fast_value, score_fast_valid, sequence_fast_value, sequence_fast_valid
        );
    }
    if (row_start >= len || src[row_start] != '[') { return 0; }
    clear_term_row_meta(out_meta);
    // Missing generic keys remain conservative; only validated literal keys
    // clear a bit. The fused caller consumes this mask before the next row.
    if (key_escape_mask != 0) { *key_escape_mask = 3u; }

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
            uint32_t* media_hint = media_hints ? &out_meta->glossary_may_contain_media : 0;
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

static inline uint32_t xxh32_finalize(uint32_t h32) {
    h32 ^= h32 >> 15u;
    h32 *= 2246822519u;
    h32 ^= h32 >> 13u;
    h32 *= 3266489917u;
    h32 ^= h32 >> 16u;
    return h32;
}

static void hash_content_xxh32_pair(const uint8_t* src, uint32_t length, uint32_t seed1, uint32_t seed2, uint32_t* out1, uint32_t* out2) {
    const uint8_t* p = src;
    const uint8_t* const end = src + length;
    uint32_t h1;
    uint32_t h2;
#if defined(__wasm_simd128__)
    // Keep persisted hashes identical. Larger SIMD inputs regress on Chromium.
    if (length >= 64u && length <= 512u) {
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

/* Matches compact tokens starting at p (ch is '{' or '}').
 * Returns source bytes consumed (0 if no match) and writes code to *out_code. */
static inline __attribute__((always_inline)) uint32_t match_compact_sc_token(
    const uint8_t ch,
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code
) {
    if (ch == '{') {
        /* "{\"tag\":\"" in little-endian u64 = 0x223a22676174227bULL */
        if (rem >= 8u && load_u64_unaligned(p) == 0x223a22676174227bULL) {
            if (rem >= 19u) {
                const uint8_t t = p[8];
                if (t == 'd') {
                    const uint8_t t1 = p[9];
                    if (t1 == 'i') {
                        if (rem >= 32u && bytes_equal_lit(p + 8, "div\",\"data\":{\"content\":\"", 24u)) { *out_code = 0x03u; return 32u; }
                        if (rem >= 24u && bytes_equal_lit(p + 8, "div\",\"content\":", 15u)) {
                            if (p[23] == '[') { *out_code = 0x07u; return 24u; }
                            if (p[23] == '"') { *out_code = 0x10u; return 24u; }
                        }
                        if (rem >= 22u && bytes_equal_lit(p + 8, "div\",\"style\":{", 14u)) { *out_code = 0x1Eu; return 22u; }
                    } else if (t1 == 'e') {
                        if (rem >= 36u && bytes_equal_lit(p + 8, "details\",\"data\":{\"content\":\"", 28u)) { *out_code = 0x04u; return 36u; }
                    }
                } else if (t == 's') {
                    const uint8_t t1 = p[9];
                    if (t1 == 'p') {
                        const uint8_t k = p[15];
                        if (k == 'd' && rem >= 33u && bytes_equal_lit(p + 8, "span\",\"data\":{\"content\":\"", 25u)) { *out_code = 0x06u; return 33u; }
                        if (k == 'c' && rem >= 24u && bytes_equal_lit(p + 8, "span\",\"content\":", 16u)) { *out_code = 0x0Eu; return 24u; }
                        if (k == 't' && rem >= 23u && bytes_equal_lit(p + 8, "span\",\"title\":\"", 15u)) { *out_code = 0x13u; return 23u; }
                        if (k == 's' && rem >= 23u && bytes_equal_lit(p + 8, "span\",\"style\":{", 15u)) { *out_code = 0x14u; return 23u; }
                        if (k == 'l' && rem >= 22u && bytes_equal_lit(p + 8, "span\",\"lang\":\"", 14u)) { *out_code = 0x15u; return 22u; }
                    } else if (t1 == 'u') {
                        if (rem >= 36u && bytes_equal_lit(p + 8, "summary\",\"data\":{\"content\":\"", 28u)) { *out_code = 0x05u; return 36u; }
                    }
                } else if (t == 'l') {
                    if (rem >= 31u && bytes_equal_lit(p + 8, "li\",\"data\":{\"content\":\"", 23u)) { *out_code = 0x1Cu; return 31u; }
                    if (rem >= 23u && bytes_equal_lit(p + 8, "li\",\"content\":", 14u)) {
                        if (p[22] == '[') { *out_code = 0x08u; return 23u; }
                        if (p[22] == '"') { *out_code = 0x0Fu; return 23u; }
                    }
                } else if (t == 'a') {
                    if (bytes_equal_lit(p + 8, "a\",\"href\":\"", 11u)) {
                        if (rem >= 26u && bytes_equal_lit(p + 19, "?query=", 7u)) { *out_code = 0x11u; return 26u; }
                        *out_code = 0x12u;
                        return 19u;
                    }
                } else if (t == 'u') {
                    if (rem >= 31u && bytes_equal_lit(p + 8, "ul\",\"data\":{\"content\":\"", 23u)) { *out_code = 0x1Du; return 31u; }
                    if (rem >= 23u && bytes_equal_lit(p + 8, "ul\",\"content\":[", 15u)) { *out_code = 0x0Bu; return 23u; }
                } else if (t == 'o') {
                    if (rem >= 31u && bytes_equal_lit(p + 8, "ol\",\"data\":{\"content\":\"", 23u)) { *out_code = 0x1Bu; return 31u; }
                    if (rem >= 23u && bytes_equal_lit(p + 8, "ol\",\"content\":[", 15u)) { *out_code = 0x0Cu; return 23u; }
                }
            }
            *out_code = 0x16u;
            return 8u;
        }
        /* "{\"conten" in little-endian u64 = 0x6e65746e6f63227bULL */
        if (rem >= 12u && load_u64_unaligned(p) == 0x6e65746e6f63227bULL && load_u32_unaligned(p + 8) == 0x223a2274U) {
            *out_code = 0x1Au;
            return 12u;
        }
        /* "{\"type\":" in little-endian u64 = 0x3a2265707974227bULL */
        if (rem >= 9u && load_u64_unaligned(p) == 0x3a2265707974227bULL && p[8] == '"') {
            *out_code = 0x1Fu;
            return 9u;
        }
        return 0u;
    }
    /* ch == '}' : "},\"conte" = 0x65746e6f63222c7dULL, "nt\":" = 0x3a22746eU */
    if (rem >= 12u && load_u64_unaligned(p) == 0x65746e6f63222c7dULL && load_u32_unaligned(p + 8) == 0x3a22746eU) {
        if (rem >= 13u && p[12] == '[') { *out_code = 0x17u; return 13u; }
        if (rem >= 13u && p[12] == '"') { *out_code = 0x18u; return 13u; }
        *out_code = 0x19u;
        return 12u;
    }
    return 0u;
}

static inline __attribute__((always_inline)) uint32_t match_spaced_sc_token(
    const uint8_t ch,
    const uint8_t* const p,
    const uint32_t rem,
    uint8_t* const out_code
) {
    if (ch == '{') {
        /* "{\"tag\": " = 0x203a22676174227bULL, p[8] == '"' */
        if (rem >= 9u && load_u64_unaligned(p) == 0x203a22676174227bULL && p[8] == '"') {
            if (rem >= 22u) {
                const uint8_t t = p[9];
                if (t == 'd') {
                    const uint8_t k = p[16];
                    if (k == 'd') {
                        if (rem >= 36u && bytes_equal_lit(p + 9, "div\", \"data\": {\"content\": \"", 27u)) { *out_code = 0x03u; return 36u; }
                        if (rem >= 34u && bytes_equal_lit(p + 9, "div\", \"data\": {\"class\": \"", 25u)) { *out_code = 0x19u; return 34u; }
                    }
                    if (k == 'c' && rem >= 27u && bytes_equal_lit(p + 9, "div\", \"content\": [", 18u)) { *out_code = 0x06u; return 27u; }
                    if (k == 's' && rem >= 25u && bytes_equal_lit(p + 9, "div\", \"style\": {", 16u)) { *out_code = 0x13u; return 25u; }
                    if (k == 'l' && rem >= 24u && bytes_equal_lit(p + 9, "div\", \"lang\": \"", 15u)) { *out_code = 0x1Eu; return 24u; }
                } else if (t == 'l') {
                    if (rem >= 26u && bytes_equal_lit(p + 9, "li\", \"content\": ", 16u)) {
                        if (p[25] == '"') { *out_code = 0x07u; return 26u; }
                        if (p[25] == '[') { *out_code = 0x08u; return 26u; }
                    }
                } else if (t == 's') {
                    const uint8_t k = p[17];
                    if (k == 'd' && rem >= 37u && bytes_equal_lit(p + 9, "span\", \"data\": {\"content\": \"", 28u)) { *out_code = 0x05u; return 37u; }
                    if (k == 't' && rem >= 26u && bytes_equal_lit(p + 9, "span\", \"title\": \"", 17u)) { *out_code = 0x0Eu; return 26u; }
                    if (k == 'l' && rem >= 25u && bytes_equal_lit(p + 9, "span\", \"lang\": \"", 16u)) { *out_code = 0x0Fu; return 25u; }
                    if (k == 'c' && rem >= 27u && bytes_equal_lit(p + 9, "span\", \"content\": ", 18u)) { *out_code = 0x10u; return 27u; }
                    if (k == 's' && rem >= 26u && bytes_equal_lit(p + 9, "span\", \"style\": {", 17u)) { *out_code = 0x11u; return 26u; }
                } else if (t == 'r') {
                    if (rem >= 28u && bytes_equal_lit(p + 9, "ruby\", \"content\": [", 19u)) { *out_code = 0x0Bu; return 28u; }
                    if (rem >= 26u && bytes_equal_lit(p + 9, "rt\", \"content\": \"", 17u)) { *out_code = 0x0Cu; return 26u; }
                } else if (t == 'u') {
                    if (rem >= 35u && bytes_equal_lit(p + 9, "ul\", \"data\": {\"content\": \"", 26u)) { *out_code = 0x04u; return 35u; }
                    if (rem >= 26u && bytes_equal_lit(p + 9, "ul\", \"content\": [", 17u)) { *out_code = 0x1Cu; return 26u; }
                } else if (t == 'a') {
                    if (bytes_equal_lit(p + 9, "a\", \"href\": \"", 13u)) { *out_code = 0x12u; return 22u; }
                } else if (t == 't') {
                    const uint8_t t1 = p[10];
                    if (t1 == 'd' && rem >= 33u && bytes_equal_lit(p + 9, "td\", \"data\": {\"class\": \"", 24u)) { *out_code = 0x1Bu; return 33u; }
                    if (t1 == 'h' && rem >= 26u && bytes_equal_lit(p + 9, "th\", \"content\": \"", 17u)) { *out_code = 0x1Du; return 26u; }
                } else if (t == 'i') {
                    if (rem >= 24u && bytes_equal_lit(p + 9, "img\", \"path\": \"", 15u)) { *out_code = 0x1Fu; return 24u; }
                }
            }
            *out_code = 0x14u;
            return 9u;
        }
        /* "{\"class\"" = 0x227373616c63227bULL */
        if (rem >= 11u && load_u64_unaligned(p) == 0x227373616c63227bULL && p[8] == ':' && p[9] == ' ' && p[10] == '"') {
            *out_code = 0x18u;
            return 11u;
        }
        /* "{\"conten" = 0x6e65746e6f63227bULL, "t\": \"" */
        if (rem >= 13u && load_u64_unaligned(p) == 0x6e65746e6f63227bULL && load_u32_unaligned(p + 8) == 0x203a2274U && p[12] == '"') {
            *out_code = 0x1Au;
            return 13u;
        }
        return 0u;
    }
    /* ch == '}' : "}, \"cont" = 0x746e6f6322202c7dULL, "ent\": " = 0x203a22746e65 */
    if (rem >= 14u && load_u64_unaligned(p) == 0x746e6f6322202c7dULL &&
        load_u32_unaligned(p + 8) == 0x22746e65U && p[12] == ':' && p[13] == ' ') {
        if (rem >= 15u && p[14] == '[') { *out_code = 0x15u; return 15u; }
        if (rem >= 15u && p[14] == '"') { *out_code = 0x16u; return 15u; }
        *out_code = 0x17u;
        return 14u;
    }
    return 0u;
}

/* RFC-8259 1-byte structured-content JSON tokenization inside raw-v6.
 * Control bytes 0x01..0x08, 0x0B, 0x0C, 0x0E..0x1F can never appear
 * unescaped in valid RFC-8259 UTF-8 JSON. Marker byte 0x01 selects the
 * compact table and 0x02 selects the spaced table. Any disallowed raw
 * control byte in the source aborts tokenization so the caller falls back
 * to a lossless raw memcpy. */
static uint32_t encode_structured_content_glossary_tokens(
    const uint8_t* const g,
    const uint32_t glossary_len,
    uint8_t* const out_start
) {
    if (glossary_len < 64u || g[0] != '[' || g[1] != '{') {
        return 0u;
    }
    int spaced = 0;
    uint32_t i = 0u;
    uint8_t* dst = out_start;
    if (bytes_equal_lit(g, "[{\"type\":\"structured-content\",\"content\":", 40u)) {
        *dst++ = 0x01u;
        if (g[40] == '[') {
            *dst++ = 0x01u;
            i = 41u;
        } else {
            *dst++ = 0x02u;
            i = 40u;
        }
    } else if (bytes_equal_lit(g, "[{\"type\": \"structured-content\", \"content\": ", 43u)) {
        spaced = 1;
        *dst++ = 0x02u;
        if (g[43] == '[') {
            *dst++ = 0x01u;
            i = 44u;
        } else {
            *dst++ = 0x02u;
            i = 43u;
        }
    } else {
        return 0u;
    }

#if defined(__wasm_simd128__)
    const v128_t v_0x20 = wasm_i8x16_splat(0x20);
    const v128_t v_lbrace = wasm_i8x16_splat('{');
    const v128_t v_rbrace = wasm_i8x16_splat('}');

    if (!spaced) {
        while (i + 16u <= glossary_len) {
            /* Consume back-to-back brace tokens (e.g. "},"content":[{"tag":"div"...) without SIMD overhead. */
            while (i < glossary_len) {
                const uint8_t c0 = g[i];
                if (c0 != '{' && c0 != '}') { break; }
                uint8_t code = 0u;
                const uint32_t consumed = match_compact_sc_token(c0, g + i, glossary_len - i, &code);
                if (consumed == 0u) { break; }
                *dst++ = code;
                i += consumed;
            }
            if (i + 16u > glossary_len) { break; }
            const v128_t v = wasm_v128_load(g + i);
            /* Output lags input by >= 38 bytes after prefix, so 16-byte store is always in bounds. */
            wasm_v128_store(dst, v);
            const v128_t is_hit = wasm_v128_or(
                wasm_u8x16_lt(v, v_0x20),
                wasm_v128_or(wasm_i8x16_eq(v, v_lbrace), wasm_i8x16_eq(v, v_rbrace))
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
                uint8_t code = 0u;
                const uint32_t consumed = match_compact_sc_token(ch, g + i + bit, glossary_len - (i + bit), &code);
                if (consumed != 0u) {
                    dst[bit] = code;
                    dst += bit + 1u;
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
    } else {
        while (i + 16u <= glossary_len) {
            while (i < glossary_len) {
                const uint8_t c0 = g[i];
                if (c0 != '{' && c0 != '}') { break; }
                uint8_t code = 0u;
                const uint32_t consumed = match_spaced_sc_token(c0, g + i, glossary_len - i, &code);
                if (consumed == 0u) { break; }
                *dst++ = code;
                i += consumed;
            }
            if (i + 16u > glossary_len) { break; }
            const v128_t v = wasm_v128_load(g + i);
            wasm_v128_store(dst, v);
            const v128_t is_hit = wasm_v128_or(
                wasm_u8x16_lt(v, v_0x20),
                wasm_v128_or(wasm_i8x16_eq(v, v_lbrace), wasm_i8x16_eq(v, v_rbrace))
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
                uint8_t code = 0u;
                const uint32_t consumed = match_spaced_sc_token(ch, g + i + bit, glossary_len - (i + bit), &code);
                if (consumed != 0u) {
                    dst[bit] = code;
                    dst += bit + 1u;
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
        if (ch == '{' || ch == '}') {
            uint8_t code = 0u;
            const uint32_t consumed = spaced ?
                match_spaced_sc_token(ch, g + i, glossary_len - i, &code) :
                match_compact_sc_token(ch, g + i, glossary_len - i, &code);
            if (consumed != 0u) {
                *dst++ = code;
                i += consumed;
                continue;
            }
        }
        *dst++ = ch;
        ++i;
    }
    return (uint32_t)(dst - out_start);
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
    uint32_t* experiment_stats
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
        const uint32_t header_len = 4u + 3u; /* "MBR6" + three NUL terminators */
        if (row_start > out_capacity) { return 0; }
        const uint32_t available = out_capacity - row_start;
        if (
            available < header_len ||
            rules_len > available - header_len ||
            def_len > available - header_len - rules_len ||
            term_len > available - header_len - rules_len - def_len ||
            glossary_len > available - header_len - rules_len - def_len - term_len
        ) { return 0; }
        uint8_t* dst = out + row_start;
        __builtin_memcpy(dst, MAGIC, 4u);
        dst += 4u;
        __builtin_memcpy(dst, rules_src, rules_len);
        dst += rules_len;
        *dst++ = 0u;
        __builtin_memcpy(dst, def_src, def_len);
        dst += def_len;
        *dst++ = 0u;
        __builtin_memcpy(dst, term_src, term_len);
        dst += term_len;
        *dst++ = 0u;
        const uint8_t* const glossary_src = src + row->glossary_start;
        const uint32_t tokenized_len = (glossary_len >= 64u && glossary_src[0] == '[' && glossary_src[1] == '{') ?
            encode_structured_content_glossary_tokens(glossary_src, glossary_len, dst) :
            0u;
        if (tokenized_len > 0u) {
            *cursor = row_start + header_len + rules_len + def_len + term_len + tokenized_len;
        } else {
            __builtin_memcpy(dst, glossary_src, glossary_len);
            *cursor = row_start + header_len + rules_len + def_len + term_len + glossary_len;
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
        if (!parse_row_single_pass(src, json_len, i, &rows[row_count], media_hints, &row_end, 0, 0u, 0, 0u, validate_glossary_types, 0, 0, 0, 0, 0, 0, 0)) {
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
        if (!parse_row_single_pass(src, source.end, source.position, &rows[row_count], media_hints, &row_end, 0, 0u, 0, 0u, validate_glossary_types, 0, 0, 0, 0, 0, 0, 0)) {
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
        while (!encode_term_content_token_binary_row(src, &rows[i], out, out_capacity, &cursor, &h1, &h2, 0u, 0)) {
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

static int copy_valid_utf8(uint8_t* output, const uint8_t* bytes, uint32_t length) {
    for (uint32_t i = 0u; i < length;) {
#if defined(__wasm_simd128__)
        while (length - i >= 16u) {
            const v128_t chunk = wasm_v128_load(bytes + i);
            if (wasm_i8x16_bitmask(chunk) != 0) { break; }
            wasm_v128_store(output + i, chunk);
            i += 16u;
        }
#endif
        while (length - i >= 8u) {
            uint64_t word;
            __builtin_memcpy(&word, bytes + i, sizeof(word));
            if ((word & UINT64_C(0x8080808080808080)) != 0u) { break; }
            __builtin_memcpy(output + i, &word, sizeof(word));
            i += 8u;
        }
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
            while (length - i >= 6u) {
                const uint8_t b0 = bytes[i];
                const uint8_t b3 = bytes[i + 3u];
                if (b0 < 0xe1u || b0 > 0xefu || b0 == 0xedu ||
                    b3 < 0xe1u || b3 > 0xefu || b3 == 0xedu) { break; }
                const uint8_t b1 = bytes[i + 1u];
                const uint8_t b2 = bytes[i + 2u];
                const uint8_t b4 = bytes[i + 4u];
                const uint8_t b5 = bytes[i + 5u];
                if ((((b1 & 0xc0u) ^ 0x80u) | ((b2 & 0xc0u) ^ 0x80u) |
                     ((b4 & 0xc0u) ^ 0x80u) | ((b5 & 0xc0u) ^ 0x80u)) != 0u) { return 0; }
                output[i] = b0;
                output[i + 1u] = b1;
                output[i + 2u] = b2;
                output[i + 3u] = b3;
                output[i + 4u] = b4;
                output[i + 5u] = b5;
                i += 6u;
            }
            while (length - i >= 3u) {
                const uint8_t b0 = bytes[i];
                if (b0 < 0xe1u || b0 > 0xefu || b0 == 0xedu) { break; }
                const uint8_t b1 = bytes[i + 1u];
                const uint8_t b2 = bytes[i + 2u];
                if ((((b1 & 0xc0u) ^ 0x80u) | ((b2 & 0xc0u) ^ 0x80u)) != 0u) { return 0; }
                output[i] = b0;
                output[i + 1u] = b1;
                output[i + 2u] = b2;
                i += 3u;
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
#define TERM_LOOKUP_MIN_V9_ROWS 64u
#define TERM_LOOKUP_MIN_V9_OMIT_DERIVED_ROWS 512u
#define TERM_LOOKUP_MIN_V9_LZ4_KEY_BYTES 16384u
#define TERM_LOOKUP_MIN_V9_LZ4_COLUMNS_BYTES 4096u
#define TERM_LOOKUP_U16_NULL 0xffffu
#define TERM_LOOKUP_HASH_SLOT_TARGET_LOAD 4u
#define TERM_LOOKUP_LZ4_HASH_LOG 12u
#define TERM_LOOKUP_LZ4_HASH_SIZE (1u << TERM_LOOKUP_LZ4_HASH_LOG)

static uint32_t g_lookup_lz4_htable[TERM_LOOKUP_LZ4_HASH_SIZE];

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

static uint32_t term_lookup_lz4_compress(const uint8_t* src, uint32_t src_len, uint8_t* dst, uint32_t dst_cap) {
    if (src_len < 13u || dst_cap < 16u) { return 0u; }
    memset(g_lookup_lz4_htable, 0, sizeof(g_lookup_lz4_htable));
    const uint8_t* ip = src;
    const uint8_t* anchor = src;
    const uint8_t* const iend = src + src_len;
    const uint8_t* const mflimit = iend - 12u;
    const uint8_t* const matchlimit = iend - 5u;
    uint8_t* op = dst;
    uint8_t* const olimit = dst + dst_cap;

    g_lookup_lz4_htable[term_lookup_lz4_hash4(term_lookup_lz4_load32(ip))] = 0u;
    ip++;
    uint32_t forward_h = term_lookup_lz4_hash4(term_lookup_lz4_load32(ip));
    for (;;) {
        const uint8_t* match;
        uint8_t* token;
        {
            const uint8_t* forward_ip = ip;
            uint32_t step = 1u;
            uint32_t search_match_nb = 64u;
            for (;;) {
                const uint32_t h = forward_h;
                ip = forward_ip;
                forward_ip += step;
                step = search_match_nb >> 6u;
                search_match_nb++;
                if (forward_ip > mflimit) { goto _lz4_last_literals; }
                const uint32_t ref_off = g_lookup_lz4_htable[h];
                match = src + ref_off;
                g_lookup_lz4_htable[h] = (uint32_t)(ip - src);
                forward_h = term_lookup_lz4_hash4(term_lookup_lz4_load32(forward_ip));
                if ((uint32_t)(ip - match) <= 65535u && ip > match &&
                    term_lookup_lz4_load32(match) == term_lookup_lz4_load32(ip)) {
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
                __builtin_memcpy(op, anchor, lit_len);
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
        g_lookup_lz4_htable[term_lookup_lz4_hash4(term_lookup_lz4_load32(ip - 2))] = (uint32_t)(ip - 2 - src);
        {
            const uint32_t h = term_lookup_lz4_hash4(term_lookup_lz4_load32(ip));
            const uint32_t ref_off = g_lookup_lz4_htable[h];
            match = src + ref_off;
            g_lookup_lz4_htable[h] = (uint32_t)(ip - src);
            if ((uint32_t)(ip - match) <= 65535u && ip > match &&
                term_lookup_lz4_load32(match) == term_lookup_lz4_load32(ip)) {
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
            0
        )) {
            cursor = start;
            if (!grow_content_buffer(out_ptr, out_capacity, &out_capacity)) { return -2; }
        }
        const uint32_t length = cursor - start;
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
    uint32_t source_crc_signatures_ptr
) {
    source_crc_receipt_ready = 0u;
    if (
        json_ptr == 0u || json_len == 0u || metas_ptr == 0u || metas_capacity == 0u ||
        out_ptr == 0u || row_meta_ptr == 0u || hash_table_ptr == 0u ||
        unique_indexes_ptr == 0u || unique_count_ptr == 0u || unique_signatures_ptr == 0u || row_count_ptr == 0u ||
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
    const int validated_glossary_reuse_enabled = (experiment_mask & EXPERIMENT_VALIDATED_GLOSSARY_REUSE) != 0u;
    uint32_t glossary_reuse_probe_budget = 0u;
    uint32_t recent_content_match_streak = 0u;
#if RECENT_CONTENT_DEDUP_WINDOW > 0
    uint32_t recent_content_signatures[RECENT_CONTENT_DEDUP_WINDOW];
#endif
    const uint32_t table_mask = hash_table_size - 1u;
    const uint32_t raw_content_table_mask = raw_content_hash_table_size > 0u ? raw_content_hash_table_size - 1u : 0u;
    const uint32_t string_table_mask = string_hash_table_size - 1u;
    last_parse_capacity = metas_capacity;
    last_content_capacity = out_capacity;

    TermBankCursor source = {src, (const uint32_t*)(uintptr_t)bank_spans_ptr,
        json_len, bank_count == 0u ? 1u : bank_count, 0u, 0u, 0u};
    SourceCrcAccumulator source_crc;
    source_crc.active = 0u;
    if (glossary_witnesses_ptr != 0u && source_crc_signatures_ptr != 0u) {
        source_crc_begin(&source_crc, src, json_len, source.spans, bank_count,
            (uint32_t*)(uintptr_t)source_crc_results_ptr);
    }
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
        if (!parse_row_single_pass(src, source.end, source.position, &rows[row_count], media_hints != 0u, &row_end,
                rows, row_count, glossary_lookback > 0u ? &glossary_witness : 0, glossary_lookback,
                validate_glossary_types != 0u, &key_escape_mask, &score_token_end, &sequence_token_end,
                &score_fast_value, &score_fast_valid, &sequence_fast_value, &sequence_fast_valid)) {
            return -1;
        }
        if (glossary_witnesses != 0) { glossary_witnesses[row_count] = glossary_witness; }
        if (source_crc.active != 0u) { source_crc_add_row(&source_crc, &rows[row_count], row_count, glossary_witness); }
        if (glossary_witness != 0xffffffffu && experiment_stats != 0) { ++experiment_stats[1]; }
        if (validated_glossary_reuse_enabled && row_count > 0u) {
            if (glossary_witness != 0xffffffffu) {
                glossary_reuse_probe_budget = VALIDATED_GLOSSARY_REUSE_PROBE_BUDGET;
            } else if (glossary_reuse_probe_budget > 0u) {
                --glossary_reuse_probe_budget;
            }
        }

        const TermRowMeta* parsed_row = &rows[row_count];
        media_hint_present |= parsed_row->glossary_may_contain_media;
        const uint32_t token_starts[2] = {
            parsed_row->expression_start,
            parsed_row->reading_start,
        };
        const uint32_t token_lengths[2] = {
            parsed_row->expression_length,
            parsed_row->reading_length,
        };
        uint32_t string_indexes[2] = {0u, 0u};
        int reading_equals_expression = (
            token_lengths[1] == 2u &&
            src[token_starts[1]] == '"' &&
            src[token_starts[1] + 1u] == '"'
        );
        if (
            !reading_equals_expression &&
            token_lengths[0] == token_lengths[1] &&
            short_bytes_equal(src + token_starts[0], src + token_starts[1], token_lengths[0])
        ) {
            reading_equals_expression = 1;
        }
        const int use_tagged_string_table = metas_capacity <= 0x7ffffu;
        for (uint32_t field = 0u; field < 2u; ++field) {
            if (field == 1u && reading_equals_expression) {
                string_indexes[1] = string_indexes[0];
                continue;
            }
            const uint32_t token_start = token_starts[field];
            const uint32_t token_length = token_lengths[field];
            // Cap the extra equality scan at 32 raw token-body bytes.
            if (row_count > 0u && token_length >= 2u && token_length <= 34u) {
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
            const uint32_t string_hash = hash_content_xxh32(value_source + value_start, value_length, FNV1A_OFFSET);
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
                // Validate a new literal in the same pass that copies it into
                // the arena; repeated keys use the already-validated entry.
                if (!copy_valid_utf8(strings + strings_cursor, value_source + value_start, value_length)) {
                    *(uint32_t*)(uintptr_t)row_count_ptr = row_count; return -5;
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
                    raw_term_content_tokens_equal(src, parsed_row, &rows[candidate], candidate == glossary_witness)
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
                raw_term_content_tokens_equal(src, parsed_row, &rows[glossary_witness], 1)
            ) {
                recent_match = glossary_witness;
                recent_content_signatures[row_count % RECENT_CONTENT_DEDUP_WINDOW] =
                    recent_content_signatures[glossary_witness % RECENT_CONTENT_DEDUP_WINDOW];
            } else {
                const uint32_t raw_content_signature = raw_term_content_quick_signature(src, parsed_row);
                const uint32_t recent_start = row_count > RECENT_CONTENT_DEDUP_WINDOW ?
                    row_count - RECENT_CONTENT_DEDUP_WINDOW :
                    0u;
                for (uint32_t candidate = row_count; candidate > recent_start;) {
                    --candidate;
                    if (
                        recent_content_signatures[candidate % RECENT_CONTENT_DEDUP_WINDOW] == raw_content_signature &&
                        raw_term_content_tokens_equal(src, parsed_row, &rows[candidate], candidate == glossary_witness)
                    ) {
                        recent_match = candidate;
                        break;
                    }
                }
                recent_content_signatures[row_count % RECENT_CONTENT_DEDUP_WINDOW] = raw_content_signature;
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
            ++recent_content_hits;
        } else {
            recent_content_match_streak = 0u;
            const uint32_t start = cursor;
            uint32_t hash1 = 0u;
            uint32_t hash2 = 0u;
            while (!encode_term_content_token_binary_row(
                src,
                &rows[row_count],
                out,
                out_capacity,
                &cursor,
                &hash1,
                &hash2,
                experiment_mask,
                experiment_stats
            )) {
                cursor = start;
                if (!grow_content_buffer(out_ptr, out_capacity, &out_capacity)) { return -2; }
            }
            const uint32_t length = cursor - start;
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
                const uint32_t canonical_offset = matched_row * 4u;
                row_meta[row_offset] = row_meta[canonical_offset];
                row_meta[row_offset + 1u] = length;
                row_meta[row_offset + 2u] = hash1;
                row_meta[row_offset + 3u] = hash2;
                unique_indexes[row_count] = unique_indexes[matched_row];
                cursor = start;
            } else {
                if (hash_table[slot] != 0u || unique_count == 0xffffffffu) { return -3; }
                row_meta[row_offset] = start;
                row_meta[row_offset + 1u] = length;
                row_meta[row_offset + 2u] = hash1;
                row_meta[row_offset + 3u] = hash2;
                unique_indexes[row_count] = unique_count;
                const uint32_t last_offset = length > 4u ? length - 4u : 0u;
                const uint32_t signature_offset = unique_count * 3u;
                unique_signatures[signature_offset] = read_content_signature(out + start, length, 0u);
                unique_signatures[signature_offset + 1u] = read_content_signature(out + start, length, last_offset / 2u);
                unique_signatures[signature_offset + 2u] = read_content_signature(out + start, length, last_offset);
                hash_table[slot] = content_tag | (row_count + 1u);
                ++unique_count;
            }
        }

        ++row_count;
        status = next_term_row(&source, row_end);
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
        *(uint32_t*)(uintptr_t)media_hint_present_ptr = media_hint_present;
    }
    if (source_crc.active != 0u && row_count != 0u) {
        while (source_crc.bank < source_crc.bank_count) { source_crc_finish_bank(&source_crc); }
        source_crc_receipt = (SourceCrcReceipt){
            source_crc_epoch, json_ptr, json_len, bank_spans_ptr, bank_count,
            source_crc_signatures_ptr, metas_ptr, row_count, glossary_witnesses_ptr,
            source_crc_results_ptr, source_crc.reused_bytes, source_crc.reused_glossaries
        };
        /* Publish last: partial parsing, output traps, and tail failures must
         * leave the ordinary full-source verifier available. */
        source_crc_receipt_ready = 1u;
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
    uint32_t* remap = (uint32_t*)(uintptr_t)remap_ptr;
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
    memset(remap, 0, key_count * sizeof(uint32_t));
    uint32_t count = 0u, cursor = 0u;
    for (uint32_t row = 0u; row < row_count; ++row) {
        if (equals[row] > 1u) { return -3; }
        const uint32_t keys[2] = {expressions[row], equals[row] ? expressions[row] : readings[row]};
        for (uint32_t field = 0u; field < 2u; ++field) {
            const uint32_t key = keys[field];
            if (key >= key_count || lengths[key] == 0u) { return -3; }
            uint32_t mapped = remap[key];
            if (mapped == 0u) {
                if (count >= out_key_capacity || lengths[key] > out_strings_capacity - cursor) { return -4; }
                out_lengths[count] = lengths[key];
                out_offsets[count] = cursor;
                out_hashes[count] = hashes[key];
                __builtin_memcpy(out_strings + cursor, strings + offsets[key], lengths[key]);
                cursor += lengths[key];
                mapped = ++count;
                remap[key] = mapped;
            }
            if (field == 0u) { out_expressions[row] = mapped - 1u; }
            else { out_readings[row] = mapped - 1u; }
        }
    }
    info[0] = cursor;
    return (int32_t)count;
}
