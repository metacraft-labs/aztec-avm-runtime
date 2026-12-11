#!/usr/bin/env bash
# e2e_chain_snapshot_export_import_roundtrip — export, reload, and be the same chain.
#
# The verification entry: "A chain exported after several blocks reloads into a fresh runtime with
# identical state, block number and archive."
#
# THE SECOND RUNTIME SHARES NOTHING WITH THE FIRST. Both hold their own module handles, so the
# reloaded chain's trees start at genesis and everything it reaches is produced by the replay. A
# roundtrip through one world state would be a test of a serialiser and nothing else.
#
# "IDENTICAL" IS THREE THINGS AND THEY FAIL INDEPENDENTLY: the block number, the four-tree state
# reference, and the ARCHIVE ROOT. The third is the strongest: it is a hash over every header, and
# a header carries its block number, its timestamp and its state reference — so a replay that got
# any of those wrong produces a different archive even when the trees agree. The first version of
# this arm proved that twice, and both failures are recorded below because both are shapes a future
# change could reintroduce.
#
# THE SNAPSHOT IS A REPLAY LOG AND THE DECISION IS RECORDED. `world_state_reference`'s
# `get_snapshot()` is a summary — `{root, next_available_leaf_index}` — and upstream's only
# whole-state carrier is `NativeWorldStateService.backupTo()`, which copies LMDB files behind
# `@aztec/native`. So the export carries what PRODUCED the state, in upstream's own serialisation
# (`Tx.toBuffer()`), and the import re-derives it. RI-71 and `CHAIN-LOOP.md` section 5.
#
# A LIVE CHAIN HAS A TAIL THAT IS NOT SEALED, and version 1 dropped it. The first arm exports a
# chain whose queue is empty, with no message waiting and with all of its funding before its first
# block, so it could not see that version 1 left out the queued transactions, the injected but
# unsealed L1-to-L2 messages and the contracts registered through the facade, and that its import
# funded everyone before block 1. PART 5 runs one arm per part — funding after the first block, a
# registered contract, two queued transactions one of which a block returned unprocessed, two
# unsealed messages — and requires the restored runtime to hold what the source holds (queue order,
# pending messages, registry, receipts, each block's processed transactions) and then to produce the
# same NEXT block. A block's FAILED transactions are NOT carried (a block keeps only the ones it
# processed) and no arm has one, so the failed-list comparisons below compare two empty lists; the
# limit is stated in CHAIN-LOOP.md section 5. PART 6 runs the import's refusals — version 1, input
# tags out of range in either direction, a target that is not fresh, a snapshot made under another
# protocol version or other block-production rules, transactions into an automine target — shows
# that a snapshot that does not decode is refused before anything is applied, and reads back what a
# registration recorded for each shape of bytecode a caller hands it.
#
# Run: just verify-chain-snapshot

TEST_NAME="e2e_chain_snapshot_export_import_roundtrip"
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
. "$VERIFY_DIR/lib_m23_chain.sh"

m23_summary_on_abnormal_exit
m23_require_arms

# ---------------------------------------------------------------------------
# PART 1 — the source chain is worth exporting
# ---------------------------------------------------------------------------
echo "== the exported chain has blocks, a transaction and a message in it"

SRC_BLOCKS="$(m23_arm snapshotRoundtrip source.blocks)"
SRC_ARCHIVE="$(m23_arm snapshotRoundtrip source.archive)"
SRC_STATE="$(m23_arm snapshotRoundtrip source.stateReference)"

assert_eq "the source chain reached block 3" "3" "$SRC_BLOCKS"
assert_true "…its archive root is a field element rather than MISSING" test "${#SRC_ARCHIVE}" -eq 66
assert_ge "…and its state reference is a full four-tree encoding" 288 "${#SRC_STATE}"

# A CHAIN OF EMPTY BLOCKS WOULD BE A WEAKER TEST, so the snapshot is required to carry both a
# transaction and an L1-to-L2 message. Without this, "identical" is a claim about three headers.
SNAP="$(python3 - "$M23_ARMS" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))["arms"]["snapshotRoundtrip"]["snapshot"]
txs = sum(len(b["txs"]) for b in s["blocks"])
msgs = sum(len(b["l1ToL2Messages"]) for b in s["blocks"])
print("format %s blocks %d txs %d msgs %d" % (s["format"], len(s["blocks"]), txs, msgs))
PY
)"
assert_eq "the snapshot is three blocks carrying one transaction and one message" \
  "format avm-runtime-replay-log blocks 3 txs 1 msgs 1" "$SNAP"

