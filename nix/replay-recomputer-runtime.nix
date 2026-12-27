# THE RELEASE RUNTIME OF THE CLASS RECOMPUTATION, in one file a consumer can build from this
# repository's source alone: blocktracer takes the runtime as plain source (not as a flake) and
# builds this with `callPackage "${src}/nix/replay-recomputer-runtime.nix" { }`, so the install, its
# pin and the runtime it embeds the pin in are all built from the same pinned source, in one
# derivation graph. It depends only on nixpkgs and its sibling files here; the flake builds its
# packages from it too (verification/verify_recomputer_runtime_standalone.sh checks that a store copy
# of the source gives the flake's own store paths).
#
# The result is the runtime; `passthru` carries the install, the pin and the release fetches.
{
  lib,
  stdenvNoCC,
  callPackage,
  runCommand,
  nix,
  bash,
  coreutils,
  nodejs_24,
}:
let
  # Protocol-contract releases this tree does not install, pinned as fixed-output fetches
  # of their registry tarballs (replay/pinned-release-fetches.json). Data only.
  pinnedReleaseFetches = callPackage ./pinned-release-fetches.nix { };
  # replay/'s npm dependencies in a read-only store path: the only install the class
  # recomputation loads its stdlib from (nix/replay-node-modules.nix).
  replayNodeModules = callPackage ./replay-node-modules.nix { nodejs = nodejs_24; };
  # THE PIN the recomputer compares that install with: its exact store path and NAR hash,
  # written by Nix into a store file, so neither can be edited or swapped after the build.
  replayNodeModulesPin = runCommand "replay-node-modules-pin.json" { nativeBuildInputs = [ nix ]; } ''
    export HOME="$TMPDIR"
    narHash="$(nix --extra-experimental-features nix-command hash path --type sha256 --sri ${replayNodeModules})"
    case "$narHash" in sha256-*) ;; *) echo "nix hash path gave no NAR hash: $narHash" >&2; exit 1 ;; esac
    cat > "$out" <<PIN
    {"format":"aztec-avm-runtime/recomputer-install-pin@1","storePath":"${replayNodeModules}","narHash":"$narHash","nixBin":"${nix}/bin/nix"}
    PIN
  '';
in
# THE RELEASE RUNTIME OF THE CLASS RECOMPUTATION: the replay code, its install and its
# pin in one store output. The pin's store path is SUBSTITUTED into artifact_sources.mjs
# here, at build time, so it is an input of this derivation and nothing at run time can
# name another; the build kind is `release`, so AZTEC_RECOMPUTER_PIN is refused, not
# honoured. `bin/recompute-node` is the launcher a caller runs it through.
stdenvNoCC.mkDerivation {
  pname = "aztec-avm-runtime-replay-recomputer";
  version = "0";
  src = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../replay/src ../replay/tools ../replay/package.json ../replay/pinned-release-fetches.json
    ];
  };
  dontConfigure = true;
  dontBuild = true;
  dontFixup = true;
  installPhase = ''
    mkdir -p "$out/bin"
    cp -r replay "$out/replay"
    ln -s ${replayNodeModules}/node_modules "$out/replay/node_modules"
    ln -s ${pinnedReleaseFetches} "$out/pinned-release-fetches"
    substituteInPlace "$out/replay/tools/artifact_sources.mjs" \
      --replace-fail "'@embeddedRecomputerPin@'" "'${replayNodeModulesPin}'" \
      --replace-fail "'@recomputerBuildKind@'" "'release'"
    cat > "$out/bin/recompute-node" <<'LAUNCHER'
  #!${bash}/bin/bash
  # Starts node for the class recomputation with NOTHING of the caller's environment but an
  # explicit allowlist (TZ, LANG, LC_ALL): `env -i` drops LD_PRELOAD, LD_AUDIT,
  # LD_LIBRARY_PATH, DYLD_*, NODE_OPTIONS, NODE_PATH, NODE_PRESERVE_SYMLINKS,
  # NODE_COMPILE_CACHE and every other variable that could inject native code, bytecode or
  # a module before any check runs. The recomputer needs none: nix is called by the
  # absolute path its pin names, and the pinned release tree is passed explicitly.
  #
  # Node options are an ALLOWLIST too, scanned up to the script (the first word that does
  # not start with `-`): --experimental-strip-types, --no-warnings,
  # --max-old-space-size=N, --stack-size=N. Anything else before the script is refused,
  # which covers --inspect*, --preserve-symlinks*, -C/--conditions, -r/--require,
  # --import, --loader, --experimental-loader and --env-file, and a value-taking option
  # cannot hide another option behind its value. A caller is expected to pass fixed
  # arguments and a script inside this output.
  #
  # A caller that controls this launcher's own environment can still preload into the
  # bash and env that run it; that is the caller's process, and no launcher can refuse it.
  for a in "$@"; do
    case "$a" in
      --experimental-strip-types|--no-warnings|--max-old-space-size=[0-9]*|--stack-size=[0-9]*) ;;
      -*) echo "recompute-node: the node option $a is refused" >&2; exit 2 ;;
      *) break ;;
    esac
  done
  keep=()
  for v in TZ LANG LC_ALL; do
    if [ -n "''${!v+x}" ]; then keep+=("$v=''${!v}"); fi
  done
  exec ${coreutils}/bin/env -i "''${keep[@]}" ${nodejs_24}/bin/node "$@"
  LAUNCHER
    chmod 555 "$out/bin/recompute-node"
  '';
  # What a consumer needs besides the runtime itself, built from the same inputs.
  passthru = { inherit pinnedReleaseFetches replayNodeModules replayNodeModulesPin; };
}
