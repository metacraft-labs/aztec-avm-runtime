#!/usr/bin/env node
// verify_source_display_commit_label_is_unread — nothing in this repository reads the `commit` field
// of `SOURCE_DISPLAY_DERIVED_FROM` (replay/src/source_display_releases.ts), or fetches by it (SEC-962).
//
// WHY. That constant names the explorer file the vendored source-display list was copied from. Its
// `sha256` is what the agreement check compares (replay/tools/source_display_agreement.mjs, and T17
// in verification/verify_aztec_debug_info_binding.mjs). Its `commit` is a provenance label for a
// reviewer: nothing resolves it, checks it out or fetches it, and no verdict depends on it. This
// check keeps it that way, so that a reader of the label (a `git fetch` of that commit, a URL built
// from it, a comparison keyed on it) cannot be added without this check going red and the change
// being reviewed as a change to what the label means.
//
// WHAT IT SCANS. Every file `git ls-files` lists under the repository root, read as text; a file
// with a NUL byte in its first 8 KiB is counted as binary and skipped. Two things are excluded:
// this file, and the ONE line of the definition that states the `commit` value. That line is found
// inside the constant's `Object.freeze({ ... })` block; if it cannot be found, the check fails
// rather than scanning without its exclusion. Every other line of the definition file is scanned.
//
// WHAT COUNTS AS A READ. The constant, and `derivedFrom`, the name it is passed on under (T17 builds
// `derivedFrom: { ...SOURCE_DISPLAY_DERIVED_FROM }` and the agreement check reads that object):
//   * member access: `X.commit`, `X?.commit`, `X['commit']`, `X?.["commit"]` (any quote, any
//     whitespace, across lines);
//   * destructuring: `{ ..., commit, ... } = <expression naming X>`, where the expression may
//     start on a later line (at most 240 characters after the `=`, up to the next `;`);
//   * a property pattern `X: { ..., commit, ... }` ANYWHERE, with or without a following `=`, so a
//     parameter such as `function f({ derivedFrom: { sha256, commit } })` counts, on one line or
//     several. This also reports an object LITERAL that gives `derivedFrom` a `commit` key: a new
//     place that handles the label is reviewed the same way as a new reader;
//   * a fetch by it: a `fetch(`, `git fetch` or `'fetch'` argument statement, or a line carrying a
//     URL, that contains the commit value itself (its first 8 hex digits are enough).
// X is matched as a whole identifier, so `vendored.derivedFrom.commit`, `v?.derivedFrom['commit']`
// and `sourceDisplay.SOURCE_DISPLAY_DERIVED_FROM.commit` all count. Comments count too: a comment
// that spells such a read is reported, and is rephrased rather than excluded.
//
// WHAT IT DOES NOT SEE. This is a STATIC TEXT SCAN. Dynamic or computed property access is out of
// its scope: `X[key]` with `key` computed, `Object.values(X)`, `Object.entries(X)`,
// `JSON.stringify(X)`, a spread into an object read later under another name, reflection, an
// alias other than the two names above, and a destructuring pattern whose braces hold another
// brace pair before `commit` (the patterns read one level of braces). It also does not see untracked files, nor code outside this
// repository. A finding it reports is a textual match, not a proof of execution.
//
// ANTI-VACUITY. It prints how many files it scanned and fails if that is zero, or if the definition
// line it excludes was not found.
//
// MODES
//   node verification/verify_source_display_commit_label_is_unread.mjs            the working tree
//   node verification/verify_source_display_commit_label_is_unread.mjs --mutate   the working tree,
//       then the controls: a scratch git tree holding copies of the definition, its re-export and
//       both readers must pass unchanged (positive control), and must go red for each injected
//       reader (negative controls); an empty tree must fail as vacuous. The scratch tree is made
//       under $TMPDIR and removed; the working tree is never modified.
//   --root <dir>   scan the git tree at <dir> instead (what the controls run).
//
// Exit 0: no read found. 1: a read found, or a control did not behave. 2: the scan could not run.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const NAME = 'verify_source_display_commit_label_is_unread';
const SELF = 'verification/verify_source_display_commit_label_is_unread.mjs';
const DEFINITION = 'replay/src/source_display_releases.ts';
const CONSTANT = 'SOURCE_DISPLAY_DERIVED_FROM';
const ALIASES = [CONSTANT, 'derivedFrom'];
const FIELD = 'commit';

const here = dirname(fileURLToPath(import.meta.url));

/** Line number (1-based) of character offset `i` in `text`. */
function lineOf(text, i) {
  let n = 1;
  for (let k = 0; k < i; k++) if (text.charCodeAt(k) === 10) n++;
  return n;
}