# THE TRANSACTION IS UPSTREAM'S OWN SERIALISATION, not a format of ours: a `Tx.toBuffer()` hex
# string that `Tx.fromBuffer` reads back to the same hash.
ROUNDTRIP="$(cd "$ORCH_DIR" && node --input-type=module -e '
import fs from "node:fs";
import { Tx } from "@aztec/stdlib/tx";
const doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const hex = doc.arms.snapshotRoundtrip.snapshot.blocks.flatMap(b => b.txs)[0];
const tx = await Tx.fromBuffer(Buffer.from(hex, "hex"));
const again = Buffer.from(tx.toBuffer()).toString("hex");
console.log(hex === again ? "STABLE" : "UNSTABLE");
console.log(tx.getTxHash().toString());
' "$M23_ARMS" 2>&1 | tail -2)"
assert_eq "the recorded transaction is decodable by upstream's own Tx.fromBuffer" "STABLE" \
  "$(printf '%s\n' "$ROUNDTRIP" | sed -n 1p)"
TXHASH="$(printf '%s\n' "$ROUNDTRIP" | sed -n 2p)"
assert_true "…and yields a transaction hash" test "${#TXHASH}" -eq 66

# ---------------------------------------------------------------------------
# PART 2 — the reloaded chain is the same chain
# ---------------------------------------------------------------------------
echo "== a fresh runtime reloaded from it reaches the same state"

RE_BLOCKS="$(m23_arm snapshotRoundtrip reloaded.blocks)"
RE_ARCHIVE="$(m23_arm snapshotRoundtrip reloaded.archive)"
RE_STATE="$(m23_arm snapshotRoundtrip reloaded.stateReference)"

assert_eq "the same block number" "$SRC_BLOCKS" "$RE_BLOCKS"
assert_eq "the same four-tree state reference" "$SRC_STATE" "$RE_STATE"
assert_eq "the same ARCHIVE ROOT, which commits to every header" "$SRC_ARCHIVE" "$RE_ARCHIVE"
assert_eq "and the arm agrees the two are identical" "true" "$(m23_arm snapshotRoundtrip identical)"

echo "== and the timestamps were REPRODUCED rather than recomputed"
SRC_TS="$(m23_arm snapshotRoundtrip source.timestamps)"
RE_TS="$(m23_arm snapshotRoundtrip reloaded.timestamps)"
assert_eq "the reloaded chain's timestamps are the source's" "$SRC_TS" "$RE_TS"
# NOT A TAUTOLOGY: the source's timestamps are not what a fresh chain would compute from a fresh
# `ManualDateProvider(0)` with a one-second spacing, which is 1,2,3. They start at 2 because the
# source advanced its clock before the first block. So "the reloaded timestamps equal the source's"
# is a claim about the replay path and not about two identical defaults.
assert_true "…and they are NOT the 1,2,3 a fresh clock would produce" \
  test "$SRC_TS" != '["1","2","3"]'

# ---------------------------------------------------------------------------
# PART 3 — the two defects this arm has already had, pinned so they cannot come back
# ---------------------------------------------------------------------------
echo "== the two recorded failure modes are pinned"

# (1) A replay that recomputed timestamps produced different headers and therefore a different
#     archive. So `importSnapshot` must pass the recorded timestamp, and `produceBlock` must
#     accept and ENFORCE one.
RUNTIME="$(cat "$ORCH_SRC/avm_runtime.ts")"
CHAIN="$(cat "$ORCH_SRC/chain.ts")"
assert_true "importSnapshot replays at the recorded timestamp" \
  str_has_sub "$RUNTIME" "await this.chain.produceBlock({ timestamp: BigInt(b.timestamp) });"
assert_true "…and produceBlock takes an override" \
  str_has_sub "$CHAIN" "const timestamp = options.timestamp ??"
assert_true "…which is still required to advance the chain" \
  str_has_sub "$CHAIN" "if (timestamp <= this.lastTimestamp && this.produced.length > 0) {"

