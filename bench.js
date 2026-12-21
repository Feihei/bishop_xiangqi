'use strict';
/**
 * 引擎性能基准（node bench.js）
 * 1) 初始局面各难度搜索：节点数 / qsearch 节点数 / 耗时 / 节点吞吐
 * 2) BigInt XOR 与 Number XOR 微基准（量化 Zobrist 哈希的优化收益上限）
 */

// ---------- DOM stubs（同 test-engine.js）----------
function makeStubEl() {
    return {
        className: '', textContent: '', innerHTML: '',
        style: {}, dataset: {},
        classList: { add() {}, remove() {} },
        addEventListener() {}, appendChild() {}, remove() {},
        querySelector: () => null,
        offsetWidth: 40, offsetLeft: 0, offsetTop: 0,
    };
}
global.window = {};
global.document = {
    addEventListener(type, cb) { global.__domReadyCb = cb; },
    getElementById: () => makeStubEl(),
    createElement: () => makeStubEl(),
    querySelector: () => makeStubEl(),
    querySelectorAll: () => [],
};
require('./script.js');
global.__domReadyCb();

const E = global.window.__bishopEngine;
const gs = E.gameState;

function cloneBoard(b) {
    return b.map(row => row.map(cell => (cell ? [cell[0], cell[1]] : null)));
}

// ---------- 1) 各难度搜索基准 ----------
console.log('=== 各难度搜索基准（初始局面，黑方行棋）===');
gs.board = cloneBoard(E.initialSetup);
gs.currentPlayer = false;
gs.boardHistory = [];

for (const diff of ['easy', 'medium', 'hard']) {
    gs.board = cloneBoard(E.initialSetup);
    gs.currentPlayer = false;
    gs.boardHistory = [];
    gs.aiDifficulty = diff;
    const t0 = Date.now();
    const m = E.findBestMove();
    const ms = Date.now() - t0;
    const s = E.getStats();
    const total = s.nodes + s.qnodes;
    console.log(`${diff.padEnd(7)} 深度${s.depth} 走法(${m.fromRow},${m.fromCol})→(${m.toRow},${m.toCol}) ` +
        `${ms}ms | 内部节点 ${s.nodes} + q节点 ${s.qnodes} = ${total} | ` +
        `${Math.round(total / Math.max(1, ms))}k 节点/s | 自评 ${s.rootValue}`);
}

// ---------- 2) BigInt vs Number XOR 微基准 ----------
console.log('\n=== Zobrist 哈希微基准：BigInt XOR vs 32 位 Number XOR ===');

const N = 2e6;
const bigs = [];
for (let i = 0; i < 512; i++) {
    bigs.push((BigInt(Math.floor(Math.random() * 0x100000000)) << 32n) |
        BigInt(Math.floor(Math.random() * 0x100000000)));
}
let acc = 0n;
let t0 = Date.now();
for (let i = 0; i < N; i++) {
    acc ^= bigs[i & 511];
    acc ^= bigs[(i * 7 + 3) & 511];
    acc ^= bigs[(i * 13 + 5) & 511];
    acc ^= bigs[(i * 31 + 11) & 511];
}
const bigMs = Date.now() - t0;
console.log(`BigInt  64 位 XOR ×${N * 4}: ${bigMs}ms（${Math.round(N * 4 / bigMs)}k 次/ms）`);

const los = [], his = [];
for (let i = 0; i < 512; i++) { los.push(Number(bigs[i] & 0xFFFFFFFFn)); his.push(Number(bigs[i] >> 32n)); }
let accLo = 0, accHi = 0;
t0 = Date.now();
for (let i = 0; i < N; i++) {
    const a = i & 511, b = (i * 7 + 3) & 511, c = (i * 13 + 5) & 511, d = (i * 31 + 11) & 511;
    accLo ^= los[a] ^ los[b] ^ los[c] ^ los[d];
    accHi ^= his[a] ^ his[b] ^ his[c] ^ his[d];
}
const numMs = Date.now() - t0;
console.log(`int32 双键 XOR ×${N * 4}: ${numMs}ms（${Math.round(N * 4 / numMs)}k 次/ms）`);
console.log(`加速比 ≈ ${(bigMs / numMs).toFixed(1)}x`);
console.log(`(acc 校验值: BigInt=${acc.toString(16).slice(-8)} int32=${accHi.toString(16)}:${(accLo >>> 0).toString(16).padStart(8, '0')})`);
