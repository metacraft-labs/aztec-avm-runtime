# replay/'s npm dependencies, installed by Nix into a read-only store path.
#
# THE CLASS RECOMPUTATION LOADS ITS STDLIB ONLY FROM HERE (replay/src/class_recomputation.ts,
# replay/tools/artifact_sources.mjs `classRecomputers`). It imports @aztec/stdlib,
# @aztec/foundation and @aztec/bb.js of the artifact's own release (5.3.0-nightly.20260819), and the
# values it compares are computed by that code, so the code has to be the reviewed release's bytes.
# The lockfile pins each tarball by its sha512 and npm verifies that when it extracts, but nothing
# re-hashes the extracted files afterwards: an `npm ci` tree in the working copy can be edited and
# still pass every lockfile check. A store path cannot be: it is immutable, and this derivation's
# npm dependencies are fixed by `npmDepsHash`, so the tree is a function of the lock.
# `classRecomputers` refuses an install root that is not a read-only store path.
#
# THE SAME INSTALL, NOT A SECOND ONE. The inputs are exactly replay/package.json and
# replay/package-lock.json, so `npmDepsHash` is the hash of the dependencies that lock names, the
# same value a consumer that builds replay/ (blocktracer's chain runtime) records for it. It moves
# whenever the lock changes; a stale value fails the fetch, by name.
#
# NOTHING IS RUN FROM THE PACKAGES: `--ignore-scripts`, offline, from the fetched cache. And NO
# NATIVE CODE IS LEFT IN THE TREE: every file carrying ELF or Mach-O magic, every `.node` addon
# (leveldown's prebuilds, node-eth-kzg, msgpackr-extract, bb.js's binaries) is removed and every
# exec bit is cleared, so what the recomputation can load is JavaScript and wasm only (bb.js runs
# its wasm build, as in the stripped production runtime, and an x86-64-v2 host cannot SIGILL). The
# build FAILS if a scan afterwards finds one. Removing them was measured to leave the class
# recomputation working: each is optional (msgpackr falls back to JavaScript; node-eth-kzg and
# leveldown are not reached by it).
{
  lib,
  stdenvNoCC,
  nodejs,
  npmHooks,
  fetchNpmDeps,
}:
let
  # Exactly the two files npm reads, so nothing else in replay/ moves the hash or the output.
  lockSrc = lib.fileset.toSource {
    root = ../replay;
    fileset = lib.fileset.unions [ ../replay/package.json ../replay/package-lock.json ];
  };
in
stdenvNoCC.mkDerivation {
  pname = "aztec-avm-runtime-replay-node-modules";
  version = "0";
  src = lockSrc;

  npmDeps = fetchNpmDeps {
    name = "aztec-avm-runtime-replay-npm-deps";
    src = lockSrc;
    # From the fetcher run over replay/package-lock.json (`nix build .#replay-node-modules.npmDeps`,
    # "got:"). Moves with the lock.
    hash = "sha256-GXdTNVX+GXfnCgrYGu1Sq2n4/8DJU/mOShau5UO64t0=";
  };

  nativeBuildInputs = [ nodejs npmHooks.npmConfigHook ];
  npmFlags = [ "--omit=dev" "--ignore-scripts" ];
  dontConfigure = true;

  buildPhase = ''
    runHook preBuild
    npm ci --omit=dev --offline --no-audit --no-fund --ignore-scripts
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p "$out"
    cp package.json package-lock.json "$out/"
    cp -r node_modules "$out/node_modules"
    # NO NATIVE CODE: remove every .node addon and every file with ELF or Mach-O magic, clear every
    # exec bit, then scan again and fail if anything native or executable survives.
    node ${./strip-native.mjs} "$out/node_modules" strip
    node ${./strip-native.mjs} "$out/node_modules" check
    # What the recomputation needs, asserted so a lock change that drops it fails here.
    for pkg in @aztec/stdlib @aztec/foundation @aztec/bb.js; do
      test -f "$out/node_modules/$pkg/package.json"
    done
    test -f "$out/node_modules/.package-lock.json"
    runHook postInstall
  '';

  dontFixup = true;

  meta.description = "aztec-avm-runtime replay/'s npm dependencies, read-only, for the class recomputation";
}
