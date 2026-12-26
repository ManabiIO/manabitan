# Zstd WASM provenance

`zstd-simd.wasm` and `zstd-simd-module.js` are generated from the [Facebook Zstandard
repository](https://github.com/facebook/zstd) at commit `82d322c4973d9e2968d94047a40892bc6d9a9bdf`.
The build also links Manabitan's `zstd-block-envelope.c` helper, which writes
and verifies the checksummed term-content envelope inside the WASM buffer.

The current checked-in assets were produced with Emscripten `5.0.1-git` using
`-O3 -flto -msimd128 -mbulk-memory -msign-ext -mnontrapping-fptoint
-DZSTD_LEGACY_SUPPORT=0 -DZSTD_EXCLUDE_BTOPT_BLOCK_COMPRESSOR
-DZSTD_EXCLUDE_BTULTRA_BLOCK_COMPRESSOR`, plus deterministic patches in
`dev/bin/build-zstd-wasm.js` adding WASM SIMD128 `ZSTD_row_getMatchMask`,
SIMD128/64-bit `ZSTD_count`, and 64-bit `BitContainerType` bitstream/Huffman
coders on `wasm32` (preserving standard Zstd frame format and 32-bit pointer
guards). Zstandard is distributed under the BSD 3-Clause license; see the
upstream repository for its license text.

Verify the checked-in assets byte-for-byte:

```sh
npm run build:zstd-wasm
```

Regenerate them after an intentional source or toolchain update:

```sh
npm run build:zstd-wasm -- --write
```