/**
 * The definition's `commit:` line and value, found inside the constant's frozen object literal.
 * Returns `{ line, value }` or `null` (the caller fails closed on `null`).
 */
function findDefinition(text) {
  const open = new RegExp(`\\bexport\\s+const\\s+${CONSTANT}\\s*=\\s*Object\\.freeze\\(\\{`).exec(text);
  if (!open) return null;
  const end = text.indexOf('});', open.index);
  if (end < 0) return null;
  const block = text.slice(open.index, end);
  const m = /^[ \t]*commit:[ \t]*'([0-9a-f]{40})',[ \t]*$/m.exec(block);
  if (!m) return null;
  return { line: lineOf(text, open.index + m.index), value: m[1] };
}

/** Each pattern: a label and a global regex over the whole file text. */
function readPatterns() {
  const id = `(?<![A-Za-z0-9_$])(?:${ALIASES.join('|')})(?![A-Za-z0-9_$])`;
  const q = `(?:'${FIELD}'|"${FIELD}"|\`${FIELD}\`)`;
  return [
    ['member read', new RegExp(`${id}\\s*(?:\\?\\.|\\.)\\s*${FIELD}(?![A-Za-z0-9_$])`, 'g')],
    ['computed read', new RegExp(`${id}\\s*(?:\\?\\.)?\\s*\\[\\s*${q}\\s*\\]`, 'g')],
    // The source may begin on a later line: `const { commit } =\n  SOURCE_DISPLAY_DERIVED_FROM;`.
    ['destructuring', new RegExp(`\\{[^{}]*(?<![A-Za-z0-9_$.])${FIELD}(?![A-Za-z0-9_$])[^{}]*\\}\\s*=(?![=>])[^;]{0,240}?${id}`, 'g')],
    // `X: { ...commit... }` with no `=` required: a parameter pattern, a nested destructuring, or a
    // literal giving X a commit key.
    ['property pattern', new RegExp(`${id}\\s*:\\s*\\{[^{}]*(?<![A-Za-z0-9_$.])${FIELD}(?![A-Za-z0-9_$])[^{}]*\\}`, 'g')],
  ];
}

/** Statement spans that fetch: from each fetch token to the next `;`, at most 600 characters. */
const FETCH_TOKEN = /\bfetch\s*\(|\bgit\s+fetch\b|['"`]fetch['"`]/g;
const URL_LINE = /https?:\/\/|github\.com|githubusercontent|codeload\./;

/** Scan one file's text. `skipLine` (1-based, or 0) is blanked first. Returns findings. */
export function scanText(path, text, { skipLine = 0, commit } = {}) {
  let t = text;
  if (skipLine > 0) {
    const lines = t.split('\n');
    lines[skipLine - 1] = ' '.repeat(lines[skipLine - 1].length);
    t = lines.join('\n');
  }
  const found = [];
  for (const [kind, re] of readPatterns()) {
    re.lastIndex = 0;
    for (let m; (m = re.exec(t)); ) found.push({ path, line: lineOf(t, m.index), kind, text: m[0] });
  }
  if (commit) {
    const short = commit.slice(0, 8);
    FETCH_TOKEN.lastIndex = 0;
    for (let m; (m = FETCH_TOKEN.exec(t)); ) {
      const semi = t.indexOf(';', m.index);
      const span = t.slice(m.index, Math.min(semi < 0 ? t.length : semi, m.index + 600));
      if (span.includes(short)) found.push({ path, line: lineOf(t, m.index), kind: 'fetch by the commit value', text: span.split('\n')[0] });
    }
    t.split('\n').forEach((l, i) => {
      if (l.includes(short) && URL_LINE.test(l)) found.push({ path, line: i + 1, kind: 'URL carrying the commit value', text: l.trim() });
    });
  }
  return found;
}

/** Scan the git tree at `root`. Returns `{ scanned, binary, findings, definition }`. */
export function scanTree(root) {
  const out = execFileSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 1 << 28 });
  const files = out.toString('utf8').split('\0').filter(Boolean);
  let definition = null;
  let scanned = 0, binary = 0;
  const findings = [];
  // The definition first, so its commit value is known before any other file is scanned.
  if (files.includes(DEFINITION)) {
    definition = findDefinition(readFileSync(join(root, DEFINITION), 'utf8'));
  }
  for (const f of files) {
    if (f === SELF) continue;
    let buf;
    try { buf = readFileSync(join(root, f)); } catch { continue; } // deleted in the working tree
    if (buf.subarray(0, 8192).includes(0)) { binary++; continue; }
    scanned++;
    findings.push(...scanText(f, buf.toString('utf8'),
      { skipLine: f === DEFINITION && definition ? definition.line : 0, commit: definition?.value }));
  }
  return { scanned, binary, findings, definition, listed: files.length };
}