# THAT ENFORCEMENT IS RUN, AND THE FIRST VERSION OF THIS BLOCK ONLY SAID SO.
#
# It ran ONE case — a FIRST block, where the guard (`this.produced.length > 0`) does not apply —
# and asserted that it was ACCEPTED. That is the opposite case. The refusal itself was read as a
# source string above and never executed, while M23's Implementation Details said "that refusal is
# exercised rather than read". M23's review measured the gap and closed it: BOTH branches of the
# guard are run here now, against the same chain, so the assertion is about behaviour.
#
# `lastTimestamp` and `produced` are TypeScript-private, which is a compile-time annotation that
# Node's type stripping erases — the same erasure that made the §8.4 disclosure reachable around
# `create()`. A probe may therefore stand the guard up without a module underneath it, which is
# what makes the refusal exercisable at all without a whole block.
BACKWARDS="$(cd "$ORCH_DIR" && node --input-type=module -e '
import { AvmChain } from "./src/chain.ts";
import { ManualDateProvider } from "./src/chain_clock.ts";
// A chain with a stub world below it. Reaching the processor is the marker for "the timestamp was
// ACCEPTED", because the timestamp is checked before anything else happens.
const mk = () => new AvmChain({
  merkleDb: { archiveSnapshot: () => ({ root: { toString: () => "0x0" }, nextAvailableLeafIndex: 1 }) },
  contractsDb: {},
  makeProcessor: () => { throw new Error("REACHED-PROCESSOR"); },
  clock: new ManualDateProvider(0),
}, { intervalMs: 0 });
const outcome = async (chain, ts) => {
  try { await chain.produceBlock({ timestamp: ts }); return "NO-THROW"; }
  catch (e) { return e.message.includes("REACHED-PROCESSOR") ? "ACCEPTED" : "REFUSED: " + e.message; }
};
// (1) the first block: the guard does not apply, so any timestamp is accepted.
console.log("FIRST " + await outcome(mk(), 5n));
// (2) a chain that HAS produced a block, at timestamp 5. Both fields are erased-private.
const chain = mk();
chain.produced.push({ number: 1, timestamp: 5n });
chain.lastTimestamp = 5n;
console.log("BACKWARDS " + await outcome(chain, 4n));
console.log("EQUAL " + await outcome(chain, 5n));
console.log("FORWARD " + await outcome(chain, 6n));
' 2>&1 | tail -4)"
assert_eq "the first block accepts any timestamp and reaches the processor" \
  "FIRST ACCEPTED" "$(printf '%s\n' "$BACKWARDS" | sed -n 1p)"
# THE REFUSAL, RUN. A replay timestamp that goes BACKWARDS is refused, by the chain's own message.
assert_prefix "…and once a block exists, a timestamp that goes backwards is REFUSED" \
  "BACKWARDS REFUSED: block 2 would have timestamp 4," "$(printf '%s\n' "$BACKWARDS" | sed -n 2p)"
# AND EQUALITY IS REFUSED TOO, which is what makes it "advance" rather than "not regress".
assert_prefix "…and one that merely repeats the last is refused as well" \
  "EQUAL REFUSED: block 2 would have timestamp 5," "$(printf '%s\n' "$BACKWARDS" | sed -n 3p)"
# THE CONTROL: the same chain, one second later, is ACCEPTED — so the refusals above are about the
# ordering and not about a chain that refuses every override.
assert_eq "…while a timestamp that DOES advance is accepted by the same chain" \
  "FORWARD ACCEPTED" "$(printf '%s\n' "$BACKWARDS" | sed -n 4p)"

# (2) Funding applied behind the facade's back was left out of the snapshot, so the replayed
#     transaction was thrown out for an insufficient balance. `fundFeeJuice` must record — and,
#     since version 2, record WHEN: the block it preceded. Version 1's import funded everyone
#     before block 1, which rebuilds the earlier blocks over balances they never saw; PART 5's
#     funding arm is that defect, run.
assert_true "AvmRuntime.fundFeeJuice records the funding, tagged with the block it precedes" \
  str_has_sub "$RUNTIME" "kind: 'fund',
      beforeBlock: this.chain.nextBlockNumber,"
assert_true "…and so does registerContract" \
  str_has_sub "$RUNTIME" "kind: 'register',
      beforeBlock: this.chain.nextBlockNumber,"
assert_true "…and importSnapshot applies each input at the boundary of the block it is tagged with" \
  str_has_sub "$RUNTIME" "await applyInputsBefore(b.number);"
assert_true "…and the inputs after the last block, after it" \
  str_has_sub "$RUNTIME" "await applyInputsBefore(last + 1);"

echo "== a replay onto a chain that already has blocks is refused"
assert_true "importSnapshot requires a fresh chain" \
  str_has_sub "$RUNTIME" "if (this.chain.blockNumber !== 0) {"
assert_true "…and refuses an unrecognised format" \
  str_has_sub "$RUNTIME" "throw new Error(\`unrecognised chain snapshot:"

# ---------------------------------------------------------------------------
# PART 4 — no parallel state format was invented
# ---------------------------------------------------------------------------
echo "== the snapshot reuses upstream's serialisation and declares no tree format"

assert_true "the snapshot's transactions are Tx.toBuffer() hex" \
  str_has_sub "$RUNTIME" "b.txs.map(t => Buffer.from(t.toBuffer()).toString('hex'))"
assert_true "…and so are the queued ones" \
  str_has_sub "$RUNTIME" "queued: this.chain.pending.map(t => Buffer.from(t.toBuffer()).toString('hex')),"
# NOTHING OF OURS SERIALISES A TREE. The needles are the shapes a home-made tree format would take.
for needle in "serializeTree" "toTreeBuffer" "leavesToBuffer" "serialiseLeaves"; do
  HITS="$(grep -rl "$needle" "$ORCH_SRC" --include='*.ts' || true)"
  assert_eq "no file of ours declares $needle" "" "$HITS"
