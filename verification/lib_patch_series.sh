# lib_patch_series.sh — where the patch-series repository (the one holding upstream-bugs/) is.
#
# THE ONE PLACE THIS IS DECIDED, for every shell script and submit/ helper. tools/patch_series.py
# makes the same decision for the Python tools, and verify_no_hardcoded_patch_series_path fails if
# a new hard-coded path to the repository appears anywhere else.
#
# The repository is a workspace-root sibling of this one, and was renamed from codetracer-specs
# to codetracer-pm (GitHub redirects the old name). A script that looked under only one name read
# an absent checkout as an empty one. So: PATCH_SERIES_ROOT when it is set; else whichever name
# holds upstream-bugs/, the new name first; else the new name, so a missing checkout is reported
# at the path it should be at.
#
# Usage: . lib_patch_series.sh; root="$(patch_series_root "$WORKSPACE_ROOT")"

patch_series_root() {
  if [ -n "${PATCH_SERIES_ROOT:-}" ]; then printf '%s\n' "$PATCH_SERIES_ROOT"; return 0; fi
  local name
  for name in codetracer-pm codetracer-specs; do
    if [ -d "$1/$name/upstream-bugs" ]; then printf '%s\n' "$1/$name"; return 0; fi
  done
  printf '%s\n' "$1/codetracer-pm"
}
