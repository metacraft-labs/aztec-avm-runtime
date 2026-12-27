// l7_reactor_r1r2: L7's R1 and R2 at the REACTOR level, natively, and the inputs for the same
// checks on avm.wasm.
//
// Built only by verification/build_l7_reactor_r1r2.sh, into the prepared publish tree (the
// published avm.wasm's own sources), beside the reactor it drives. It is not part of any pinned
// patch: the reactor's source is #included so this file calls the SAME exported functions a host
// calls on avm.wasm (avm_contract_db_*, avm_merkle_db_*, avm_simulate, avm_l1_to_l2_message_reads)
// and reads the result buffer directly (avm_result_ptr() is a uint32_t, a whole pointer only on
// wasm32).
//
// THE PROGRAM, hand-assembled with upstream's own InstructionBuilder:
//   SET_FF  [0] <- h              (the message hash the program asks about)
//   SET_64  [1] <- i              (the leaf index)
//   L1TOL2MSGEXISTS [0], [1] -> [2]
//   SET_32  [3] <- 1 ; RETURN size [3], data [2]
// deployed and hinted by upstream's PublicTxSimulationTester, whose transaction, globals and
// protocol contracts become the reactor's AvmFastSimulationInputs, exactly as M12's
// `reactorinputs` mode does for the corpus programs.
//
// THE CHECKS (L7's table):
//   R1  seed (i, h) through avm_merkle_db_seed_l1_to_l2_message; the program asks (h, i):
//       it does not revert, and avm_l1_to_l2_message_reads holds exactly one record (i, h, true).
//   R2  the same seed; the program asks (h', i) with h' != h: one record (i, h', false).
//   control  without the seed, the program asking (h, i) records (i, h, false): R1's true is the
//       seed's doing.
//
// Usage: l7_reactor_r1r2 <out-inputs.txt>
//   Runs the checks natively (exit 1 on any failure) and writes every blob a host needs to run the
//   same three cases on avm.wasm, as `key hex` lines, for verification/test_l7_reactor_r1r2.mjs.
#include "avm_reactor.cpp"

#include <cstdio>
#include <fstream>
#include <iostream>
#include <string>
#include <vector>

#include "barretenberg/vm2/testing/bytecode_builder.hpp"
#include "barretenberg/vm2/testing/instruction_builder.hpp"
#include "barretenberg/vm2/testing/public_tx_simulation_tester.hpp"