done
# THE CONTROL for those four absences: a needle that IS present is found by the same scan.
assert_true "…and the same scan does find exportSnapshot, so it is not scanning nothing" \
  test -n "$(grep -rl 'exportSnapshot' "$ORCH_SRC" --include='*.ts' || true)"

# ---------------------------------------------------------------------------
# PART 5 — a LIVE chain: its unsealed tail, and what went in through the facade
# ---------------------------------------------------------------------------
echo "== the snapshot is version 2, and the first arm's funding is an input tagged with its block"

assert_eq "the snapshot is version 2" "2" "$(m23_arm snapshotRoundtrip snapshot.version)"
assert_eq "…its one input is the funding" "fund" "$(m23_arm snapshotRoundtrip snapshot.inputs.0.kind)"
assert_eq "…tagged before block 1, which is when it happened" "1" \
  "$(m23_arm snapshotRoundtrip snapshot.inputs.0.beforeBlock)"
assert_eq "…with nothing queued" "[]" "$(m23_arm snapshotRoundtrip snapshot.queued)"
assert_eq "…and no message pending" "[]" "$(m23_arm snapshotRoundtrip snapshot.pendingL1ToL2Messages)"
assert_eq "…and version 1's untagged funding list is gone" "MISSING" \
  "$(m23_arm snapshotRoundtrip snapshot.funding)"

# WHAT EVERY LIVE-CHAIN ARM MUST SHOW, read off both runtimes the same way. A field the arm did not
# produce reads MISSING on both sides, and two MISSINGs are equal, so each source field is first
# required to be there at all.
live_arm() { # <arm> <number of blocks produced after the import>
  local arm="$1" n="$2" i field src
  echo "== $arm: the restored runtime holds what the source holds"
  assert_eq "$arm: the snapshot is version 2" "2" "$(m23_arm "$arm" snapshot.version)"
  assert_eq "$arm: the import raised nothing" "" "$(m23_arm "$arm" importError)"
  for field in blocks archive stateReference timestamps sealed queue pendingL1ToL2Messages reexport.inputs; do
    src="$(m23_arm "$arm" "afterImport.source.$field")"
    assert_false "$arm: the source's $field is read at all" test "$src" = "MISSING"
    assert_eq "$arm: after the import, the restored $field is the source's" \
      "$src" "$(m23_arm "$arm" "afterImport.restored.$field")"
  done
  echo "== $arm: and produces the same next block"
  assert_eq "$arm: the blocks after the import raised nothing" "" "$(m23_arm "$arm" nextError)"
  for ((i = 0; i < n; i++)); do
    assert_eq "$arm: the source produced next block $((i + 1))" "true" \
      "$(m23_arm "$arm" "nextBlocks.$i.source.produced")"
    for field in number timestamp archive stateReference txHashes failedTxHashes revertCodes l1ToL2Messages \
      queue receipts; do
      assert_eq "$arm: next block $((i + 1)), the restored $field is the source's" \
        "$(m23_arm "$arm" "nextBlocks.$i.source.$field")" "$(m23_arm "$arm" "nextBlocks.$i.restored.$field")"
    done
  done
  assert_eq "$arm: and the arm agrees the two are identical" '{"afterImport":true,"nextBlocks":true}' \
    "$(m23_arm "$arm" identical)"
}

# (a) FUNDING AFTER THE FIRST BLOCK, and after the last.
A=snapshotFundingAfterFirstBlock
live_arm "$A" 1
assert_eq "$A: three fundings, tagged before blocks 1, 2 and 3 — the third after the last block" \
  '["fund@1","fund@2","fund@3"]' "$(m23_arm "$A" snapshot.inputTags)"
assert_eq "$A: the source's two sealed transactions are processed; the third is not submitted yet" \
  '["processed@1","processed@2","queued"]' "$(m23_arm "$A" afterImport.source.receipts)"
assert_eq "$A: …and the restored runtime's receipts are the source's" \
  '["processed@1","processed@2","queued"]' "$(m23_arm "$A" afterImport.restored.receipts)"
assert_eq "$A: the next block carries the transaction the trailing funding pays for" \
  "[\"$(m23_arm "$A" txs.2)\"]" "$(m23_arm "$A" nextBlocks.0.restored.txHashes)"
assert_eq "$A: …and the restored runtime processes it" \
  '["processed@1","processed@2","processed@3"]' "$(m23_arm "$A" nextBlocks.0.restored.receipts)"

# (b) A CONTRACT REGISTERED THROUGH THE FACADE, after the first block, and called in the second.
A=snapshotRegisteredContract
live_arm "$A" 1
CLASS_ID="$(m23_arm "$A" contract.classId)"
ADDRESS="$(m23_arm "$A" contract.address)"
assert_eq "$A: the two registrations are inputs tagged before block 2, after the funding before block 1" \
  '["fund@1","register@2","register@2"]' "$(m23_arm "$A" snapshot.inputTags)"
