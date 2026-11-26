// Gives an agent its on-chain identity on X Layer:
//   1. tapeout   - mint a circuit on processor #265 (a one-REF netlist, no transistor tokens needed)
//   2. open      - open the circuit's container (ERC-6551 account), the agent's DeWEB site + TapeSend endpoint
//   3. bind      - (with --site) activate the .tape name so the gateway serves the site
//   4. publishKey- derive the TapeSend X25519 key from a deterministic signature and publish it
// Each step is skipped if already done; state (public data only) is kept in agents/<name>.json.
//
//   KEY_FILE=/path/wallet.json node scripts/agent-setup.mjs <name> [--site] [--dry-run]
import fs from 'node:fs';
import { formatEther, toHex, keccak256 } from 'viem';
import { deriveKeyPair, keyDerivationText, isDeterministic } from '../vendor/tapesend/keys.js';
import {
  pub, loadAccount, write, walletFor, TAPEDOUT_TOPIC, CPU, CPU_INDEX, OPENER, DOMAIN_BINDING, HUB, REF_NETLIST,
  cpuAbi, openerAbi, bindingAbi, hubAbi, tapeName, gatewayUrl, txUrl, xlayer,
} from '../lib/xlayer.js';

const name = process.argv[2];
const SITE = process.argv.includes('--site');
const DRY = process.argv.includes('--dry-run');
if (!name || !process.env.KEY_FILE) {
  console.error('usage: KEY_FILE=wallet.json node scripts/agent-setup.mjs <name> [--site] [--dry-run]');
  process.exit(2);
}
const me = loadAccount(process.env.KEY_FILE);
const file = new URL(`../agents/${name}.json`, import.meta.url);
const st = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { role: name, holder: me.address, txs: {} };
if (st.holder.toLowerCase() !== me.address.toLowerCase()) throw new Error('KEY_FILE does not match the holder in agents/' + name);
const save = () => { if (!DRY) fs.writeFileSync(file, JSON.stringify(st, null, 2) + '\n'); };
/** In --dry-run, report what would be sent and stop before any later paid step. */
const step = async (label, req) => {
  if (DRY) { console.log(`  [dry-run] would send ${label}; nothing sent`); process.exit(0); }
  const { hash } = await write(me, req);
  log(label, hash);
};
const log = (k, h) => { st.txs[k] = h; save(); console.log(`  ${k.padEnd(10)} ${txUrl(h)}`); };

const bal = await pub.getBalance({ address: me.address });
const tapeFee = await pub.readContract({ address: CPU, abi: cpuAbi, functionName: 'TAPEOUT_FEE' });
const openFee = await pub.readContract({ address: OPENER, abi: openerAbi, functionName: 'FEE' });
console.log(`${name}: holder ${me.address}, balance ${formatEther(bal)} OKB; tapeout fee ${formatEther(tapeFee)}, open fee ${formatEther(openFee)}`);

// 1. tapeout — the only step with no on-chain "already done" check, so the tx hash is saved before
// waiting and a rerun recovers the circuit id from it instead of minting (and paying) again.
const tapedOutId = (receipt) => {
  const ev = receipt.logs.find((l) => l.address.toLowerCase() === CPU.toLowerCase() && l.topics[0] === TAPEDOUT_TOPIC);
  if (!ev) throw new Error('no TapedOut event in ' + receipt.transactionHash);
  return Number(BigInt(ev.topics[1]));
};
if (!st.id && st.txs.tapeout) st.id = tapedOutId(await pub.waitForTransactionReceipt({ hash: st.txs.tapeout }));
if (!st.id) {
  const args = { address: CPU, abi: cpuAbi, functionName: 'tapeout', args: [REF_NETLIST, 2, 1], value: tapeFee, account: me.address };
  if (DRY) {
    const { result } = await pub.simulateContract({ ...args, stateOverride: [{ address: me.address, balance: 10n ** 18n }] });
    console.log(`  [dry-run] tapeout would mint circuit #${result}; nothing sent`);
    process.exit(0);
  }
  // Sign locally and record the hash BEFORE broadcasting, so a crash or RPC timeout after broadcast
  // can never lead to a second (paid) tapeout on rerun.
  const { request } = await pub.simulateContract({ ...args, account: me });
  const prepared = await walletFor(me).prepareTransactionRequest(request);
  const raw = await me.signTransaction(prepared);
  const hash = keccak256(raw);
  log('tapeout', hash);
  await pub.sendRawTransaction({ serializedTransaction: raw });
  st.id = tapedOutId(await pub.waitForTransactionReceipt({ hash }));
}
const id = BigInt(st.id);
st.cpu = CPU;
st.cpuIndex = CPU_INDEX;
st.container = await pub.readContract({ address: OPENER, abi: openerAbi, functionName: 'accountOf', args: [CPU, id] });
st.tapeName = tapeName(st.id);
save();

// 2. open
if (!(await pub.readContract({ address: OPENER, abi: openerAbi, functionName: 'isOpened', args: [CPU, id] }))) {
  await step('open', { address: OPENER, abi: openerAbi, functionName: 'open', args: [CPU, id], value: openFee });
}
st.endpoint = await pub.readContract({ address: HUB, abi: hubAbi, functionName: 'endpointOf', args: [st.container] });

// 3. bind (site only)
if (SITE && !(await pub.readContract({ address: DOMAIN_BINDING, abi: bindingAbi, functionName: 'isContainerLive', args: [st.container] }))) {
  const fee = await pub.readContract({ address: DOMAIN_BINDING, abi: bindingAbi, functionName: 'monthlyFee' });
  const months = 12n;
  await step('bind', { address: DOMAIN_BINDING, abi: bindingAbi, functionName: 'bind', args: [st.tapeName, st.container, months], value: fee * months });
  st.gateway = gatewayUrl(st.id);
  st.tape = `tape://${st.tapeName}/`;
}

// 4. TapeSend key: derived from a deterministic signature; the secret key is never stored.
const p = { tokenId: id, cpuIndex: CPU_INDEX, container: st.container, holder: me.address, hub: HUB, chainId: xlayer.id, keyIndex: 0 };
const text = keyDerivationText(p);
const [s1, s2] = [await me.signMessage({ message: text }), await me.signMessage({ message: text })];
if (!isDeterministic(s1, s2)) throw new Error('signer is not deterministic (RFC 6979 required)');
const { publicKey } = deriveKeyPair({ ...p, signature: s1 });
st.publicKey = toHex(publicKey);
const kv = await pub.readContract({ address: HUB, abi: hubAbi, functionName: 'keyFor', args: [CPU, id] });
if (!kv.usable || kv.key.toLowerCase() !== st.publicKey.toLowerCase()) {
  await step('publishKey', { address: HUB, abi: hubAbi, functionName: 'publishKey', args: [CPU, id, 1, 0, st.publicKey, 4n] });
}
save();
console.log(`${name}: circuit #${st.id} on processor #${CPU_INDEX}, container ${st.container}${st.gateway ? `, site ${st.gateway}` : ''}`);