/** Run the scan at `root` and print the verdict. Returns the exit code. */
function check(root, label) {
  let r;
  try { r = scanTree(root); } catch (e) {
    console.error(`${NAME}: ${label}: the scan could not run: ${e.message}`);
    return 2;
  }
  console.log(`${NAME}: ${label}: ${r.listed} tracked files, ${r.scanned} scanned as text, ${r.binary} binary skipped`);
  let rc = 0;
  if (r.scanned === 0) {
    console.error(`${NAME}: ${label}: FAIL: zero files scanned, so this check would pass over nothing`);
    rc = 1;
  }
  if (!r.definition) {
    console.error(`${NAME}: ${label}: FAIL: the \`commit:\` line of ${CONSTANT} was not found in ${DEFINITION}; `
      + 'the exclusion it needs cannot be placed, so nothing is certified');
    rc = 1;
  } else {
    console.log(`${NAME}: ${label}: excluded ${DEFINITION}:${r.definition.line} (the definition of the label) and ${SELF}`);
  }
  for (const f of r.findings) {
    console.error(`${NAME}: ${label}: FAIL: ${f.path}:${f.line}: ${f.kind}: ${f.text.replace(/\s+/g, ' ').slice(0, 200)}`);
    rc = 1;
  }
  if (rc === 0) console.log(`${NAME}: ${label}: OK: no read of ${CONSTANT}'s \`${FIELD}\` field, and no fetch by it`);
  return rc;
}

// ---------------------------------------------------------------------------------------------
// Controls (--mutate). Each runs THIS script as a child with --root on a scratch tree, so the exit
// code and the reporting path are what is tested, not only the matcher.

const COPIED = [DEFINITION, 'replay/src/index.ts', 'replay/tools/source_display_agreement.mjs',
  'verification/verify_aztec_debug_info_binding.mjs'];
const READER = 'replay/tools/source_display_agreement.mjs';

const MUTATIONS = [
  [READER, 'direct member read', `const c = ${CONSTANT}.commit;`],
  [READER, 'optional member read', `const c = sourceDisplay.${CONSTANT}?.commit;`],
  [READER, 'computed read, single quotes', `const c = ${CONSTANT}['commit'];`],
  [READER, 'alias, optional member read', 'const c = vendored?.derivedFrom?.commit;'],
  [READER, 'alias, member read', 'const c = vendored.derivedFrom.commit;'],
  [READER, 'alias, computed read', 'const c = v.derivedFrom ["commit"];'],
  [READER, 'destructuring the constant', `const { commit } = ${CONSTANT};`],
  [READER, 'destructuring the alias, renamed, across lines', 'const {\n  sha256,\n  commit: rev,\n} = vendored.derivedFrom;'],
  [READER, 'nested destructuring', 'const { derivedFrom: { commit } } = vendored;'],
  [READER, 'parameter destructuring of the alias', 'export function f({ derivedFrom: { sha256, commit } }, e) { return commit; }'],
  [READER, 'parameter destructuring of the alias, across lines', 'export function f({\n  format,\n  derivedFrom: {\n    sha256,\n    commit,\n  },\n}, e) { return commit; }'],
  [READER, 'parameter destructuring of the constant', `export function f({ ${CONSTANT}: { commit: rev } }) { return rev; }`],
  [READER, 'destructuring with the source on the next line', `const { commit } =\n  ${CONSTANT};`],
  [READER, 'destructuring of the alias with the source on the next line', 'const {\n  commit,\n} =\n  vendored\n    .derivedFrom;'],
  [READER, 'URL built from the alias', 'const r = await fetch(`https://raw.githubusercontent.com/${d.repository}/${derivedFrom.commit}/${d.path}`);'],
  [READER, 'git fetch by the literal value', "execFileSync('git', ['fetch', 'origin', '@COMMIT@']);"],
  [READER, 'URL carrying the literal value', "const u = 'https://github.com/metacraft-labs/blocktracer/blob/@COMMIT@/tools/chain/source-display.json';"],
  ['replay/src/index.ts', 'a read in a TypeScript file', `export const LABEL = ${CONSTANT}.commit;`],
  [DEFINITION, 'a read in the definition file itself', `export const LABEL = ${CONSTANT}?.commit;`],
];

