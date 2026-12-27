"""patch_series: where the patch-series repository (the one holding upstream-bugs/) is.

The Python twin of verification/lib_patch_series.sh, which says why this is decided in one place:
the repository was renamed from codetracer-specs to codetracer-pm, and a tool that looked under
only one name read an absent checkout as an empty one. The decision is the same: PATCH_SERIES_ROOT
when it is set; else whichever name holds upstream-bugs/, the new name first; else the new name.
"""
from __future__ import annotations

import os
from pathlib import Path

NAMES = ("codetracer-pm", "codetracer-specs")


def patch_series_root(workspace_root: Path) -> Path:
    override = os.environ.get("PATCH_SERIES_ROOT")
    if override:
        return Path(override)
    for name in NAMES:
        if (workspace_root / name / "upstream-bugs").is_dir():
            return workspace_root / name
    return workspace_root / NAMES[0]
