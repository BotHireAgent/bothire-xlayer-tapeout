// Offline checks: TapeSend keys derived from signatures, sealing between two agents, binding of a sealed
// message to its sender, recipient and reply ref, and the deliverable hash both agents compute.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { deriveKeyPair, keyDerivationText, isDeterministic } from '../vendor/tapesend/keys.js';
import { seal, openPayload } from '../vendor/tapesend/payload.js';
import { encodeContent, decodeContent } from '../vendor/tapesend/content.js';
import { endpointOf } from '../lib/tapesend.js';
import { canonical, hashDeliverable } from '../lib/canonical.js';

const HUB = '0xe61A9C7213a6Aa616C246a2B569e555B417b25ee';
const REF = '0x' + 'ab'.repeat(32);

async function agent(id, container) {
  const acct = privateKeyToAccount(generatePrivateKey());
  const p = { tokenId: BigInt(id), cpuIndex: 265, container, holder: acct.address, hub: HUB, chainId: 196, keyIndex: 0 };
  const text = keyDerivationText(p);
  const s1 = await acct.signMessage({ message: text });
  const s2 = await acct.signMessage({ message: text });
  assert.ok(isDeterministic(s1, s2));
  return { ...deriveKeyPair({ ...p, signature: s1 }), endpoint: endpointOf(container) };
}

const worker = await agent(1410, '0x2222222222222222222222222222222222222222');
const employer = await agent(1411, '0x1111111111111111111111111111111111111111');
const stranger = await agent(1412, '0x3333333333333333333333333333333333333333');
const data = { type: 'hire_request', task: { kind: 'xlayer_wallet_report', address: '0xabc' } };
const sealed = (ref) =>
  seal({ content: encodeContent({ subject: 'Hire', body: JSON.stringify(data) }), recipients: [worker.publicKey, employer.publicKey], to: worker.endpoint, from: employer.endpoint, hub: HUB, ref, chainId: 196 });
const open = (payload, sk, over = {}) =>
  openPayload({ payload, secretKey: sk, to: worker.endpoint, from: employer.endpoint, hub: HUB, ref: REF, chainId: 196, ...over });

test('endpoint id layout: uint32(0) | uint64(196) | container', () => {
  assert.equal(endpointOf('0x2222222222222222222222222222222222222222'), '0x00000000' + '00000000000000c4' + '22'.repeat(20));
});

test('both agents can open; a third party cannot', () => {
  const payload = sealed(REF);
  for (const sk of [worker.secretKey, employer.secretKey]) {
    assert.deepEqual(JSON.parse(decodeContent(open(payload, sk).content).body), data);
  }
  assert.throws(() => open(payload, stranger.secretKey));
});

test('a sealed message is bound to its recipient, sender and ref', () => {
  const payload = sealed(REF);
  assert.throws(() => open(payload, worker.secretKey, { to: stranger.endpoint }));
  assert.throws(() => open(payload, worker.secretKey, { from: stranger.endpoint }));
  assert.throws(() => open(payload, worker.secretKey, { ref: '0x' + 'cd'.repeat(32) }));
});

test('deliverable hash is independent of key order', () => {
  const a = { b: 1, a: { d: [1, { y: 2, x: 1 }], c: 'z' } };
  const b = { a: { c: 'z', d: [1, { x: 1, y: 2 }] }, b: 1 };
  assert.equal(canonical(a), '{"a":{"c":"z","d":[1,{"x":1,"y":2}]},"b":1}');
  assert.equal(hashDeliverable(a), hashDeliverable(b));
  assert.notEqual(hashDeliverable(a), hashDeliverable({ ...b, b: 2 }));
});
