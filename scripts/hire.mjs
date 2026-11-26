// One agent hires another over TapeSend on X Layer, end to end, with every message on-chain and sealed:
//   employer ──hire_request──▶ worker      (what, budget, deadline)
//   worker   ──offer────────▶ employer     (price, pay-to = worker container; ref = request id)
//   employer   pays the price in USDT on X Layer to the worker's container
//   employer ──accept───────▶ worker       (payment tx; ref = offer id)
//   worker     checks the USDT transfer on-chain, then does the work
//   worker   ──deliver──────▶ employer     (the work + its keccak256 hash; ref = accept id)
// Message bodies follow the TAP-18 agent-task shape (offer / accept / deliver with deliverableHash).
// Each side reads only its own inbox with its own key and only accepts the next message if it comes
// from the expected counterparty's container and replies to the previous message (ref).
//
//   EMPLOYER_KEY_FILE=... WORKER_KEY_FILE=... node scripts/hire.mjs [reportAddress]
import fs from 'node:fs';
import { formatEther, formatUnits, parseUnits, keccak256, toHex, erc20Abi, decodeEventLog } from 'viem';
import { pub, loadAccount, readAgent, write, txUrl } from '../lib/xlayer.js';
import { secretKeyOf, sendSealed, readInbox, inboxCount, ZERO_REF } from '../lib/tapesend.js';
import { hashDeliverable } from '../lib/canonical.js';

if (!process.env.EMPLOYER_KEY_FILE || !process.env.WORKER_KEY_FILE) {
  console.error('usage: EMPLOYER_KEY_FILE=employer-wallet.json WORKER_KEY_FILE=worker-wallet.json node scripts/hire.mjs [reportAddress]');
  process.exit(2);
}
const USDT = '0x1E4a5963aBFD975d8c9021ce480b42188849D41d'; // USDT on X Layer (6 decimals)
const PRICE = '0.02';
const BUDGET = '0.05';
const target = process.argv[2] || '0x22f9F68156C433Ee7b11565ac47ed32233Ede4c3';
const employer = { acct: loadAccount(process.env.EMPLOYER_KEY_FILE), agent: { ...readAgent('employer'), label: 'employer' } };
const worker = { acct: loadAccount(process.env.WORKER_KEY_FILE), agent: { ...readAgent('worker'), label: 'worker' } };
const transcript = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function send(from, to, subject, data, ref = ZERO_REF) {
  const r = await sendSealed(from.acct, from.agent, to.agent, { subject, data, ref });
  console.log(`  ${from.agent.label.padEnd(8)} → ${to.agent.label.padEnd(8)} ${data.type.padEnd(17)} ${txUrl(r.hash)}`);
  transcript.push({ from: from.agent.label, to: to.agent.label, subject, data, ref, tx: r.hash, messageId: r.id, sealedBytes: r.bytes });
  return r;
}

/**
 * Waits for the next message of `type` from `peer` that replies to `ref`. Anything else in the inbox
 * (junk, forgeries, unreadable entries, other senders) is ignored; entries from other senders are not
 * even decrypted. A cursor per reader means each entry is opened at most once, and transient RPC
 * errors are retried instead of aborting the run.
 */
const cursors = new Map();
async function waitFor(who, sk, peer, type, ref, since) {
  const key = who.agent.container;
  const st = cursors.get(key) || { next: since, seen: [] };
  cursors.set(key, st);
  for (let i = 0; i < 100; i++) {
    try {
      const fresh = await readInbox(who.agent, sk, st.next, peer.agent.container);
      st.next += fresh.length;
      st.seen.push(...fresh.filter((m) => !m.skipped && !m.error));
    } catch (e) {
      console.warn(`  (${who.agent.label}: inbox read failed, retrying: ${String(e.shortMessage || e.message).slice(0, 80)})`);
    }
    const m = st.seen.find((x) => x.data.type === type && x.ref === ref && same(x.fromContainer, peer.agent.container));
    if (m) return m;
    await sleep(3000);
  }
  throw new Error(`${who.agent.label}: no ${type} from ${peer.agent.label}`);
}

/**
 * The worker's own check that it was paid for THIS job: a USDT Transfer from the employer to the worker's
 * container, mined after the worker's offer (so an older payment can't be presented again).
 */
async function verifyPayment(txHash, payer, payee, minRaw, notBeforeBlock) {
  if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash))) return false;
  const rc = await pub.getTransactionReceipt({ hash: txHash }).catch(() => null);
  if (!rc) return false;
  if (rc.status !== 'success' || rc.blockNumber < notBeforeBlock) return false;
  for (const l of rc.logs) {
    if (!same(l.address, USDT)) continue;
    try {
      const ev = decodeEventLog({ abi: erc20Abi, data: l.data, topics: l.topics });
      if (ev.eventName === 'Transfer' && same(ev.args.from, payer) && same(ev.args.to, payee) && ev.args.value >= minRaw) return true;
    } catch {}
  }
  return false;
}

