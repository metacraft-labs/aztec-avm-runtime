/**
 * A tree leaf index, converted to a JavaScript number ONLY when that is exact.
 *
 * Leaf indexes reach this runtime as bigints (the node client, the block body), numbers (the AVM's
 * msgpack hints) and occasionally decimal strings. `Number(x)` accepts all of them and is silently
 * wrong in two ways: above 2^53 it rounds to a neighbouring index, and on anything else (a hex
 * string, `undefined`, an object) it gives NaN, which a `Set` keeps and a comparison never matches.
 * Either way a read would be seeded at, or reported for, a leaf it never touched. Aztec's trees are
 * far below 2^53 (the note-hash tree's height is 42), so a value that does not convert exactly is
 * malformed, and it is refused by name rather than rounded.
 */

/** A leaf index that is not a non-negative integer a number can hold exactly. */
export class LeafIndexMalformed extends Error {
  readonly kind = 'replay-leaf-index-malformed' as const;
  readonly where: string;
  readonly value: string;

  constructor(where: string, value: unknown) {
    const shown = typeof value === 'bigint' ? `${value}n` : JSON.stringify(value) ?? String(value);
    super(`${where}: leaf index ${shown} is not a non-negative integer below 2^53, so it cannot `
      + `name a leaf exactly. It is refused rather than rounded to a leaf the execution never read.`);
    this.name = 'LeafIndexMalformed';
    this.where = where;
    this.value = shown;
  }
}

/** `value` as an exact non-negative safe integer, or `LeafIndexMalformed` naming `where`. */
export function exactLeafIndex(value: unknown, where: string): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'bigint' && value >= 0n && value <= BigInt(Number.MAX_SAFE_INTEGER)) {
    return Number(value);
  }
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n)) return n;
  }
  throw new LeafIndexMalformed(where, value);
}
