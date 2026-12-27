#!/usr/bin/env bash
# THE RECOMPUTER RUNTIME BUILDS FROM THIS SOURCE ALONE. blocktracer takes this repository as plain
# source (not as a flake) and builds nix/replay-recomputer-runtime.nix with callPackage. This check
# builds it that way, from a store copy of the source with the locked nixpkgs and nothing else
# (verification/recomputer_runtime_standalone.nix), and asserts that the runtime, its install, the
# install's pin and the release fetches are the SAME DERIVATIONS the flake's packages are: a consumer
# gets exactly the reviewed runtime, and nothing the file needs comes from the flake.
#
# Anti-vacuity: the source evaluated is a store path, not this working tree. Negative control: the
# runtime under another name has another derivation, so equality is not true by construction.
# --mutate: one byte of the launcher changed in a copy of the source; the check must go RED.
#
# No mocks: real nix evaluation of the real files.
set -euo pipefail
root="$(git -C "$(dirname "$0")" rev-parse --show-toplevel)"
cd "$root"
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1" >&2; fail=1; }

# Prints the comparison for a source directory as JSON.
compare() {
  local srcdir="$1"
  local src
  src="$(nix store add --name aztec-avm-runtime-source "$srcdir")"
  nix eval --impure --json --expr \
    "import $root/verification/recomputer_runtime_standalone.nix { root = \"git+file://$root\"; src = $src; }"
}

# The tracked tree (what a `flake = false` input of this revision contains) plus this change's
# uncommitted edits, copied out of the working tree.
tree="$(mktemp -d "${TMPDIR:-/tmp}/recomputer-src-XXXXXX")"
trap 'rm -rf "$tree"' EXIT
git ls-files -z --cached --others --exclude-standard | grep -zv '^\.tmp/' \
  | xargs -0 -I{} sh -c 'test -e "{}" && { mkdir -p "$1/$(dirname "{}")"; cp -P "{}" "$1/{}"; }' _ "$tree"

check() {
  local json="$1" label="$2"
  local src standalone flake renamed
  src="$(jq -r .src <<<"$json")"
  standalone="$(jq -cS .standalone <<<"$json")"
  flake="$(jq -cS .flake <<<"$json")"
  renamed="$(jq -r .renamed <<<"$json")"
  case "$src" in /nix/store/*) ;; *) bad "$label: the evaluated source is not a store copy: $src"; return ;; esac
  [ "$src" != "$root" ] || { bad "$label: the evaluated source is the working tree"; return; }
  [ "$renamed" != "$(jq -r .runtime <<<"$standalone")" ] || { bad "$label: negative control: another name gave the same derivation"; return; }
  if [ "$standalone" = "$flake" ]; then ok "$label: from a store copy of the source, the runtime, install, pin and fetches are the flake's derivations"
  else echo "     standalone $standalone"; echo "     flake      $flake"; return 1; fi
}

if [ "${1:-}" = "--mutate" ]; then
  grep -q 'recompute-node: the node option $a is refused' "$tree/nix/replay-recomputer-runtime.nix" \
    || { echo "FAIL mutation needle missing" >&2; exit 1; }
  sed -i 's/recompute-node: the node option $a is refused/recompute-node: the node option $a is REFUSED/' \
    "$tree/nix/replay-recomputer-runtime.nix"
  if check "$(compare "$tree")" "mutation" >/dev/null 2>&1; then
    bad "mutation: a launcher changed in the source still matched the flake's derivations"
  else ok "mutation: one byte of the launcher changed in the source, the check is RED"; fi
else
  check "$(compare "$tree")" "standalone" || bad "standalone: the derivations differ from the flake's"
fi
if [ "$fail" -ne 0 ]; then echo "verify_recomputer_runtime_standalone${1:+ $1}: FAIL"; exit 1; fi
echo "verify_recomputer_runtime_standalone${1:+ $1}: PASS"