async function walletReport(addr) {
  const [okb, nonce, usdt, block] = await Promise.all([
    pub.getBalance({ address: addr }),
    pub.getTransactionCount({ address: addr }),
    pub.readContract({ address: USDT, abi: erc20Abi, functionName: 'balanceOf', args: [addr] }),
    pub.getBlockNumber(),
  ]);
  return { kind: 'xlayer_wallet_report', chainId: 196, address: addr, block: block.toString(), okb: formatEther(okb), usdt: formatUnits(usdt, 6), txCount: nonce, generatedAt: new Date().toISOString() };
}

const skE = await secretKeyOf(employer.acct, employer.agent);
const skW = await secretKeyOf(worker.acct, worker.agent);
const sinceW = Number(await inboxCount(worker.agent));
const sinceE = Number(await inboxCount(employer.agent));
console.log(`hire over TapeSend: employer #${employer.agent.id} → worker #${worker.agent.id}`);

// 1. request
const requestedTask = { kind: 'xlayer_wallet_report', address: target };
const req = await send(employer, worker, 'Hire request: X Layer wallet report', {
  type: 'hire_request', task: requestedTask, budget: { amount: BUDGET, currency: 'USDT', chainId: 196 },
  deadline: new Date(Date.now() + 3600_000).toISOString(), via: 'BotHire',
});
// 2. worker reads its inbox and quotes, asking to be paid to its container
const gotReq = await waitFor(worker, skW, employer, 'hire_request', ZERO_REF, sinceW);
const offer = await send(worker, employer, 'Quote', {
  type: 'tape.agent/offer', task: gotReq.data.task,
  price: { amount: PRICE, currency: 'USDT', token: USDT, chainId: 196, payTo: worker.agent.container },
}, gotReq.id);
// 3. employer checks the quote against its budget, pays, and accepts with the payment tx
const gotOffer = await waitFor(employer, skE, worker, 'tape.agent/offer', req.id, sinceE);
const p = gotOffer.data.price || {};
const okAmount = typeof p.amount === 'string' && /^\d+(\.\d{1,6})?$/.test(p.amount) && parseUnits(p.amount, 6) > 0n && parseUnits(p.amount, 6) <= parseUnits(BUDGET, 6);
const okTask = JSON.stringify(gotOffer.data.task) === JSON.stringify(requestedTask) && Number(p.chainId) === 196;
if (!okAmount || !okTask || !same(p.token, USDT) || !same(p.payTo, worker.agent.container)) throw new Error('offer outside budget/terms');
const raw = parseUnits(p.amount, 6);
const pay = await write(employer.acct, { address: USDT, abi: erc20Abi, functionName: 'transfer', args: [p.payTo, raw] });
console.log(`  employer pays    ${p.amount} USDT → worker container ${txUrl(pay.hash)}`);
transcript.push({ from: 'employer', to: 'worker container', payment: { token: USDT, amount: p.amount, tx: pay.hash } });
const acc = await send(employer, worker, 'Accepted and paid', { type: 'tape.agent/accept', offer: gotOffer.id, payment: { tx: pay.hash, amount: p.amount, token: USDT } }, gotOffer.id);
// 4. worker verifies the payment itself, does the work, delivers with its hash
const gotAccept = await waitFor(worker, skW, employer, 'tape.agent/accept', offer.id, sinceW);
const offerBlock = (await pub.getTransactionReceipt({ hash: offer.hash })).blockNumber;
if (!(await verifyPayment(gotAccept.data.payment?.tx, employer.acct.address, worker.agent.container, parseUnits(PRICE, 6), offerBlock))) {
  throw new Error('worker: payment not found on-chain');
}
console.log('  worker verified the USDT payment on-chain');
const deliverable = await walletReport(gotReq.data.task.address);
const deliverableHash = hashDeliverable(deliverable);
await send(worker, employer, 'Delivery', { type: 'tape.agent/deliver', accept: gotAccept.id, deliverableHash, deliverable }, gotAccept.id);
// 5. employer verifies the hash
const gotDel = await waitFor(employer, skE, worker, 'tape.agent/deliver', acc.id, sinceE);
const d = gotDel.data.deliverable || {};
const ok = hashDeliverable(d) === gotDel.data.deliverableHash && d.kind === 'xlayer_wallet_report' && d.chainId === 196 && same(d.address, target);
console.log(`  employer verified deliverable hash: ${ok ? 'OK' : 'MISMATCH'}`);
if (!ok) process.exitCode = 1;

fs.mkdirSync(new URL('../runs/', import.meta.url), { recursive: true });
const out = new URL(`../runs/hire-${Date.now()}.json`, import.meta.url);
fs.writeFileSync(out, JSON.stringify({ employer: employer.agent.tapeName, worker: worker.agent.tapeName, verified: ok, transcript }, null, 2) + '\n');
console.log(`transcript (decrypted by the two agents) → runs/${out.pathname.split('/').pop()}`);
