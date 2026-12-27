#!/usr/bin/env python3
"""test_release_manifest_matches_pins: releases/avm-wasm-ce867cfb.json describes the module that
pins.json's anchors.cpp_v6_publish builds, and, when given the module, describes its bytes.

Usage: test_release_manifest_matches_pins.py [--module <avm.wasm>]

A provenance manifest that can drift from the pin it names is a second source of truth, so every
input it states is compared with pins.json: the anchor's canonical digest, the base, the fork, the
patch source, the patch count and the published tree. With --module, the file's sha256 and size
must be the manifest's, and `gzip -9 -n` of it must give the manifest's gzip sha256 and size.

NEGATIVE CONTROLS, run every time: the same comparisons against a copy of the anchor with one
patch digest changed, and against a module with one byte changed, must both fail. A check that
cannot fail proves nothing.

No mocks: the real manifest, the real pins.json, the real module when given.
"""
import copy
import subprocess
import hashlib
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MANIFEST = os.path.join(ROOT, "releases", "avm-wasm-ce867cfb.json")
failures = 0
passes = 0


def report(ok, name, detail=""):
    global failures, passes
    if ok:
        passes += 1
        print(f"  ok   {name}")
    else:
        failures += 1
        print(f"  FAIL {name}" + (f"  [{detail}]" if detail else ""))


def anchor_digest(anchor):
    canon = json.dumps(anchor, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    return hashlib.sha256(canon).hexdigest()


def input_problems(manifest, anchor):
    i = manifest["inputs"]
    out = []
    if anchor_digest(anchor) != i["pins_anchor_sha256"]:
        out.append("the anchor's digest is not the manifest's")
    for key, have in (("base", anchor.get("commit")), ("fork", anchor.get("fork", {}).get("commit")),
                      ("patch_source", anchor.get("patch_source", {}).get("commit")),
                      ("patches", len(anchor.get("patches", []))),
                      ("published_tree", anchor.get("prepared_tree", {}).get("through_0003"))):
        if i[key] != have:
            out.append(f"{key}: manifest {i[key]!r}, pins {have!r}")
    return out


def module_problems(manifest, data):
    m = manifest["module"]
    out = []
    if hashlib.sha256(data).hexdigest() != m["sha256"]:
        out.append("sha256")
    if len(data) != m["bytes"]:
        out.append("bytes")
    # `gzip -9 -n` ITSELF, as the build makes avm.wasm.gz: Python's zlib-based gzip is not
    # guaranteed to produce GNU gzip's bytes, so it cannot stand in for it here.
    gz = subprocess.run(["gzip", "-9", "-n", "-c"], input=data, capture_output=True, check=True).stdout
    if hashlib.sha256(gz).hexdigest() != m["gzip"]["sha256"]:
        out.append("gzip sha256")
    if len(gz) != m["gzip"]["bytes"]:
        out.append(f"gzip bytes {len(gz)}")
    return out


def provenance_problems(manifest, text):
    """The digests the human-readable provenance record must carry, each as the manifest states it.

    The record is attached to the release, so a reader may see only it: a digest it omits or
    misstates is a release that cannot be checked against its own record."""
    want = {
        "the module sha256": manifest["module"]["sha256"],
        "the gzip sha256": manifest["module"]["gzip"]["sha256"],
        "the anchor digest": manifest["inputs"]["pins_anchor_sha256"],
        "the base": manifest["inputs"]["base"],
        "the fork": manifest["inputs"]["fork"],
        "the patch source": manifest["inputs"]["patch_source"],
        "the published tree": manifest["inputs"]["published_tree"],
        "the release commit": manifest["release"]["commit"],
    }
    probs = [f"{name} {value} is missing" for name, value in want.items() if value not in text]
    for b in manifest["builds"]:
        if f"| {b['id']} | {b['date']} |" not in text:
            probs.append(f"build {b['id']} ({b['date']}) has no row")
    return probs


def main(argv):
    module = argv[argv.index("--module") + 1] if "--module" in argv else None
    manifest = json.load(open(MANIFEST, encoding="utf-8"))
    pins = json.load(open(os.path.join(ROOT, "pins.json"), encoding="utf-8"))
    key = manifest["inputs"]["pins_anchor"]
    anchor = pins["anchors"][key.split(".", 1)[1] if key.startswith("anchors.") else key]

    probs = input_problems(manifest, anchor)
    report(not probs, "the manifest's inputs are pins.json's anchors.cpp_v6_publish", "; ".join(probs))
    report(manifest["module"]["sha256"] in {b["module_sha256"] for b in manifest["builds"]}
           and len({b["module_sha256"] for b in manifest["builds"]}) == 1 and len(manifest["builds"]) >= 2,
           "at least two builds are recorded and they agree on the module's sha256")
    report(manifest["status"]["released"] is False or "url" in manifest.get("release", {}),
           "it claims no release without naming one")
    prov = os.path.join(ROOT, manifest["release"]["provenance"])
    text = open(prov, encoding="utf-8").read()
    probs = provenance_problems(manifest, text)
    report(not probs, "the provenance record carries every digest and build the manifest states", "; ".join(probs))
    report(bool(provenance_problems(manifest, text.replace(manifest["module"]["sha256"], "0" * 64))),
           "control: a provenance record with the module sha256 changed is caught")
    bad = copy.deepcopy(anchor)
    bad["patches"][0]["sha256"] = "0" * 64
    report(bool(input_problems(manifest, bad)), "control: a changed patch digest in the pin is caught")

    if module:
        data = open(module, "rb").read()
        probs = module_problems(manifest, data)
        report(not probs, f"the module {os.path.basename(module)} is the manifest's bytes", ", ".join(probs))
        flipped = bytearray(data)
        flipped[len(flipped) // 2] ^= 1
        report(bool(module_problems(manifest, bytes(flipped))), "control: one changed byte in the module is caught")
    else:
        print("  --   no --module given: the bytes are not compared on this run")

    print(f"test_release_manifest_matches_pins: {passes + failures} assertion(s), {failures} failure(s)")
    return 0 if failures == 0 else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
