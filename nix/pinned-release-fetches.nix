# Package releases pinned as a fixed-output fetch of their registry tarball (SEC-962).
#
# The reviewed list is replay/pinned-release-fetches.json: one exact release per entry, with the
# registry's tarball URL and the registry's own sha512 integrity. `fetchurl` takes that integrity
# as the fixed-output hash, so the fetch fails unless the tarball's bytes are the published ones.
#
# DATA ONLY. Each release is unpacked with tar (stdenv's unpackPhase) and only `package.json` and
# `artifacts/*.json` are copied out. The `.d.json.ts` declaration files the package ships beside
# its artifacts end in `.ts`, so the glob leaves them behind. Nothing from the tarball is run:
# there is no configure, build or fixup phase and no npm. `pin.json` beside each release records
# the reviewed entry the fetch was made from, so a reader can compare the tree with the list.
#
# The output is one directory per release, named `<name with "/" as "+">@<version>`, which is
# where replay/tools/artifact_sources.mjs `pinnedReleaseFetches` looks.
{ lib, stdenvNoCC, fetchurl, linkFarm }:
let
  manifest = builtins.fromJSON (builtins.readFile ../replay/pinned-release-fetches.json);
  dirName = r: "${builtins.replaceStrings [ "/" ] [ "+" ] r.name}@${r.version}";
  release = r: stdenvNoCC.mkDerivation {
    pname = "pinned-release-${lib.strings.sanitizeDerivationName r.name}";
    inherit (r) version;
    src = fetchurl { url = r.resolved; hash = r.integrity; };
    pinJson = builtins.toJSON { inherit (r) name version resolved integrity; };
    passAsFile = [ "pinJson" ];
    dontConfigure = true;
    dontBuild = true;
    dontFixup = true;
    installPhase = ''
      runHook preInstall
      test -f package.json
      test -d artifacts
      mkdir -p "$out/artifacts"
      cp package.json "$out/package.json"
      found=0
      for f in artifacts/*.json; do
        [ -f "$f" ] || continue
        cp "$f" "$out/artifacts/"
        found=$((found + 1))
      done
      test "$found" -gt 0
      cp "$pinJsonPath" "$out/pin.json"
      runHook postInstall
    '';
  };
in
assert manifest.format == "aztec-avm-runtime/pinned-release-fetches@1";
linkFarm "pinned-release-fetches" (map (r: { name = dirName r; path = release r; }) manifest.releases)
