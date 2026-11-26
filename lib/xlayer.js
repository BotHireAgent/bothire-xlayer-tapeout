// X Layer (chain 196) addresses, ABIs and small helpers for TapeOut circuits, containers,
// SiteRegistry (DeWEB) and the TapeSend hub. Addresses verified on-chain 2026-11-26.
import fs from 'node:fs';
import { createPublicClient, createWalletClient, defineChain, http, parseAbi } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

export const xlayer = defineChain({
  id: 196,
  name: 'X Layer',
  nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 },
  rpcUrls: { default: { http: [process.env.XLAYER_RPC || 'https://rpc.xlayer.tech'] } },
  blockExplorers: { default: { name: 'OKLink', url: 'https://www.oklink.com/xlayer' } },
});

export const AREA = 2; // X Layer area code in .tape names
export const CPU = '0x69f663931209096037474d7c20402232e5c762ca'; // processor #265 "TAPELIQUID"
export const CPU_INDEX = 265;
export const OPENER = '0x536adD8F30f03b69f6fbF29d425A816A0dC50106';
export const SITE_REGISTRY = '0xd6EFb7adCc9c83dC4924Ad56f6a8E4e969b9ADB6';
export const DOMAIN_BINDING = '0x68809Fd2fb343aA57D0aeB7f33Defe477c9666f9';
export const HUB = '0xe61A9C7213a6Aa616C246a2B569e555B417b25ee';
export const CHUNK_MAX = 24_000;
// Zero-transistor netlist: one REF record wrapping circuit #1 of processor 265 (2 inputs, 1 output).
export const REF_NETLIST = '0x0269f663931209096037474d7c20402232e5c762ca00000000000000010201000002000003';

export const cpuAbi = parseAbi([
  'function tapeout(bytes netlist, uint32 nIn, uint32 nOut) payable returns (uint256)',
  'function TAPEOUT_FEE() view returns (uint256)',
  'function ownerOf(uint256) view returns (address)',
  'event TapedOut(uint256 indexed id)',
]);
export const TAPEDOUT_TOPIC = '0xc11215e417669c143c8a07aeb778034c0a0a85ebdf305d64a629b19a7a9ce031';
export const openerAbi = parseAbi([
  'function open(address cpu, uint256 id) payable returns (address)',
  'function FEE() view returns (uint256)',
  'function isOpened(address cpu, uint256 id) view returns (bool)',
  'function accountOf(address cpu, uint256 id) view returns (address)',
]);
export const bindingAbi = parseAbi([
  'function bind(string name, address container, uint256 months) payable',
  'function monthlyFee() view returns (uint256)',
  'function isContainerLive(address) view returns (bool)',
]);
export const siteAbi = parseAbi([
  'function putFile(address container, string path, string contentType, bytes32 sha256Hash, bytes data)',
  'function appendChunk(address container, string path, uint256 expectIndex, bytes data)',
  'function setFallback(address container, string path)',
  'function fileInfo(address container, string path) view returns (uint32 size, string contentType, bytes32 sha256Hash, uint40 updatedAt, uint256 chunkCount)',
]);
export const hubAbi = parseAbi([
  'function send(address circuits, uint256 tokenId, bytes32 to, bytes32 ref, bytes payload) returns (uint256)',
  'function publishKey(address circuits, uint256 tokenId, uint8 suite, uint16 keyIndex, bytes32 key, uint64 chains)',
  'function keyFor(address circuits, uint256 tokenId) view returns ((address container, bytes32 endpoint, bool opened, address current, uint8 suite, uint16 keyIndex, bytes32 key, bool usable, uint32 version, uint64 chains))',
  'function inboxCount(bytes32 to) view returns (uint256)',
  'function inboxPage(bytes32 to, uint256 start, uint256 n) view returns ((address from, uint56 blockNumber, uint40 timestamp, bytes32 digest)[])',
  'function endpointOf(address container) view returns (bytes32)',
  'event Sent(bytes32 indexed to, address indexed from, bytes32 indexed ref, uint256 inboxIndex, uint256 outboxIndex, bytes payload)',
]);

export const pub = createPublicClient({ chain: xlayer, transport: http() });

export function loadAccount(file) {
  let d = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (Array.isArray(d)) d = d[0];
  return privateKeyToAccount(d.private_key || d.privateKey);
}

export const walletFor = (account) => createWalletClient({ chain: xlayer, transport: http(), account });

/** Simulate, send, wait; throws on revert. Returns { hash, receipt, result }. */
export async function write(account, req) {
  const { request, result } = await pub.simulateContract({ ...req, account });
  const hash = await walletFor(account).writeContract(request);
  const receipt = await pub.waitForTransactionReceipt({ hash });
  if (receipt.status !== 'success') throw new Error(`${req.functionName} reverted: ${hash}`);
  return { hash, receipt, result };
}

export const tapeName = (id) => `${id}.${AREA}.${CPU_INDEX}.tape`;
export const gatewayUrl = (id) => `https://${id}-${AREA}-${CPU_INDEX}.tapekit.org/`;
export const txUrl = (h) => `https://www.oklink.com/xlayer/tx/${h}`;

export const readAgent = (name) => JSON.parse(fs.readFileSync(new URL(`../agents/${name}.json`, import.meta.url), 'utf8'));
export const saveAgent = (name, data) =>
  fs.writeFileSync(new URL(`../agents/${name}.json`, import.meta.url), JSON.stringify(data, null, 2) + '\n');