# The class goes in with its bytecode as a plain Uint8Array, a raw artifact's shape (see the arm).
assert_eq "$A: …the first carries the contract's class, and no instance" \
  "register@2 class=$CLASS_ID instance=null" "$(m23_arm "$A" snapshot.inputs.1)"
assert_eq "$A: …the second its instance, and no class" \
  "register@2 class=null instance=$ADDRESS" "$(m23_arm "$A" snapshot.inputs.2)"
assert_eq "$A: the source's registry holds the contract's class" "[\"$CLASS_ID\"]" \
  "$(m23_arm "$A" afterImport.source.registry.classes)"
assert_eq "$A: …and its instance" "[\"$ADDRESS\"]" "$(m23_arm "$A" afterImport.source.registry.instances)"
assert_eq "$A: the restored registry is the source's" \
  "$(m23_arm "$A" afterImport.source.registry)" "$(m23_arm "$A" afterImport.restored.registry)"
# THE CALL RAN, which is what makes the registry matter: an exceptional halt leaves revert code 1.
assert_eq "$A: the call sealed in block 2 ran to completion on the source" "[0]" \
  "$(m23_arm "$A" afterImport.source.sealed.1.revertCodes)"
assert_eq "$A: both sealed transactions are processed on the restored runtime" \
  '["processed@1","processed@2","queued"]' "$(m23_arm "$A" afterImport.restored.receipts)"
assert_eq "$A: the next call to the contract runs on the restored runtime as well" "[0]" \
  "$(m23_arm "$A" nextBlocks.0.restored.revertCodes)"

# (c) TWO QUEUED TRANSACTIONS, the first returned unprocessed by a block that reached its limit.
A=snapshotQueuedTransactions
live_arm "$A" 2
FIRST="$(m23_arm "$A" txs.0)"
SECOND="$(m23_arm "$A" txs.1)"
assert_eq "$A: the snapshot carries two queued transactions and no sealed one" "queued 2 sealed 0" \
  "queued $(m23_arm "$A" snapshot.queued) sealed $(m23_arm "$A" snapshot.sealedTxs)"
assert_eq "$A: the source's queue is first then second — the block put the first back at the front" \
  "[\"$FIRST\",\"$SECOND\"]" "$(m23_arm "$A" afterImport.source.queue)"
assert_eq "$A: on the source the first reads unprocessed by block 1, the second queued" \
  '["unprocessed@1","queued"]' "$(m23_arm "$A" afterImport.source.receipts)"
assert_eq "$A: the restored runtime reads both as queued — no block of its own has seen either" \
  '["queued","queued"]' "$(m23_arm "$A" afterImport.restored.receipts)"
assert_eq "$A: the first block after the import takes the first" "[\"$FIRST\"]" \
  "$(m23_arm "$A" nextBlocks.0.restored.txHashes)"
assert_eq "$A: …and the one after it the second, at one transaction per block" "[\"$SECOND\"]" \
  "$(m23_arm "$A" nextBlocks.1.restored.txHashes)"
assert_eq "$A: after which both are processed on the restored runtime" '["processed@2","processed@3"]' \
  "$(m23_arm "$A" nextBlocks.1.restored.receipts)"

# (d) TWO MESSAGES INJECTED AFTER THE LAST SEAL.
A=snapshotPendingMessages
live_arm "$A" 1
PENDING="[\"0x$(printf '%064x' $((0x7a11)))\",\"0x$(printf '%064x' $((0x7a12)))\"]"
assert_eq "$A: the snapshot carries the two unsealed messages, in injection order" "$PENDING" \
  "$(m23_arm "$A" snapshot.pendingL1ToL2Messages)"
assert_eq "$A: the restored runtime holds them pending" "$PENDING" \
  "$(m23_arm "$A" afterImport.restored.pendingL1ToL2Messages)"
assert_eq "$A: the next block appends them, in that order" "$PENDING" \
  "$(m23_arm "$A" nextBlocks.0.restored.l1ToL2Messages)"
assert_eq "$A: the sealed transaction is processed on both" '["processed@1"]' \
  "$(m23_arm "$A" afterImport.restored.receipts)"

# ---------------------------------------------------------------------------
# PART 6 — the import's refusals, run
# ---------------------------------------------------------------------------
echo "== an import refuses version 1, and refuses before it changes anything"

