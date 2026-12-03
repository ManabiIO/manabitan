"""Unchanged marker and fixed-schedule helpers from f2f08c8ee74cdea548c5c1b494ec15bf10360b46."""

def memory_overlay(source):
    """Add two test-only file markers to both arms; no runtime file is changed."""
    anchor = "import {existsSync, readFileSync} from 'node:fs';"
    if source.count(anchor) != 1:
        raise ValueError('Missing unique filesystem import anchor')
    source = source.replace(anchor, "import {appendFileSync, existsSync, readFileSync} from 'node:fs';")
    helper = """
const importMemoryMarkerPath = process.env.MANABITAN_IMPORT_MEMORY_MARKERS ?? '';
function recordImportMemoryMarker(event) {
    if (importMemoryMarkerPath.length > 0) {
        appendFileSync(importMemoryMarkerPath, JSON.stringify({event, monotonicNs: process.hrtime.bigint().toString(), epochMs: Date.now()}) + '\\n');
    }
}

"""
    anchor = '/**\n * Exercise real browser confirmation dialogs'
    if source.count(anchor) != 1:
        raise ValueError('Missing unique marker helper anchor')
    source = source.replace(anchor, helper + anchor)
    anchor = "        const initialImportTriggerStart = safePerformance.now();"
    if source.count(anchor) != 1:
        raise ValueError('Missing unique import start anchor')
    source = source.replace(anchor, "        recordImportMemoryMarker('start');\n" + anchor)
    anchor = "            const importTotalEnd = safePerformance.now();"
    if source.count(anchor) != 1:
        raise ValueError('Missing unique import end anchor')
    source = source.replace(anchor, "            recordImportMemoryMarker('end');\n" + anchor)
    return source

def schedule(replication):
    arms = 'ABBAAB' if replication == 1 else 'BAABBA'
    counts = {'A': 0, 'B': 0}
    result = []
    for index, arm in enumerate(arms, 1):
        counts[arm] += 1
        result.append({'index': index, 'arm': arm, 'name': f'{arm}{counts[arm]}', 'pair': (index - 1) // 2 + 1})
    return result


def route_receipt(report):
    """Read the effective import route from the retained benchmark log lines."""
    import json
    import re
    details = []
    for line in report.get("logs", []):
        match = re.search(r"details=(\{.*\})$", line)
        if not match:
            continue
        try:
            value = json.loads(match.group(1))
        except json.JSONDecodeError:
            continue
        if "dedupPerGroupCount" in value:
            details.append(value)
    if len(details) != 1:
        raise ValueError(f"Expected one importer route receipt, found {len(details)}")
    group_keys = (
        "dedupGroupLocalChunkCount", "dedupGroupLocalUniqueCount",
        "dedupGroupLocalFallbackCount", "dedupGroupLocalRawBytes",
        "dedupGroupLocalPossibleDuplicateBytes")
    present = [key in details[0] for key in group_keys]
    if any(present) and not all(present):
        raise ValueError("Incomplete group-local route counters")
    # The pinned baseline predates these candidate-only counters. Their absence
    # is equivalent to no group-local route; the shared sparse counter remains required.
    return {**{key: details[0].get(key, 0) for key in group_keys},
            "dedupPerGroupCount": details[0]["dedupPerGroupCount"]}
