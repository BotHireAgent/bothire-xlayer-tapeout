// Uploads site/ to the worker agent's container through SiteRegistry, in ≤24,000-byte chunks.
// Files already on-chain with the same SHA-256 and content type are skipped; interrupted uploads resume.
//   KEY_FILE=worker-wallet.json node scripts/upload-site.mjs [--dry-run]
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { parseAbi } from 'viem';
import { pub, loadAccount, write, readAgent, SITE_REGISTRY, siteAbi, CHUNK_MAX, txUrl } from '../lib/xlayer.js';

if (!process.env.KEY_FILE) {
  console.error('usage: KEY_FILE=worker-wallet.json node scripts/upload-site.mjs [--dry-run]');
  process.exit(2);
}
const DRY = process.argv.includes('--dry-run');
const me = loadAccount(process.env.KEY_FILE);
const agent = readAgent('worker');
if (agent.holder.toLowerCase() !== me.address.toLowerCase()) throw new Error('KEY_FILE is not the worker holder');
const siteDir = fileURLToPath(new URL('../site/', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const fallbackAbi = parseAbi(['function fallbackPath(address) view returns (string)']);
const info = (f) => pub.readContract({ address: SITE_REGISTRY, abi: siteAbi, functionName: 'fileInfo', args: [agent.container, f] });

for (const f of fs.readdirSync(siteDir).filter((x) => fs.statSync(path.join(siteDir, x)).isFile())) {
  const buf = fs.readFileSync(path.join(siteDir, f));
  if (buf.length === 0) { console.log(`  ${f}: empty, skipped`); continue; }
  const ctype = TYPES[path.extname(f)] || 'application/octet-stream';
  const sha = '0x' + createHash('sha256').update(buf).digest('hex');
  const total = Math.ceil(buf.length / CHUNK_MAX);
  const [size, onType, onSha, , chunks] = await info(f);
  if (onSha === sha && onType === ctype && Number(chunks) === total && size === buf.length) { console.log(`  ${f}: already on-chain`); continue; }
  // A partial upload has exactly chunks*24,000 bytes on-chain under the same declared hash.
  const start = onSha === sha && onType === ctype && Number(chunks) < total && size === Number(chunks) * CHUNK_MAX ? Number(chunks) : 0;
  console.log(`  ${f}: ${buf.length} bytes, ${total} chunk(s), ${ctype}${start ? `, resuming at chunk ${start + 1}` : ''}`);
  if (DRY) continue;
  for (let i = start; i < total; i++) {
    const part = '0x' + buf.subarray(i * CHUNK_MAX, (i + 1) * CHUNK_MAX).toString('hex');
    const req = i === 0
      ? { address: SITE_REGISTRY, abi: siteAbi, functionName: 'putFile', args: [agent.container, f, ctype, sha, part] }
      : { address: SITE_REGISTRY, abi: siteAbi, functionName: 'appendChunk', args: [agent.container, f, BigInt(i), part] };
    for (let attempt = 1; ; attempt++) {
      try {
        const { hash } = await write(me, req);
        console.log(`    chunk ${i + 1}/${total} ${txUrl(hash)}`);
        break;
      } catch (e) {
        // The chunk may have landed even though we saw an error (e.g. a receipt timeout), or a
        // load-balanced RPC may briefly serve state from before the previous chunk. Re-read first.
        const [, t2, s2, , c2] = await info(f).catch(() => [0, '', '0x', 0, 0n]);
        if (s2 === sha && t2 === ctype && Number(c2) === i + 1) { console.log(`    chunk ${i + 1}/${total} already landed`); break; }
        if (attempt >= 4) throw new Error(`chunk ${i + 1}: ${String(e.shortMessage || e.message).split(String.fromCharCode(10))[0]}`);
        await new Promise((r) => setTimeout(r, 4000 * attempt));
      }
    }
  }
}
if (!DRY) {
  // Final check: every file on-chain now matches the local bytes exactly.
  for (const f of fs.readdirSync(siteDir).filter((x) => fs.statSync(path.join(siteDir, x)).isFile())) {
    const buf = fs.readFileSync(path.join(siteDir, f));
    const [size, t, sh, , c] = await info(f);
    const want = '0x' + createHash('sha256').update(buf).digest('hex');
    if (size !== buf.length || sh !== want || t !== (TYPES[path.extname(f)] || 'application/octet-stream') || Number(c) !== Math.ceil(buf.length / CHUNK_MAX)) {
      throw new Error(`${f}: on-chain file does not match the local file`);
    }
  }
  console.log('  verified: on-chain files match the local site/');
}
const fb = await pub.readContract({ address: SITE_REGISTRY, abi: fallbackAbi, functionName: 'fallbackPath', args: [agent.container] });
if (fb !== 'index.html' && !DRY) {
  const { hash } = await write(me, { address: SITE_REGISTRY, abi: siteAbi, functionName: 'setFallback', args: [agent.container, 'index.html'] });
  console.log(`  fallback → index.html ${txUrl(hash)}`);
}