# A runtime over stub dependencies: every refusal below is reached before any of them is touched,
# and the decoders throw, so a refusal that came after a decode would read DECODED instead.
#
# THE BASE SNAPSHOT IS A FRESH RUNTIME'S OWN EXPORT, so it carries the target's protocol version and
# block-production rules and every case below differs from an accepted one in the one field it
# names. Lines are picked by label.
REFUSALS="$(cd "$ORCH_DIR" && node --input-type=module -e '
import { AvmRuntime } from "./src/avm_runtime.ts";
const fresh = (production = {}) => AvmRuntime.create(
  { merkleDb: {}, contractsDb: {}, makeProcessor: () => ({}), simulator: {}, publicDataTree: {} },
  { production, disclosureSink: () => {} },
);
const decoders = [
  async () => { throw new Error("DECODED"); },
  async () => { throw new Error("DECODED"); },
  () => { throw new Error("DECODED"); },
];
const base = fresh().exportSnapshot();
const v2 = extra => ({ ...base, ...extra });
const block = (number, txs) => ({
  number, timestamp: String(number), empty: txs.length === 0, txs, l1ToL2Messages: [],
  archiveAfter: { root: "0x00", nextAvailableLeafIndex: number + 1 },
});
const fund = beforeBlock => ({ kind: "fund", beforeBlock, feePayer: "0x1", amount: "0x1" });
const outcome = async (label, snapshot, target = fresh()) => {
  let result;
  try { await target.importSnapshot(snapshot, ...decoders); result = "ACCEPTED"; }
  catch (e) { result = "REFUSED: " + String(e.message).split("\n")[0]; }
  const after = target.exportSnapshot();
  return label + " " + result + " | left at block " + target.blockNumber + ", " + after.inputs.length
    + " input(s), " + after.queued.length + " queued";
};
console.log(await outcome("V1", { format: "avm-runtime-replay-log", version: 1, blocks: [], funding: [] }));
console.log(await outcome("V2", v2({})));
console.log(await outcome("LATE", v2({ inputs: [fund(2)] })));
console.log(await outcome("UNDECODABLE", v2({ inputs: [{ kind: "register", beforeBlock: 1, contractClass: null, instance: null }] })));
// The lower bound on the tags: call order means they never decrease, and none precedes block 1.
console.log(await outcome("DECREASING", v2({ blocks: [block(1, [])], inputs: [fund(2), fund(1)] })));
console.log(await outcome("TAG0", v2({ blocks: [block(1, [])], inputs: [fund(0)] })));
// THE TARGET MUST BE FRESH in all three ways, each alone. A stand-in transaction (a submission
// reads only its hash, an export only its bytes), a leaf the chain only queues, and a registration
// of nothing, which records an input and touches no dependency.
const queuedTarget = fresh();
await queuedTarget.submitExternal({ getTxHash: () => "0x01", toBuffer: () => Buffer.from([1]) });
console.log(await outcome("QUEUED-TARGET", v2({}), queuedTarget));
const messageTarget = fresh();
messageTarget.injectL1ToL2Message("0x02");
console.log(await outcome("MESSAGE-TARGET", v2({}), messageTarget));
const inputTarget = fresh();
await inputTarget.registerContract(null, null);
console.log(await outcome("INPUT-TARGET", v2({}), inputTarget));
// THE SAME RULES OR NO REPLAY: each block-production field, and the protocol version, alone.
const rules = { ...base.config };
console.log(await outcome("AUTOMINE", v2({}), fresh({ automine: true })));
console.log(await outcome("MAXTXS", v2({ config: { ...rules, maxTxsPerBlock: 1 } })));
console.log(await outcome("EMPTY", v2({ config: { ...rules, produceEmptyBlocks: !rules.produceEmptyBlocks } })));
console.log(await outcome("SPACING", v2({ config: { ...rules, minBlockSpacingSeconds: rules.minBlockSpacingSeconds + 1 } })));
console.log(await outcome("PROTOCOL", v2({ protocolVersion: base.protocolVersion + "-other" })));
// AN AUTOMINE TARGET with matching rules: a snapshot that submits nothing is taken (the control),
// one with a queued or a sealed transaction is refused, because each resubmission would seal.
const automine = { ...rules, automine: true };
console.log(await outcome("AUTOMINE-EMPTY", v2({ config: automine }), fresh({ automine: true })));
console.log(await outcome("AUTOMINE-QUEUED", v2({ config: automine, queued: ["00"] }), fresh({ automine: true })));
console.log(await outcome("AUTOMINE-SEALED", v2({ config: automine, blocks: [block(1, ["00"])] }), fresh({ automine: true })));
' 2>&1)"
refused() { printf '%s\n' "$REFUSALS" | sed -n "/^$1 /p" | head -1; }
# Every refusal must also leave the target as it was: still at block 0 with nothing applied.
UNTOUCHED=" | left at block 0, 0 input(s), 0 queued"
assert_prefix "a version 1 snapshot is refused, by name" \
  "V1 REFUSED: unrecognised chain snapshot: avm-runtime-replay-log v1" "$(refused V1)"
# THE CONTROL: the same runtime takes an empty version 2 snapshot, so the refusal is about version 1,
# and every case below is this snapshot with one thing changed.
assert_eq "…while an empty version 2 snapshot is accepted" "V2 ACCEPTED$UNTOUCHED" "$(refused V2)"
assert_prefix "an input tagged after the block after the last is refused before anything is applied" \
  "LATE REFUSED: chain snapshot input 0 (fund) is tagged before block 2;" "$(refused LATE)"
