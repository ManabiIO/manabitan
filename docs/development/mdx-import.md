# Experimental MDX Import

Manabitan’s experimental MDX flow now imports `.mdx` and companion `.mdd` files directly in the extension. Drag-and-drop and file-picker imports do not require an MDX-specific native helper or an MDX-specific `nativeMessaging` permission prompt.

## Runtime flow

1. [Settings](../../ext/js/pages/settings/dictionary-import-controller.js) groups local files or resolves URL downloads. It asks the [MDX client](../../ext/js/comm/mdx.js) to read the selected files and transfer their bytes to a [dedicated conversion worker](../../ext/js/dictionary/mdx-worker-main.js).
2. The [converter](../../ext/js/dictionary/mdx/mdx-converter.js) resolves `@@@LINK=` aliases, converts definitions to structured content and assembles a file map. It resolves images before encoding term banks so a missing image can fall back to alternate text. Conversion and display use the [same CSS URL parser](../../ext/js/data/css-url.js).
3. The worker packages the map as an in-memory Yomitan ZIP and transfers it back to settings. Settings shows conversion notes and submits the archive for ordinary [dictionary import](../../ext/js/dictionary/dictionary-importer.js). A successful conversion alone does not establish that the dictionary was installed or enabled.

The separate [dictionary worker](../../ext/js/dictionary/dictionary-worker.js) also exposes `importMdxDictionary`. Its [handler](../../ext/js/dictionary/dictionary-worker-handler.js) runs the same archive converter before calling the ZIP importer. Changes to conversion options, progress or errors should cover both callers.

Vendored parser code under [`ext/js/dictionary/mdx/vendor/`](../../ext/js/dictionary/mdx/vendor/) is browser-adapted third-party code and intentionally kept out of the normal type/lint surface.

## What still lives in `dev/native/mdx-import/`

- [`mdx_to_yomitan.py`](../../dev/native/mdx-import/mdx_to_yomitan.py) remains the reference Python implementation for parity checks and development experiments.
- [`native_host.py`](../../dev/native/mdx-import/native_host.py) remains available as a non-runtime reference for the old native-host approach.

Both Python files are development references. The extension performs conversion locally in JavaScript.

## Local testing

1. Build or load the extension normally.
2. Open settings and import an `.mdx` file, optionally alongside matching `.mdd` files.
3. Verify the dictionary appears in the installed list, the settings preview resolves, and a search lookup returns glossary content.

The Playwright coverage for this lives in [`integration.spec.js`](../../test/playwright/integration.spec.js) and uses the local `読め` / `Read` MDX fixtures from [`test/data/dictionaries/`](../../test/data/dictionaries/).

## Notes

- `.mdd` files are optional unless the dictionary actually ships bundled media or images.
- URL import accepts a direct `.mdx` URL, a download URL that redirects to an `.mdx` file, or an HTML directory listing with one `.mdx` and its matching `.mdd` links.
- Unsupported, encrypted, or unhandled MDX variants should fail with parser/import errors instead of helper-install errors.
- The browser path currently targets the same experimental compatibility band as the old helper flow; it is not meant as a blanket promise for every MDX variant in the wild.

## Reference native-helper contracts

The experimental Python helper remains outside the extension runtime. Uploads must be contiguous and verified before conversion; selected MDD inputs must remain selected through staging and cleanup. Ambiguous staged filenames fail instead of choosing an arbitrary source. Failed conversions publish no job, and framed responses complete short writes without replaying earlier bytes.

Conversion resolves redirect chains before publishing entries, preserves resource bytes, and scopes reference HTML/CSS to the converted entry. Local CSS fragments and query-only references remain local; relative assets in external stylesheets resolve against their source directory. Declared stylesheet encodings are decoded conservatively; unsupported or mismatched declarations fail rather than silently damaging text. These rules do not promise full browser CSS compatibility.

Run the helper behavior suite with `python3 -m unittest discover -s dev/native/mdx-import -p 'test_native_helper.py'`. Its in-memory reader fixtures do not qualify real PyGlossary MDX/MDD parsing, framed native pipes, or generated ZIP import/media rendering. Those require separate real-parser and browser verification.

Conversion progress callbacks are advisory: exceptions are logged while conversion continues. Call `Mdx.disconnect()` to cancel explicitly. Completion and cancellation retire conversion ownership before worker teardown, so a teardown failure cannot leave the public request pending.
