# Package releases pinned as a fixed-output fetch of their registry tarball (SEC-962).
#
# The reviewed list is replay/pinned-release-fetches.json: one exact release per entry, with the
# registry's tarball URL and the registry's own sha512 integrity. `fetchurl` takes that integrity
# as the fixed-output hash, so the fetch fails unless the tarball's bytes are the published ones.
#
# THE TARBALL ITSELF IS THE OUTPUT, NOT AN UNPACKED COPY OF IT. Each release directory holds the
# registry tarball exactly as fetched (`release.tgz`) and `pin.json`, the reviewed entry it was
# fetched from. Nothing is unpacked here: replay/tools/artifact_sources.mjs `pinnedReleaseFetches`
# recomputes the tarball's sha512 AT LOAD, compares it with the reviewed integrity, and only then
# reads `package.json` and `artifacts/*.json` out of it, in memory. So what the replay reads is
# checked against the registry's own digest every time it is read, not only when Nix fetched it,
# and there is no unpacked tree whose files could differ from the tarball. Nothing from the
# tarball is run: no unpack, configure, build or fixup phase, and no npm.
#
# The output is one directory per release, named `<name with "/" as "+">@<version>`, which is
# where `pinnedReleaseFetches` looks.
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
    dontUnpack = true;
    dontConfigure = true;
    dontBuild = true;
    dontFixup = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out"
      cp "$src" "$out/release.tgz"
      cp "$pinJsonPath" "$out/pin.json"
      runHook postInstall
    '';
  };
in
assert manifest.format == "aztec-avm-runtime/pinned-release-fetches@1";
linkFarm "pinned-release-fetches" (map (r: { name = dirName r; path = release r; }) manifest.releases)
