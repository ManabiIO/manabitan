#include <stddef.h>
#include <stdint.h>

#define XXH32_PRIME1 UINT32_C(2654435761)
#define XXH32_PRIME2 UINT32_C(2246822519)
#define XXH32_PRIME3 UINT32_C(3266489917)
#define XXH32_PRIME4 UINT32_C(668265263)
#define XXH32_PRIME5 UINT32_C(374761393)

#define TERM_CONTENT_BLOCK_ENVELOPE_BYTES 12
#define TERM_CONTENT_BLOCK_ENVELOPE_MAGIC UINT32_C(0x3243424d)

static uint32_t rotate_left_32(uint32_t value, uint32_t amount) {
    return (value << amount) | (value >> (32 - amount));
}

static uint32_t read_u32_le(const uint8_t* bytes) {
    return ((uint32_t)bytes[0]) |
        ((uint32_t)bytes[1] << 8) |
        ((uint32_t)bytes[2] << 16) |
        ((uint32_t)bytes[3] << 24);
}

static void write_u32_le(uint8_t* bytes, uint32_t value) {
    bytes[0] = (uint8_t)value;
    bytes[1] = (uint8_t)(value >> 8);
    bytes[2] = (uint8_t)(value >> 16);
    bytes[3] = (uint8_t)(value >> 24);
}

static uint32_t xxh32_finalize(
    uint32_t hash,
    const uint8_t* bytes,
    size_t offset,
    size_t length
) {
    hash += (uint32_t)length;
    while (offset + 4 <= length) {
        hash += read_u32_le(bytes + offset) * XXH32_PRIME3;
        hash = rotate_left_32(hash, 17) * XXH32_PRIME4;
        offset += 4;
    }
    while (offset < length) {
        hash += ((uint32_t)bytes[offset]) * XXH32_PRIME5;
        hash = rotate_left_32(hash, 11) * XXH32_PRIME1;
        ++offset;
    }
    hash ^= hash >> 15;
    hash *= XXH32_PRIME2;
    hash ^= hash >> 13;
    hash *= XXH32_PRIME3;
    hash ^= hash >> 16;
    return hash;
}

static void xxh32_pair(
    const uint8_t* bytes,
    size_t length,
    uint32_t seed1,
    uint32_t seed2,
    uint32_t* hash1_out,
    uint32_t* hash2_out
) {
    size_t offset = 0;
    uint32_t hash1;
    uint32_t hash2;
    if (length >= 16) {
        const size_t limit = length - 16;
        // Keep the 4-accumulator scalar loop: V8 lowers scalar rotates directly
        // whereas 128-bit SIMD XXH32 regresses on large envelope blocks.
        uint32_t a1 = seed1 + XXH32_PRIME1 + XXH32_PRIME2;
        uint32_t a2 = seed1 + XXH32_PRIME2;
        uint32_t a3 = seed1;
        uint32_t a4 = seed1 - XXH32_PRIME1;
        uint32_t b1 = seed2 + XXH32_PRIME1 + XXH32_PRIME2;
        uint32_t b2 = seed2 + XXH32_PRIME2;
        uint32_t b3 = seed2;
        uint32_t b4 = seed2 - XXH32_PRIME1;
        do {
            const uint32_t prod1 = read_u32_le(bytes + offset) * XXH32_PRIME2;
            const uint32_t prod2 = read_u32_le(bytes + offset + 4) * XXH32_PRIME2;
            const uint32_t prod3 = read_u32_le(bytes + offset + 8) * XXH32_PRIME2;
            const uint32_t prod4 = read_u32_le(bytes + offset + 12) * XXH32_PRIME2;
            a1 = rotate_left_32(a1 + prod1, 13) * XXH32_PRIME1;
            a2 = rotate_left_32(a2 + prod2, 13) * XXH32_PRIME1;
            a3 = rotate_left_32(a3 + prod3, 13) * XXH32_PRIME1;
            a4 = rotate_left_32(a4 + prod4, 13) * XXH32_PRIME1;
            b1 = rotate_left_32(b1 + prod1, 13) * XXH32_PRIME1;
            b2 = rotate_left_32(b2 + prod2, 13) * XXH32_PRIME1;
            b3 = rotate_left_32(b3 + prod3, 13) * XXH32_PRIME1;
            b4 = rotate_left_32(b4 + prod4, 13) * XXH32_PRIME1;
            offset += 16;
        } while (offset <= limit);
        hash1 = rotate_left_32(a1, 1) + rotate_left_32(a2, 7) +
            rotate_left_32(a3, 12) + rotate_left_32(a4, 18);
        hash2 = rotate_left_32(b1, 1) + rotate_left_32(b2, 7) +
            rotate_left_32(b3, 12) + rotate_left_32(b4, 18);
    } else {
        hash1 = seed1 + XXH32_PRIME5;
        hash2 = seed2 + XXH32_PRIME5;
    }
    *hash1_out = xxh32_finalize(hash1, bytes, offset, length);
    *hash2_out = xxh32_finalize(hash2, bytes, offset, length);
}

int manabitan_write_block_envelope(uint8_t* output, size_t output_size) {
    if (output == NULL || output_size <= TERM_CONTENT_BLOCK_ENVELOPE_BYTES) {
        return 0;
    }
    uint32_t hash1;
    uint32_t hash2;
    xxh32_pair(
        output + TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
        output_size - TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
        UINT32_C(0x811c9dc5),
        UINT32_C(0x9e3779b9),
        &hash1,
        &hash2
    );
    if ((hash1 | hash2) == 0) {
        hash1 = 1;
    }
    write_u32_le(output, TERM_CONTENT_BLOCK_ENVELOPE_MAGIC);
    write_u32_le(output + 4, hash1);
    write_u32_le(output + 8, hash2);
    return 1;
}

int manabitan_verify_block_envelope(const uint8_t* input, size_t input_size, uint32_t* hashes_out) {
    if (input == NULL || input_size <= TERM_CONTENT_BLOCK_ENVELOPE_BYTES) {
        return -1;
    }
    if (read_u32_le(input) != TERM_CONTENT_BLOCK_ENVELOPE_MAGIC) {
        return -1;
    }
    const uint32_t expected1 = read_u32_le(input + 4);
    const uint32_t expected2 = read_u32_le(input + 8);
    uint32_t actual1;
    uint32_t actual2;
    xxh32_pair(
        input + TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
        input_size - TERM_CONTENT_BLOCK_ENVELOPE_BYTES,
        UINT32_C(0x811c9dc5),
        UINT32_C(0x9e3779b9),
        &actual1,
        &actual2
    );
    if ((actual1 | actual2) == 0) {
        actual1 = 1;
    }
    if (hashes_out != NULL) {
        hashes_out[0] = expected1;
        hashes_out[1] = expected2;
        hashes_out[2] = actual1;
        hashes_out[3] = actual2;
    }
    return (actual1 == expected1 && actual2 == expected2) ? 1 : 0;
}
