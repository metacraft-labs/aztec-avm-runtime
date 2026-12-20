// strip-native.mjs <dir> strip|check — no native code in an npm tree (nix/replay-node-modules.nix).
//
// `strip`: delete every `.node` file and every regular file whose first four bytes are ELF or
// Mach-O magic (thin or fat), and clear every exec bit. `check`: exit 1, naming them, if any such
// file or any file with an exec bit remains. Symbolic links are not followed.
import { lstatSync, readdirSync, openSync, readSync, closeSync, unlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const MAGIC = ['7f454c46', 'cffaedfe', 'cefaedfe', 'feedfacf', 'feedface', 'cafebabe', 'bebafeca'];
const [dir, mode] = process.argv.slice(2);
if (!dir || !['strip', 'check'].includes(mode)) { console.error('usage: strip-native.mjs <dir> strip|check'); process.exit(2); }
const magicOf = (p) => {
  const fd = openSync(p, 'r'); const b = Buffer.alloc(4);
  try { return readSync(fd, b, 0, 4, 0) === 4 ? b.toString('hex') : ''; } finally { closeSync(fd); }
};
const found = [];
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { walk(p); continue; }
    if (!e.isFile()) continue;
    const native = p.endsWith('.node') || MAGIC.includes(magicOf(p));
    const exec = (lstatSync(p).mode & 0o111) !== 0;
    if (mode === 'strip') {
      if (native) unlinkSync(p);
      else if (exec) chmodSync(p, lstatSync(p).mode & ~0o111);
    } else if (native || exec) {
      found.push(`${native ? 'native' : 'exec-bit'} ${p}`);
    }
  }
};
walk(dir);
if (mode === 'check' && found.length > 0) {
  console.error(`native code or an exec bit survived in ${dir}:\n${found.slice(0, 20).join('\n')}`);
  process.exit(1);
}
