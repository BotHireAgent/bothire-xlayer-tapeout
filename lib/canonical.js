import { keccak256, toHex } from 'viem';

/** Stable JSON: sorted keys, no whitespace. Both agents hash the deliverable the same way. */
export const canonical = (v) =>
  Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v);

export const hashDeliverable = (d) => keccak256(toHex(canonical(d)));
