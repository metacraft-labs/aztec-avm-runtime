{
  description = "Aztec AVM Runtime — browser-capable public-transaction execution, and its differential oracle against the native AVM";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

    flake-parts = {
      url = "github:hercules-ci/flake-parts";
      inputs.nixpkgs-lib.follows = "nixpkgs";
    };
  };

  outputs =
    inputs@{ flake-parts, ... }:
    flake-parts.lib.mkFlake { inherit inputs; } {
      # No x86_64-darwin: the locked nixpkgs (26.11) refuses it, the 26.05 branch that still has it
      # lacks the Nim pins.json requires, and no CI runner this repository uses is Intel Darwin.
      # A system is listed only if every output evaluates for it, which
      # verification/verify_advertised_systems_construct.sh checks.
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];

      perSystem =
        { pkgs, ... }:
        let
          wasi-sdk = pkgs.callPackage ./nix/wasi-sdk.nix { };
          # Original RI25 golden bytes, not the newer fork's different fixture.
          minimalTxTestData = pkgs.fetchurl {
            url = "https://raw.githubusercontent.com/AztecProtocol/aztec-packages/3a68d68ac29aaf04fc6251c80a8eb874043cb260/barretenberg/cpp/src/barretenberg/vm2/testing/minimal_tx.testdata.bin";
            sha256 = "e030497fba43eda15395a1ac3f7974edb687ba78c39614667ef6b012704acdb2";
          };
          # Protocol-contract releases this tree does not install, pinned as fixed-output fetches
          # of their registry tarballs (replay/pinned-release-fetches.json). Data only.
          pinnedReleaseFetches = pkgs.callPackage ./nix/pinned-release-fetches.nix { };
          # replay/'s npm dependencies in a read-only store path: the only install the class
          # recomputation loads its stdlib from (nix/replay-node-modules.nix).
          replayNodeModules = pkgs.callPackage ./nix/replay-node-modules.nix { nodejs = pkgs.nodejs_24; };
          # THE PIN the recomputer compares that install with: its exact store path and NAR hash,
          # written by Nix into a store file, so neither can be edited or swapped after the build.
          replayNodeModulesPin = pkgs.runCommand "replay-node-modules-pin.json" { nativeBuildInputs = [ pkgs.nix ]; } ''
            export HOME="$TMPDIR"
            narHash="$(nix --extra-experimental-features nix-command hash path --type sha256 --sri ${replayNodeModules})"
            case "$narHash" in sha256-*) ;; *) echo "nix hash path gave no NAR hash: $narHash" >&2; exit 1 ;; esac
            cat > "$out" <<PIN
            {"format":"aztec-avm-runtime/recomputer-install-pin@1","storePath":"${replayNodeModules}","narHash":"$narHash","nixBin":"${pkgs.nix}/bin/nix"}
            PIN
          '';
          # THE RELEASE RUNTIME OF THE CLASS RECOMPUTATION: the replay code, its install and its
          # pin in one store output. The pin's store path is SUBSTITUTED into artifact_sources.mjs
          # here, at build time, so it is an input of this derivation and nothing at run time can
          # name another; the build kind is `release`, so AZTEC_RECOMPUTER_PIN is refused, not
          # honoured. `bin/recompute-node` is the launcher a caller runs it through.
          replayRecomputerRuntime = pkgs.stdenvNoCC.mkDerivation {
            pname = "aztec-avm-runtime-replay-recomputer";
            version = "0";
            src = pkgs.lib.fileset.toSource {
              root = ./.;
              fileset = pkgs.lib.fileset.unions [
                ./replay/src ./replay/tools ./replay/package.json ./replay/pinned-release-fetches.json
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
            #!${pkgs.bash}/bin/bash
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
            exec ${pkgs.coreutils}/bin/env -i "''${keep[@]}" ${pkgs.nodejs_24}/bin/node "$@"
            LAUNCHER
              chmod 555 "$out/bin/recompute-node"
            '';
          };
          bbNativeRuntime =
            if pkgs.stdenv.hostPlatform.isLinux then
              pkgs.callPackage ./nix/bb-native-runtime.nix { }
            else
              null;
        in
        {
          packages.wasi-sdk = wasi-sdk;
          packages.pinned-release-fetches = pinnedReleaseFetches;
          packages.replay-node-modules = replayNodeModules;
          packages.replay-node-modules-pin = replayNodeModulesPin;
          packages.replay-recomputer-runtime = replayRecomputerRuntime;

          # The version barretenberg currently pins. Not in any dev shell and not
          # used by any build here — it is the negative control the M4 checks
          # execute against (it cannot link C++ exceptions) and the toolchain the
          # "before" half of the barretenberg.wasm comparison is built with.
          packages.wasi-sdk-27 = pkgs.callPackage ./nix/wasi-sdk.nix { version = "27.0"; };

          devShells.default = pkgs.mkShell {
            packages = [
              # TypeScript orchestration and the test suites. aztec-packages'
              # .nvmrc pins v24 and its packageManager field pins yarn 4.x.
              pkgs.nodejs_24
              pkgs.yarn-berry_4

              # `tsc`, for the node host's type check. It is here rather than in an npm
              # devDependency because the trap-versus-revert distinction is enforced by the TYPE
              # SYSTEM, so the type checker is part of the toolchain the same way clang is — and a
              # checkout should be able to run that check with no `npm install` and no network.
              # node-host/ declares the three Node APIs it uses itself, so `@types/node` is not
              # needed either.
              pkgs.typescript

              # The wasm AVM toolchain. wasi-sdk 33 is load-bearing — see
              # nix/wasi-sdk.nix for why 27 (barretenberg's pin) cannot work.
              wasi-sdk
              pkgs.wasmtime
              pkgs.binaryen # wasm-opt, for size work on avm.wasm
              pkgs.wabt # wasm2wat / wasm-objdump, for inspecting exports

              # Native barretenberg builds (the differential oracle's other half)
              # and the wasm configure step, which still runs cmake/ninja.
              pkgs.cmake
              pkgs.ninja
              pkgs.clang_20
              pkgs.ccache
              pkgs.pkg-config

              # The command runner every verification set is invoked through. Every
              # CI job runs `dev-exec just verify-mNN`, so without this the shell
              # resolves nothing and every job dies at `exec: just: not found`
              # (exit 127) before reaching a single check. It was never here: from
              # the first workflow to 2026-09-04 that is 141 runs, 0 successes, and
              # not one assertion executed.
              pkgs.just

              # The Nim compiler. It is here because THREE MILESTONES' CHECKS CANNOT RUN
              # WITHOUT IT and the shell did not provide it: `build_ct_print.sh` builds the
              # reference `ct-print` readers a container is verified with, and `ct-writer`'s
              # `build.rs` compiles the Nim writer for DD-7's Path B. Both die with
              # `nim is required` under `direnv exec`, which is the shell the sweep and every CI
              # job use.
              #
              # It was invisible for as long as it was, because an agent's own shell inherits the
              # WORKSPACE's `.envrc` and has `nim` on PATH, while `direnv exec <this repo>`
              # replaces PATH entirely and does not. So the same check passes by hand and dies in
              # the sweep — M19's `wasm-opt` finding and M25's system-node finding are the same
              # defect, and this is its third instance. The version is nixpkgs', pinned by this
              # repository's own `flake.lock`, and `pins.json`'s `toolchain.nim` records it so
              # `build.rs` can refuse a different one rather than build with it.
              pkgs.nim

              # Utilities the spike scripts and bootstrap.sh reach for.
              pkgs.git
              pkgs.jq
              # PyYAML for `verification/ci_app_credential_scan.py`, which PARSES the workflows
              # rather than grepping them: quoting, inline mappings and anchors are resolved the
              # way the Actions runner resolves them, so none of them can hide an App credential.
              (pkgs.python3.withPackages (ps: [ ps.pyyaml ]))
              pkgs.gnused
              pkgs.parallel

              # `verification/prepare_native_srs.py` downloads the original G2 SRS with the
              # shell's own curl and refuses any curl outside /nix/store ("Immutable declared
              # curl required"). Without this entry the shell had no curl at all: a workstation
              # found its profile's store curl through the ambient PATH, and a CI runner found
              # /usr/bin/curl, so the SRS prerequisite failed there and every native test that
              # needs the SRS (verify-m14's vm2_tests) failed with it.
              pkgs.curl
            ]
            # `taskset` (util-linux) and `pgrep` (procps): the M9 idle gate and its test use them,
            # and they are Linux-only, while this flake also lists aarch64-darwin. The gate refuses
            # to pass unmeasured, so a shell without them would turn the job red, not green.
            ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [
              pkgs.util-linux
              pkgs.procps
            ];

            # barretenberg's wasm toolchain file and its bootstrap scripts both
            # read WASI_SDK_PREFIX; CMAKE_TOOLCHAIN_FILE consumers read
            # WASI_SDK_PATH. Export both so neither spelling has to be guessed.
            AZTEC_AVM_MINIMAL_TX_TEST_DATA = "${minimalTxTestData}";

            # The unpacked artifacts of the releases in replay/pinned-release-fetches.json, which
            # replay/tools/artifact_sources.mjs offers as `pinned-package` candidates.
            AZTEC_PINNED_RELEASE_FETCHES = "${pinnedReleaseFetches}";

            # The read-only, Nix-built install the class recomputation loads its stdlib from, for
            # the TEST entry point (`classRecomputersForTests`). BY DESIGN, the production entry
            # point (`classRecomputers`) REFUSES to run while this or AZTEC_RECOMPUTER_PIN is set,
            # so production cannot be exercised from inside `nix develop`; R21 runs it in a child
            # with them removed.
            AZTEC_RECOMPUTER_INSTALL = "${replayNodeModules}";
            # Its pin (exact store path and NAR hash), which `classRecomputers` compares it with.
            AZTEC_RECOMPUTER_PIN = "${replayNodeModulesPin}";
            # The release build, for the checks that run the PRODUCTION path (its embedded pin,
            # its refusal of AZTEC_RECOMPUTER_PIN, its launcher). Read only by verification.
            AZTEC_RECOMPUTER_RELEASE_RUNTIME = "${replayRecomputerRuntime}";

            WASI_SDK_PATH = "${wasi-sdk}";
            WASI_SDK_PREFIX = "${wasi-sdk}";

            # A SECOND NODE, DELIBERATELY NOT ON PATH: `node` stays nodejs_24 above, which
            # verify-devshell-runtime asserts. This is nixpkgs' nodejs_22 at this flake.lock
            # (22.23.2), the engine aztec-avm-runtime#24's SIGSEGV was measured on: a GC inside
            # node:wasi's fd_write fast API call. test_wasi_fast_call_gc_is_not_a_sigsegv can only
            # MEASURE on an engine that has that defect, so on node 24 it exits 77, NOT MEASURABLE.
            # `just verify-node-wasi-fast-call-gc` passes this as its NODE_UNDER_TEST. It follows
            # nixpkgs on purpose rather than an exact pin: after a bump that ships the V8 fix, that
            # recipe's 77 is the signal to drop the loader's workaround, and a pin would hide it.
            NODE22_PATH = "${pkgs.nodejs_22}/bin/node";

            # The differential oracle loads @aztec/bb.js's prebuilt NAPI AVM
            # (nodejs_module.node) out of an npm tarball. It is linked against a
            # distro libstdc++, which nixpkgs' node does not put on the search
            # path.
            LD_LIBRARY_PATH = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux (
              pkgs.lib.makeLibraryPath [ pkgs.stdenv.cc.cc.lib ]
            );

            shellHook = pkgs.lib.optionalString pkgs.stdenv.hostPlatform.isLinux ''
              # The locked native CLI needs the owning libc loader as well
              # as the NAPI module's existing library path.
              #
              # IT IS NOT EXPORTED AS BB_BINARY_PATH. That wrapper is the
              # diffsim's oracle `bb`, built for the bb.js diffsim/package-lock
              # locks (a 5.x), and bb.js reads BB_BINARY_PATH before it looks
              # for the `bb` it ships. Exported to the whole shell it reached
              # the replay's bb.js 6.x too, which then decoded no transaction
              # body ("proof_compression: BN254 point not on curve"), on every
              # network: measured 2026-12-19, and replay/src/bb_binary.ts now
              # refuses such a `bb` by name. The checks never needed the export:
              # verification/lib.sh sets BB_BINARY_PATH for each check itself,
              # from the name below. A caller's own BB_BINARY_PATH still passes
              # through untouched.
              #
              # verification/lib.sh runs bb.js on no bb but this wrapper,
              # which it learns from AZTEC_LOCKED_BB. So the hook sets that
              # name from the flake whatever the caller brought, and makes
              # it read-only in the shell that ran the hook. That is all it
              # guarantees: a child can still be started with its own
              # `env AZTEC_LOCKED_BB=...`, and under direnv it is an ordinary
              # exported variable. lib.sh checks the wrapper's shape and its
              # bb.js version, not where the name came from.
              [ "''${AZTEC_LOCKED_BB-}" = "${bbNativeRuntime}/bin/bb" ] \
                || AZTEC_LOCKED_BB="${bbNativeRuntime}/bin/bb"
              export AZTEC_LOCKED_BB
              readonly AZTEC_LOCKED_BB
            '' + ''
              # ---- compiler cache -------------------------------------------------
              # The same six exports the fork's shell makes, with the same defaults and
              # the same `:-` overridability, so a build that moves from one shell to
              # the other does not silently lose the cache. The reasoning is written out
              # once, in aztec-packages/flake.nix; the short version is that a cache on
              # PATH but not on the compiler launcher path caches nothing while looking
              # solved, that CCACHE_BASEDIR is what lets one upstream translation unit
              # built in two different work directories share one entry, and that
              # `%compiler% --version` is used instead of the `mtime` default because
              # every binary in /nix/store has mtime 1970.
              export CCACHE_DIR="''${CCACHE_DIR:-$HOME/.cache/ccache}"
              export CCACHE_BASEDIR="''${CCACHE_BASEDIR:-$HOME}"
              export CCACHE_MAXSIZE="''${CCACHE_MAXSIZE:-60G}"
              export CCACHE_COMPILERCHECK="''${CCACHE_COMPILERCHECK:-%compiler% --version}"
              export CMAKE_C_COMPILER_LAUNCHER="''${CMAKE_C_COMPILER_LAUNCHER:-ccache}"
              export CMAKE_CXX_COMPILER_LAUNCHER="''${CMAKE_CXX_COMPILER_LAUNCHER:-ccache}"

              echo "aztec-avm-runtime: node $(node --version), yarn $(yarn --version), wasi-sdk $(cat ${wasi-sdk}/VERSION | head -1), ccache $(ccache --version | head -1 | awk '{print $3}') at $CCACHE_DIR"
            '';
          };
        };
    };
}