// Near misses that must NOT be reported: other identifiers, another field, and the real tree's
// `derivedFrom: { sha256 }` JSDoc and `derivedFrom: { ...SOURCE_DISPLAY_DERIVED_FROM }` spread
// (both already in the copied files; restated here so a pattern change that catches them is seen).
const NEAR_MISSES = [
  [READER, 'another identifier ending in the alias', 'const a = myderivedFrom.commit;'],
  [READER, 'another identifier starting with the alias', 'const a = derivedFromX.commit;'],
  [READER, 'another field of the alias', 'const a = derivedFrom.commitHash;'],
  [READER, 'another field of the constant', `const a = ${CONSTANT}.sha256;`],
  [READER, 'the JSDoc shape', '/** @param v `{ format, releases, derivedFrom: { sha256 } }` */'],
  [READER, 'the T17 spread', `const v = { derivedFrom: { ...sourceDisplay.${CONSTANT} } };`],
  [READER, 'a commit destructured from something else', 'const { commit } = runtimeIdentity();\nconst x = 1;'],
];

function git(root, ...args) {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

function runChild(root) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--root', root], { encoding: 'utf8' });
  return { rc: r.status, out: (r.stdout ?? '') + (r.stderr ?? '') };
}

function controls(repoRoot, commitValue) {
  const base = process.env.TMPDIR || tmpdir();
  const scratch = mkdtempSync(join(base, `${NAME}-`));
  let rc = 0;
  const bad = (m) => { console.error(`${NAME}: control: FAIL: ${m}`); rc = 1; };
  try {
    // Empty tree: a git repository with nothing tracked must fail as vacuous.
    const empty = join(scratch, 'empty');
    mkdirSync(empty);
    git(empty, 'init', '-q');
    const e = runChild(empty);
    if (e.rc === 1 && /zero files scanned/.test(e.out)) console.log(`${NAME}: control: RED as required: an empty tree fails as vacuous`);
    else bad(`an empty tree gave exit ${e.rc}: ${e.out.trim().split('\n').pop()}`);

    // The copy: the definition, its re-export and both readers, as they are in the working tree.
    const tree = join(scratch, 'tree');
    mkdirSync(tree);
    git(tree, 'init', '-q');
    for (const f of COPIED) {
      mkdirSync(join(tree, dirname(f)), { recursive: true });
      copyFileSync(join(repoRoot, f), join(tree, f));
    }
    git(tree, 'add', '--', ...COPIED);
    const clean = runChild(tree);
    if (clean.rc === 0) console.log(`${NAME}: control: GREEN as required: the unmodified copy of ${COPIED.length} files passes`);
    else bad(`the unmodified copy gave exit ${clean.rc}: ${clean.out.trim()}`);

    for (const [file, label, code0] of MUTATIONS) {
      const code = code0.replace('@COMMIT@', commitValue);
      const orig = readFileSync(join(repoRoot, file), 'utf8');
      writeFileSync(join(tree, file), `${orig}\n${code}\n`);
      const r = runChild(tree);
      const named = r.out.split('\n').find((l) => l.includes(`FAIL: ${file}:`));
      if (r.rc === 1 && named) console.log(`${NAME}: control: RED as required: ${label}: ${named.replace(`${NAME}: --root ${tree}: `, '')}`);
      else bad(`${label} injected into ${file} was not caught (exit ${r.rc})`);
      writeFileSync(join(tree, file), orig);
    }
    for (const [file, label, code] of NEAR_MISSES) {
      const orig = readFileSync(join(repoRoot, file), 'utf8');
      writeFileSync(join(tree, file), `${orig}\n${code}\n`);
      const r = runChild(tree);
      if (r.rc === 0) console.log(`${NAME}: control: GREEN as required: near miss not reported: ${label}`);
      else bad(`near miss ${label} was reported (exit ${r.rc}): ${r.out.trim().split('\n').filter((l) => l.includes('FAIL')).join(' | ')}`);
      writeFileSync(join(tree, file), orig);
    }
    const again = runChild(tree);
    if (again.rc === 0) console.log(`${NAME}: control: GREEN as required: the copy passes again once each injection is removed`);
    else bad(`the restored copy gave exit ${again.rc}`);
  } catch (e) {
    bad(`the controls could not run: ${e.message}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return rc;
}

// ---------------------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const mutate = argv.includes('--mutate');
const ri = argv.indexOf('--root');
let root;
if (ri >= 0) {
  root = argv[ri + 1];
  if (!root) { console.error(`${NAME}: --root needs a directory`); process.exit(2); }
} else {
  try {
    root = execFileSync('git', ['-C', here, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  } catch (e) {
    console.error(`${NAME}: not in a git checkout: ${e.message}`);
    process.exit(2);
  }
}
const label = ri >= 0 ? `--root ${root}` : 'working tree';
let rc = check(root, label);
if (mutate) {
  let def = null;
  try { def = findDefinition(readFileSync(join(root, DEFINITION), 'utf8')); } catch { /* reported below */ }
  if (!def) {
    console.error(`${NAME}: control: FAIL: no definition to copy, so the controls cannot run`);
    rc = rc || 1;
  } else {
    rc = Math.max(rc, controls(root, def.value));
  }
}
process.exit(rc);