assert_prefix "a registration with no contract decoders to read it is refused the same way" \
  "UNDECODABLE REFUSED: chain snapshot input 0 registers a contract, and no contract decoders were given" \
  "$(refused UNDECODABLE)"

echo "== an import refuses input tags that run backwards, and a tag before block 1"
assert_prefix "an input tagged before an earlier block than the input ahead of it is refused" \
  "DECREASING REFUSED: chain snapshot input 1 (fund) is tagged before block 1; inputs are in call order, so their tags run from 2" \
  "$(refused DECREASING)"
assert_contains "…before anything is applied" "$UNTOUCHED" "$(refused DECREASING)"
assert_prefix "an input tagged before block 0 is refused" \
  "TAG0 REFUSED: chain snapshot input 0 (fund) is tagged before block 0; inputs are in call order, so their tags run from 1" \
  "$(refused TAG0)"

echo "== an import refuses a target that is not fresh, whatever it holds"
assert_prefix "a target with a queued transaction is refused" \
  "QUEUED-TARGET REFUSED: importSnapshot needs a fresh runtime; this one has 1 queued transaction(s), 0 pending message(s) and 0 facade-side input(s)" \
  "$(refused QUEUED-TARGET)"
assert_prefix "a target with a pending L1-to-L2 message is refused" \
  "MESSAGE-TARGET REFUSED: importSnapshot needs a fresh runtime; this one has 0 queued transaction(s), 1 pending message(s) and 0 facade-side input(s)" \
  "$(refused MESSAGE-TARGET)"
assert_prefix "a target with a recorded facade-side input is refused" \
  "INPUT-TARGET REFUSED: importSnapshot needs a fresh runtime; this one has 0 queued transaction(s), 0 pending message(s) and 1 facade-side input(s)" \
  "$(refused INPUT-TARGET)"

echo "== an import refuses a snapshot made under other block-production rules, naming the rule"
assert_prefix "a snapshot made without automine is refused by an automine target" \
  "AUTOMINE REFUSED: chain snapshot was exported with automine false; this runtime has automine true" \
  "$(refused AUTOMINE)"
assert_contains "…before anything is applied" "$UNTOUCHED" "$(refused AUTOMINE)"
assert_prefix "a snapshot made at another maxTxsPerBlock is refused" \
  "MAXTXS REFUSED: chain snapshot was exported with maxTxsPerBlock 1; this runtime has maxTxsPerBlock 64" \
  "$(refused MAXTXS)"
assert_prefix "a snapshot made under the other produceEmptyBlocks is refused" \
  "EMPTY REFUSED: chain snapshot was exported with produceEmptyBlocks false; this runtime has produceEmptyBlocks true" \
  "$(refused EMPTY)"
assert_prefix "a snapshot made at another block spacing is refused" \
  "SPACING REFUSED: chain snapshot was exported with minBlockSpacingSeconds 2; this runtime has minBlockSpacingSeconds 1" \
  "$(refused SPACING)"
assert_prefix "a snapshot made under another protocol version is refused" \
  "PROTOCOL REFUSED: chain snapshot was exported under protocol version" "$(refused PROTOCOL)"
echo "== an automine target takes no snapshot with a transaction in it"
assert_eq "an automine snapshot that submits nothing is taken by an automine target (the control)" \
  "AUTOMINE-EMPTY ACCEPTED$UNTOUCHED" "$(refused AUTOMINE-EMPTY)"
assert_eq "one with a queued transaction is refused before anything is applied" \
  "AUTOMINE-QUEUED REFUSED: importSnapshot cannot replay transactions into an automine runtime: every resubmission would seal a block of its own, and the queued transactions would be executed rather than re-queued$UNTOUCHED" \
  "$(refused AUTOMINE-QUEUED)"
assert_prefix "…and so is one with a sealed transaction" \
  "AUTOMINE-SEALED REFUSED: importSnapshot cannot replay transactions into an automine runtime" \
  "$(refused AUTOMINE-SEALED)"

echo "== every entry is decoded before the first is applied, and a recorded class decodes"

