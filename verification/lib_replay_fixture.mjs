// lib_replay_fixture.mjs — run the real replay driver offline over a captured fixture, over an
// edited copy of one, or from a mutant copy of the replay. Shared by the checks that hold the
// replay's decisions against live-captured recordings.
//
// THE DRIVER IS THE REAL ONE (replay/tools/replay_settled_transaction.mjs --fixture), run as a
// child process, so a check sees exactly what an operator sees: the report on stdout, the rounds
// and any refusal on stderr, the exit status.
//
// AN EDITED FIXTURE IS A COPY, never the committed file, written under $TMPDIR and removed by the
// caller's cleanup. Each edit is a named function over the parsed JSON, so a check states what it
// changed in the node's answers.
//
// A MUTANT is a copy of replay/src and replay/tools placed under replay/ (so imports and
// node_modules resolve exactly as for the real files) with named one-line replacements applied.
// A replacement whose text is not found exactly once throws: a mutation that mutates nothing would
// make every arm run against it pass vacuously.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Run the driver over `fixturePath`. Returns { status, report (or null), stderr, refusal }. */
export function replayFixture(root, { tool, fixturePath, modulePath, extraArgs = [], rawArgs }) {
  // `rawArgs` replaces the fixture arguments entirely, for an arm that must run WITHOUT --fixture.
  const args = rawArgs ?? ['--fixture', fixturePath, ...extraArgs];
  const r = spawnSync(process.execPath,
    [tool ?? join(root, 'replay/tools/replay_settled_transaction.mjs'), ...args, '--module', modulePath, '--json'],
    { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, env: { ...process.env, BB_BINARY_PATH: '' } });
  let report = null;
  try { report = JSON.parse(r.stdout); } catch { /* a refusal prints no report */ }
  const stderr = r.stderr ?? '';
  // The refusal is the error class the driver dies with, by name, at the start of a line.
  const refusal = (stderr.match(/^([A-Z][A-Za-z0-9]+):/m) ?? [])[1] ?? null;
  const reason = (stderr.match(/reason: '([a-z-]+)'/) ?? [])[1] ?? null;
  return { status: r.status, report, stderr, refusal, reason };
}

/** A scratch directory under $TMPDIR, and its removal. */
export function scratch(prefix) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Write an edited copy of a fixture: `edit(json)` mutates the parsed fixture in place. */
export function editedFixture(srcPath, dstPath, edit) {
  const json = JSON.parse(readFileSync(srcPath, 'utf8'));
  edit(json);
  writeFileSync(dstPath, JSON.stringify(json));
  return dstPath;
}

/**
 * A mutant copy of the replay. `replacements` is [{ file: 'src/x.ts' | 'tools/y.ts', from, to }].
 * Returns { tool, cleanup }.
 */
export function makeMutant(root, replacements, tag = 'mutant') {
  const src = join(root, `replay/.${tag}-src`);
  const tools = join(root, `replay/.${tag}-tools`);
  rmSync(src, { recursive: true, force: true });
  rmSync(tools, { recursive: true, force: true });
  cpSync(join(root, 'replay/src'), src, { recursive: true });
  cpSync(join(root, 'replay/tools'), tools, { recursive: true });
  const cleanup = () => {
    rmSync(src, { recursive: true, force: true });
    rmSync(tools, { recursive: true, force: true });
  };
  try {
    for (const { file, from, to } of replacements) {
      const p = join(file.startsWith('src/') ? src : tools, file.replace(/^(src|tools)\//, ''));
      const text = readFileSync(p, 'utf8');
      if (text.split(from).length !== 2) throw new Error(`mutation text not found exactly once in ${file}: ${from.slice(0, 60)}`);
      writeFileSync(p, text.replace(from, to));
    }
    for (const f of readdirSync(tools)) {
      if (!/\.(mjs|ts)$/.test(f)) continue;
      const p = join(tools, f);
      writeFileSync(p, readFileSync(p, 'utf8').replaceAll("'../src/", `'../.${tag}-src/`));
    }
  } catch (e) {
    cleanup();
    throw e;
  }
  return { tool: join(tools, 'replay_settled_transaction.mjs'), cleanup };
}

/** A tiny assertion counter with the repo's ok/FAIL transcript shape. */
export function counter() {
  let passed = 0;
  let failed = 0;
  return {
    check(ok, what, detail = '') {
      if (ok) { passed += 1; console.log(`  ok   ${what}`); } else { failed += 1; console.log(`  FAIL ${what}${detail ? `  [${detail}]` : ''}`); }
      return ok;
    },
    get passed() { return passed; },
    get failed() { return failed; },
  };
}
