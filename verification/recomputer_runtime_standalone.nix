# Evaluated by verify_recomputer_runtime_standalone.sh. Builds nix/replay-recomputer-runtime.nix the
# way a consumer does, from a STORE COPY of the source (`src`, like a `flake = false` input) with the
# locked nixpkgs and nothing else, and returns its derivations beside the flake's own.
{ root, src }:
let
  flake = builtins.getFlake root;
  system = builtins.currentSystem;
  pkgs = import flake.inputs.nixpkgs { inherit system; };
  standalone = pkgs.callPackage "${src}/nix/replay-recomputer-runtime.nix" { };
  ours = flake.packages.${system};
  drvs = r: {
    runtime = r.runtime.drvPath;
    install = r.install.drvPath;
    pin = r.pin.drvPath;
    fetches = r.fetches.drvPath;
  };
in
{
  inherit src;
  standalone = drvs {
    runtime = standalone;
    install = standalone.replayNodeModules;
    pin = standalone.replayNodeModulesPin;
    fetches = standalone.pinnedReleaseFetches;
  };
  flake = drvs {
    runtime = ours.replay-recomputer-runtime;
    install = ours.replay-node-modules;
    pin = ours.replay-node-modules-pin;
    fetches = ours.pinned-release-fetches;
  };
  # NEGATIVE CONTROL: a different derivation must give a different path, or equality proves nothing.
  renamed = (standalone.overrideAttrs { pname = "renamed"; }).drvPath;
}
