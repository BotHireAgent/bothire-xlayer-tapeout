// TapeSend (TAP-10) on X Layer: derive keys, send sealed messages, read and open an inbox.
// Crypto comes from the vendored @tapekit/send files; chain calls go straight to the hub with viem.
import { hexToBytes, keccak256, concat, toHex, decodeEventLog } from 'viem';
import { deriveKeyPair, keyDerivationText } from '../vendor/tapesend/keys.js';
import { seal, openPayload } from '../vendor/tapesend/payload.js';
import { encodeContent, decodeContent, messageId } from '../vendor/tapesend/content.js';
import { pub, write, HUB, hubAbi, xlayer } from './xlayer.js';

export const ZERO_REF = '0x' + '00'.repeat(32);
const PAGE = 50;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** Endpoint ID computed locally: uint32(0) ‖ uint64(196) ‖ container (no trust in an RPC answer). */
export const endpointOf = (container) =>
  ('0x00000000' + BigInt(xlayer.id).toString(16).padStart(16, '0') + container.slice(2)).toLowerCase();

/** Reads the hub's view of a circuit's key and checks it belongs to the expected container/endpoint. */
export async function onchainKey(agent) {
  const kv = await pub.readContract({ address: HUB, abi: hubAbi, functionName: 'keyFor', args: [agent.cpu, BigInt(agent.id)] });
  if (!same(kv.container, agent.container) || !same(kv.endpoint, endpointOf(agent.container))) {
    throw new Error(`#${agent.id}: hub reports a different container/endpoint than agents/*.json`);
  }
  return kv;
}

/** Re-derives the agent's X25519 secret from its holder's deterministic signature. */
export async function secretKeyOf(account, agent) {
  const kv = await onchainKey(agent);
  const p = { tokenId: BigInt(agent.id), cpuIndex: agent.cpuIndex, container: agent.container, holder: account.address, hub: HUB, chainId: xlayer.id, keyIndex: kv.keyIndex };
  const signature = await account.signMessage({ message: keyDerivationText(p) });
  const { secretKey, publicKey } = deriveKeyPair({ ...p, signature });
  if (!kv.usable || !same(toHex(publicKey), kv.key)) throw new Error(`#${agent.id}: derived key does not match the key published on-chain`);
  return secretKey;
}

/** Looks up a recipient's published key on-chain (only if usable, opened and readable on X Layer). */
export async function recipientKey(agent) {
  const kv = await onchainKey(agent);
  if (!kv.opened || !kv.usable || kv.suite !== 1) throw new Error(`recipient #${agent.id} has no usable TapeSend key`);
  if (((kv.chains >> 2n) & 1n) !== 1n) throw new Error('recipient does not read X Layer');
  return hexToBytes(kv.key);
}

/**
 * Sends a sealed message from one agent to another. The sender's own key gets a slot too, so both
 * sides can read the thread later. `data` is carried as JSON in the TAP-10 message body.
 */
export async function sendSealed(fromAccount, from, to, { subject, data, ref = ZERO_REF }) {
  const content = encodeContent({ subject, body: JSON.stringify(data), ts: Date.now() });
  const fromEp = endpointOf(from.container);
  const toEp = endpointOf(to.container);
  const payload = seal({
    content,
    recipients: [await recipientKey(to), hexToBytes(from.publicKey)],
    to: toEp,
    from: fromEp,
    hub: HUB,
    ref,
    chainId: xlayer.id,
  });
  const { hash, receipt } = await write(fromAccount, {
    address: HUB, abi: hubAbi, functionName: 'send', args: [from.cpu, BigInt(from.id), toEp, ref, toHex(payload)],
  });
  let inboxIndex;
  for (const l of receipt.logs) {
    if (!same(l.address, HUB)) continue;
    try {
      const ev = decodeEventLog({ abi: hubAbi, data: l.data, topics: l.topics });
      if (ev.eventName === 'Sent') inboxIndex = ev.args.inboxIndex;
    } catch {}
  }
  if (inboxIndex === undefined) throw new Error(`no Sent event in ${hash}`);
  return { hash, inboxIndex, id: messageId(xlayer.id, HUB, toEp, inboxIndex), bytes: payload.length };
}

/** Opens one inbox entry. Returns { ...message } or { error } — never throws, so one bad entry can't block the rest. */
async function openEntry(agent, secretKey, e, inboxIndex) {
  const to = endpointOf(agent.container);
  const base = { id: messageId(xlayer.id, HUB, to, inboxIndex), inboxIndex: Number(inboxIndex), fromContainer: e.from, timestamp: Number(e.timestamp) };
  try {
    // X Layer caps eth_getLogs at 100 blocks: query the single block the entry points at.
    const logs = await pub.getContractEvents({
      address: HUB, abi: hubAbi, eventName: 'Sent', args: { to },
      fromBlock: BigInt(e.blockNumber), toBlock: BigInt(e.blockNumber),
    });
    const lg = logs.find((l) => l.args.inboxIndex === inboxIndex && same(l.args.from, e.from) && same(l.address, HUB));
    if (!lg) return { ...base, error: 'no matching Sent log' };
    if (keccak256(concat([lg.args.ref, keccak256(lg.args.payload)])) !== e.digest) return { ...base, error: 'digest mismatch' };
    const opened = openPayload({ payload: hexToBytes(lg.args.payload), secretKey, to, from: endpointOf(e.from), hub: HUB, ref: lg.args.ref, chainId: xlayer.id });
    const msg = decodeContent(opened.content);
    if (msg.kind !== 'message') return { ...base, error: 'unsupported content' };
    const data = JSON.parse(msg.body);
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return { ...base, error: 'body is not a typed object' };
    return { ...base, ref: lg.args.ref, tx: lg.transactionHash, subject: msg.subject, data };
  } catch (err) {
    return { ...base, error: String(err.message || err).slice(0, 120) };
  }
}

/**
 * Reads an agent's inbox from index `start` in pages, verifying and opening each entry independently.
 * With `onlyFrom`, entries from any other container are returned as `{ skipped }` without fetching or
 * decrypting their payload, so inbox spam costs the reader almost nothing.
 */
export async function readInbox(agent, secretKey, start = 0, onlyFrom = null) {
  const to = endpointOf(agent.container);
  const count = await pub.readContract({ address: HUB, abi: hubAbi, functionName: 'inboxCount', args: [to] });
  const out = [];
  for (let s = BigInt(start); s < count; s += BigInt(PAGE)) {
    const n = count - s < BigInt(PAGE) ? count - s : BigInt(PAGE);
    const entries = await pub.readContract({ address: HUB, abi: hubAbi, functionName: 'inboxPage', args: [to, s, n] });
    for (let k = 0; k < entries.length; k++) {
      const idx = s + BigInt(k);
      if (onlyFrom && !same(entries[k].from, onlyFrom)) out.push({ inboxIndex: Number(idx), fromContainer: entries[k].from, skipped: true });
      else out.push(await openEntry(agent, secretKey, entries[k], idx));
    }
  }
  return out;
}

export async function inboxCount(agent) {
  return pub.readContract({ address: HUB, abi: hubAbi, functionName: 'inboxCount', args: [endpointOf(agent.container)] });
}