namespace l7r {

using bb::avm2::simulation::Instruction;
using bb::avm2::testing::BytecodeBuilder;
using bb::avm2::testing::InstructionBuilder;
using bb::avm2::testing::PublicTxSimulationTester;
using bb::avm2::testing::TestEnqueuedCall;

// Far above the tree's size in a fresh resident DB and far below its capacity (2^36).
constexpr uint64_t LEAF = 1u << 20;
const FF H = FF(0x1234567u);
const FF H_OTHER = FF(0x7654321u);

std::vector<uint8_t> program(const FF& h, uint64_t leaf)
{
    BytecodeBuilder b;
    b.add(InstructionBuilder(WireOpCode::SET_FF).operand(uint16_t(0)).operand(MemoryTag::FF).operand(h).build());
    b.add(InstructionBuilder(WireOpCode::SET_64).operand(uint16_t(1)).operand(MemoryTag::U64).operand(leaf).build());
    b.add(InstructionBuilder(WireOpCode::L1TOL2MSGEXISTS).operand(uint16_t(0)).operand(uint16_t(1)).operand(uint16_t(2)).build());
    b.add(InstructionBuilder(WireOpCode::SET_32).operand(uint16_t(3)).operand(MemoryTag::U32).operand(uint32_t(1)).build());
    b.add(InstructionBuilder(WireOpCode::RETURN).operand(uint16_t(3)).operand(uint16_t(2)).build());
    return b.build();
}

std::string hex_of(const msgpack::sbuffer& buf)
{
    static const char* D = "0123456789abcdef";
    std::string out;
    for (size_t k = 0; k < buf.size(); ++k) {
        const auto c = static_cast<uint8_t>(buf.data()[k]);
        out += D[(c >> 4) & 0xF];
        out += D[c & 0xF];
    }
    return out;
}

template <typename T> std::vector<uint8_t> pack(const T& v)
{
    msgpack::sbuffer buf;
    msgpack::pack(buf, v);
    return std::vector<uint8_t>(buf.data(), buf.data() + buf.size());
}

struct Case {
    std::string name;
    FF asked;     // the hash the program asks about
    bool seeded;  // whether (LEAF, H) is seeded first
    bool want_exists;
};

struct Blobs {
    std::vector<uint8_t> klass, instance, nullifier, publicdata, fast, seed;
};

Blobs blobs_for(const Case& c)
{
    PublicTxSimulationTester tester;
    const auto contract = tester.deploy_contract(program(c.asked, LEAF));
    const auto after_deploy = tester.merkle_db().get_tree_roots();
    const index_t nullifier_index = static_cast<index_t>(after_deploy.nullifier_tree.next_available_leaf_index) - 1;
    const auto deployment_nullifier = tester.merkle_db().get_leaf_preimage_nullifier_tree(nullifier_index).leaf;
    auto cfg = PublicTxSimulationTester::default_config();
    cfg.collect_hints = true;
    const auto hinted = tester.simulate_tx({ TestEnqueuedCall{ .contract_address = contract.address } }, cfg);
    if (!hinted.hints.has_value()) {
        std::cerr << "l7_reactor_r1r2: no hints for " << c.name << "\n";
        std::exit(2);
    }
    const auto after_fund = tester.merkle_db().get_tree_roots();
    const index_t pd_index = static_cast<index_t>(after_fund.public_data_tree.next_available_leaf_index) - 1;
    const auto fee_juice_leaf = tester.merkle_db().get_leaf_preimage_public_data_tree(pd_index).leaf;
    AvmFastSimulationInputs fast{
        .ws_revision = {},
        .config = PublicTxSimulationTester::default_config(),
        .tx = hinted.hints->tx,
        .global_variables = hinted.hints->global_variables,
        .protocol_contracts = hinted.hints->protocol_contracts,
    };
    return Blobs{ pack(contract.contract_class), pack(std::make_tuple(contract.address, contract.instance)),
                  pack(deployment_nullifier), pack(fee_juice_leaf), pack(fast),
                  pack(std::make_tuple(LEAF, H)) };
}

int status_of(int32_t rc, const char* what)
{
    if (rc != 0) std::cerr << "  " << what << " -> status " << rc << "\n";
    return rc;
}

// Drive the reactor's exports exactly as a host does. Returns the reads, and the revert code.
std::vector<L1ToL2MessageRead> run(const Blobs& b, bool seeded, int& revert_code)
{
    const uint32_t cdb = avm_contract_db_create();
    const uint32_t mdb = avm_merkle_db_create();
    status_of(avm_contract_db_register_class(cdb, b.klass.data(), uint32_t(b.klass.size())), "register_class");
    status_of(avm_contract_db_register_instance(cdb, b.instance.data(), uint32_t(b.instance.size())), "register_instance");
    status_of(avm_merkle_db_insert_indexed_leaves_nullifier_tree(mdb, b.nullifier.data(), uint32_t(b.nullifier.size())), "nullifier");
    status_of(avm_merkle_db_insert_indexed_leaves_public_data_tree(mdb, b.publicdata.data(), uint32_t(b.publicdata.size())), "publicdata");
    if (seeded) {
        status_of(avm_merkle_db_seed_l1_to_l2_message(mdb, b.seed.data(), uint32_t(b.seed.size())), "seed");
    }
    revert_code = -1;
    if (status_of(avm_simulate(b.fast.data(), uint32_t(b.fast.size()), cdb, mdb), "simulate") == 0) {
        TxSimulationResult result;
        msgpack::unpack(reinterpret_cast<const char*>(g_result.data()), g_result.size()).get().convert(result);
        revert_code = static_cast<int>(result.revert_code);
    }
    status_of(avm_l1_to_l2_message_reads(), "l1_to_l2_message_reads");
    // The export's own answer, decoded, is what a host sees; the global is what it was built from.
    const auto decoded = msgpack::unpack(reinterpret_cast<const char*>(g_result.data()), g_result.size());
    std::vector<L1ToL2MessageRead> reads;
    decoded.get().convert(reads);
    avm_contract_db_destroy(cdb);
    avm_merkle_db_destroy(mdb);
    return reads;
}

} // namespace l7r

int main(int argc, char** argv)
{
    using namespace l7r;
    if (argc != 2) {
        std::cerr << "usage: l7_reactor_r1r2 <out-inputs.txt>\n";
        return 2;
    }
    std::ofstream out(argv[1]);
    const std::vector<Case> cases = {
        { "R1", H, true, true },
        { "R2", H_OTHER, true, false },
        { "control", H, false, false },
    };
    int failed = 0;
    out << "leaf " << LEAF << "\n";
    for (const auto& c : cases) {
        const Blobs b = blobs_for(c);
        int revert = -1;
        const auto reads = run(b, c.seeded, revert);
        const bool one = reads.size() == 1;
        const bool ok = revert == 0 && one && reads[0].leaf_index == LEAF && reads[0].msg_hash == c.asked &&
                        reads[0].exists == c.want_exists;
        std::cout << (ok ? "  ok   " : "  FAIL ") << c.name << ": revert " << revert << ", " << reads.size()
                  << " record(s)";
        if (one) {
            std::cout << " (" << reads[0].leaf_index << ", " << reads[0].msg_hash << ", "
                      << (reads[0].exists ? "true" : "false") << ")";
        }
        std::cout << "; want (" << LEAF << ", " << c.asked << ", " << (c.want_exists ? "true" : "false") << ")\n";
        failed += ok ? 0 : 1;
        const auto line = [&](const std::string& key, const std::vector<uint8_t>& v) {
            msgpack::sbuffer s;
            s.write(reinterpret_cast<const char*>(v.data()), v.size());
            out << c.name << "." << key << " " << hex_of(s) << "\n";
        };
        line("class", b.klass);
        line("instance", b.instance);
        line("nullifier", b.nullifier);
        line("publicdata", b.publicdata);
        line("fast", b.fast);
        line("seed", b.seed);
        out << c.name << ".seeded " << (c.seeded ? 1 : 0) << "\n";
        out << c.name << ".asked " << c.asked << "\n";
        out << c.name << ".exists " << (c.want_exists ? 1 : 0) << "\n";
    }
    std::cout << "l7_reactor_r1r2: " << cases.size() << " case(s), " << failed << " failure(s)\n";
    return failed == 0 ? 0 : 1;
}