# The same stub runtime, now with upstream's own decoders. Each snapshot below has a block AHEAD of
# its bad entry, and a replay that reached that block would rebuild it over the stubs and fail on
# them with a message of its own. So a refusal in the entry's own words, from a runtime still at
# block 0 with no input recorded, was made before anything was applied.
#
# NOTHING HERE MAY HASH, even on an import that applies too early. This harness puts bb.js on its
# WASM backend, which hashes in a worker thread; the worker inherits this script's --input-type flag
# and takes the process down. Funding derives a slot by hashing, so the input ahead of the bad block
# is a registration. Lines are picked by label, so a case that did crash leaves the others readable.
DECODES="$(cd "$ORCH_DIR" && node --input-type=module -e '
import { AvmRuntime } from "./src/avm_runtime.ts";
import { Fr } from "@aztec/foundation/curves/bn254";
import { jsonParseWithSchema, jsonStringify } from "@aztec/foundation/json-rpc";
import { AztecAddress } from "@aztec/stdlib/aztec-address";
import { ContractClassPublicSchema, ContractInstanceWithAddressSchema } from "@aztec/stdlib/contract";
import { Tx } from "@aztec/stdlib/tx";
const stubs = { merkleDb: {}, contractsDb: {}, makeProcessor: () => ({}), simulator: {}, publicDataTree: {} };
const decoders = [
  async b => Tx.fromBuffer(b),
  async s => AztecAddress.fromString(s),
  s => Fr.fromString(s),
  { contractClass: s => jsonParseWithSchema(s, ContractClassPublicSchema),
    instance: s => jsonParseWithSchema(s, ContractInstanceWithAddressSchema) },
];
// The export of a fresh runtime over the same stubs, so the rules and the protocol version match.
const v2 = extra => ({ ...AvmRuntime.create(stubs, { disclosureSink: () => {} }).exportSnapshot(), ...extra });
const block = (number, txs) => ({
  number, timestamp: String(number), empty: txs.length === 0, txs, l1ToL2Messages: [],
  archiveAfter: { root: new Fr(0n).toString(), nextAvailableLeafIndex: number + 1 },
});
const outcome = async (label, snapshot) => {
  const runtime = AvmRuntime.create(stubs, { disclosureSink: () => {} });
  let result = "ACCEPTED";
  try { await runtime.importSnapshot(snapshot, ...decoders); }
  catch (e) { result = "REFUSED: " + String(e.message).split("\n")[0]; }
  return label + " at block " + runtime.blockNumber + ", " + runtime.exportSnapshot().inputs.length
    + " input(s): " + result;
};
const cls = bytecode => ({
  id: new Fr(1n), privateFunctionsRoot: new Fr(2n), version: 1, artifactHash: new Fr(3n), packedBytecode: bytecode,
});
const register = (beforeBlock, bytecode) =>
  ({ kind: "register", beforeBlock, contractClass: jsonStringify(cls(bytecode)), instance: null });
console.log(await outcome("KIND", v2({ blocks: [block(1, [])], inputs: [{ kind: "mint", beforeBlock: 2 }] })));
// The class payload as upstream encodes a plain Uint8Array bytecode: an object keyed by index.
console.log(await outcome("CLASS", v2({ blocks: [block(1, [])], inputs: [register(2, new Uint8Array([1, 2, 3]))] })));
console.log(await outcome("TX", v2({ blocks: [block(1, ["00"])], inputs: [register(1, Buffer.from([1, 2, 3]))] })));
// WHAT IS RECORDED: a registration given each shape of bytecode, read back by the decoder.
const recorded = async bytecode => {
  const runtime = AvmRuntime.create(
    { ...stubs, contractsDb: { registerClass: async () => true, registerInstance: () => true } },
    { disclosureSink: () => {} },
  );
  await runtime.registerContract(cls(bytecode), null);
  try {
    const back = jsonParseWithSchema(runtime.exportSnapshot().inputs[0].contractClass, ContractClassPublicSchema);
    return Buffer.from(back.packedBytecode).toString("hex");
  } catch (e) { return "UNDECODABLE: " + String(e.message).split("\n")[0]; }
};
console.log("RECORD Buffer " + await recorded(Buffer.from([1, 2, 3])));
console.log("RECORD Uint8Array " + await recorded(new Uint8Array([1, 2, 3])));
' 2>&1)"
decoded() { printf '%s\n' "$DECODES" | sed -n "/^$1 /p" | head -1; }
assert_prefix "an input of a kind no snapshot records is refused, before the block ahead of it" \
  "KIND at block 0, 0 input(s): REFUSED: chain snapshot input 0 is of kind \"mint\";" "$(decoded KIND)"
assert_prefix "a registration whose class does not decode is refused, before the block ahead of it" \
  "CLASS at block 0, 0 input(s): REFUSED: chain snapshot input 0 (register) does not decode:" "$(decoded CLASS)"
assert_prefix "a block whose transaction does not decode is refused, before the registration ahead of it" \
  "TX at block 0, 0 input(s): REFUSED: chain snapshot block 1 does not decode:" "$(decoded TX)"
# THE CONTROL: a Buffer bytecode always encoded as base64, so this line passes either way.
assert_eq "a registration given a Buffer bytecode records a class the decoder reads back" \
  "RECORD Buffer 010203" "$(decoded 'RECORD Buffer')"
assert_eq "…and so does one given a plain Uint8Array, a raw artifact's bytecode" \
  "RECORD Uint8Array 010203" "$(decoded 'RECORD Uint8Array')"

m23_finish
