'use strict';
/**
 * AI vs AI 对弈测试 harness（无依赖，node ai-vs-ai.js 运行）。
 *
 * 引擎的 findBestMove 是"黑方视角"硬编码的（maximizer = 黑方），
 * 因此让引擎执白时采用镜像法：把棋盘做"换色 + 行翻转"变换后按黑方搜索，
 * 再把走法坐标映射回真实棋盘。评估/走法生成对该变换天然对称
 * （positionValues 查表用 isWhite ? 9-row : row，镜像下自动一致）。
 *
 * 用法：node ai-vs-ai.js sanity | smoke | full
 */

// ---------- DOM stubs（与 test-engine.js 相同）----------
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
const PT = E.PIECE_TYPES;
const pieceValues = E.pieceValues;

const TYPE_NAMES = ['帅/将', '车', '马', '炮', '相/象', '士', '兵/卒'];

// ---------- 棋盘工具 ----------
function cloneBoard(b) {
    return b.map(row => row.map(cell => (cell ? [cell[0], cell[1]] : null)));
}

// 换色 + 行翻转：真实白子在镜像世界变成黑子（反之亦然）
function mirrorBoard(src) {
    const dst = Array.from({ length: 10 }, () => Array(9).fill(null));
    for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 9; c++) {
            const p = src[r][c];
            if (p) dst[9 - r][c] = [p[0], !p[1]];
        }
    }
    return dst;
}

function mirrorMove(m) {
    return {
        fromRow: 9 - m.fromRow, fromCol: m.fromCol,
        toRow: 9 - m.toRow, toCol: m.toCol,
        type: m.type, captured: !!m.captured,
    };
}

function emptyBoard() {
    return Array.from({ length: 10 }, () => Array(9).fill(null));
}

// 纯子力差（黑 - 白），用于终局"一边倒"度量
function materialDiff(board) {
    let diff = 0;
    for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 9; c++) {
            const p = board[r][c];
            if (p) diff += p[1] ? -pieceValues[p[0]] : pieceValues[p[0]];
        }
    }
    return diff;
}

// ---------- 引擎走一步（自动处理白方镜像） ----------
function aiStep(difficulty) {
    if (gs.currentPlayer === false) {
        gs.aiDifficulty = difficulty;
        return E.findBestMove(); // 黑方直接搜索
    }
    // 白方：镜像世界搜索
    const realBoard = gs.board, realHistory = gs.boardHistory;
    gs.board = mirrorBoard(realBoard);
    gs.boardHistory = realHistory.map(mirrorBoard);
    gs.currentPlayer = false;
    gs.aiDifficulty = difficulty;
    let m = null;
    try {
        m = E.findBestMove();
    } finally {
        gs.board = realBoard;
        gs.boardHistory = realHistory;
        gs.currentPlayer = true;
    }
    return m ? mirrorMove(m) : null;
}

// ---------- 游戏层（模拟游戏规则，不走 UI） ----------
// 白方开局首步池（多样化对局用；引擎是确定性的，不加随机每局会完全一样）
const OPENING_WHITE_FIRST_MOVES = [
    { name: '中炮', from: [7, 7], to: [7, 4] },
    { name: '飞相', from: [9, 1], to: [7, 3] },
    { name: '跳马', from: [9, 2], to: [7, 1] },
    { name: '挺兵', from: [6, 2], to: [5, 2] },
    { name: '提车', from: [9, 0], to: [8, 0] },
    { name: '反手中炮', from: [7, 1], to: [7, 4] },
];

function moveStr(m) {
    const p = gs.board[m.fromRow][m.fromCol];
    const name = p ? TYPE_NAMES[p[0]] : '?';
    return `${name}(${m.fromRow},${m.fromCol})→(${m.toRow},${m.toCol})${m.captured ? '吃' : ''}`;
}

// 返回 { result: 'white'|'black'|'draw', reason, plies, avgSelfEvalWhite, ... }
function playOne({ whiteDiff, blackDiff, maxPlies = 200, openingFirstMove = null, logMoves = 0 }) {
    gs.board = cloneBoard(E.initialSetup);
    gs.currentPlayer = true;
    gs.boardHistory = [];
    gs.gameOver = false;

    const rep = new Map(); // boardKey -> 出现次数（与游戏口径一致：只比较棋盘内容）
    rep.set(E.computeBoardKeyFromBoard(gs.board), 1);

    let plies = 0;
    let result = null, reason = null;
    let openingName = '-';
    const selfEvals = []; // 白方视角引擎自评
    let totalNodes = 0, totalMs = 0, maxDepthSeen = 0;

    // 白方开局首步（固定池内轮转，制造对局多样性）
    if (openingFirstMove) {
        openingName = openingFirstMove.name;
        const [fr, fc] = openingFirstMove.from, [tr, tc] = openingFirstMove.to;
        const piece = gs.board[fr][fc];
        gs.board[fr][fc] = null;
        gs.board[tr][tc] = piece;
        gs.boardHistory.push(cloneBoard(gs.board));
        gs.currentPlayer = false;
        plies++;
        rep.set(E.computeBoardKeyFromBoard(gs.board), 1);
        if (logMoves > 0) console.log(`    开局: ${openingFirstMove.name} ${moveStr({ fromRow: fr, fromCol: fc, toRow: tr, toCol: tc })}`);
    }

    while (plies < maxPlies) {
        const isWhite = gs.currentPlayer;
        const diff = isWhite ? whiteDiff : blackDiff;
        const m = aiStep(diff);

        if (!m) {
            // 行棋方无合法走法：将死或困毙（本游戏困毙同负）
            result = isWhite ? 'black' : 'white';
            reason = E.isInCheck(isWhite) ? '将死' : '困毙';
            break;
        }

        if (logMoves > 0 && plies < logMoves) {
            console.log(`    第${plies + 1}手 [${isWhite ? '白' : '黑'}] ${moveStr(m)}`);
        }

        const piece = gs.board[m.fromRow][m.fromCol];
        gs.board[m.fromRow][m.fromCol] = null;
        gs.board[m.toRow][m.toCol] = piece;
        gs.boardHistory.push(cloneBoard(gs.board));
        gs.currentPlayer = !isWhite;
        plies++;

        const stats = E.getStats();
        totalNodes += stats.nodes;
        totalMs += stats.timeMs;
        if (stats.depth > maxDepthSeen) maxDepthSeen = stats.depth;
        // rootValue 是"执子方视角"，统一转成白方视角
        selfEvals.push(isWhite ? stats.rootValue : -stats.rootValue);

        // 三次重复局面判和（第 3 次出现时，与游戏 movePiece 口径一致）
        const key = E.computeBoardKeyFromBoard(gs.board);
        const count = (rep.get(key) || 0) + 1;
        rep.set(key, count);
        if (count >= 3) {
            result = 'draw';
            reason = '三次重复局面';
            break;
        }

        // 对手无合法走法 → 行棋方胜
        if (E.isPlayerMated(gs.currentPlayer)) {
            result = isWhite ? 'white' : 'black';
            reason = E.isInCheck(gs.currentPlayer) ? '将死' : '困毙';
            break;
        }
    }

    if (!result) { result = 'draw'; reason = '步数上限'; }

    const avgSelfEval = selfEvals.length
        ? selfEvals.reduce((a, b) => a + b, 0) / selfEvals.length : 0;
    const lastEval = selfEvals.length ? selfEvals[selfEvals.length - 1] : 0;
    return {
        result, reason, plies, openingName,
        materialDiff: materialDiff(gs.board), // 黑 - 白
        avgSelfEval, lastEval,
        avgNodesPerMove: Math.round(totalNodes / Math.max(1, plies)),
        avgMsPerMove: Math.round(totalMs / Math.max(1, plies)),
        maxDepthSeen,
    };
}

// ---------- 正确性验证（sanity） ----------
function sanity() {
    let ok = true;

    // 1) 初始局面静态分应为 0（评估对镜像变换对称 → 无先天偏置）
    gs.board = cloneBoard(E.initialSetup);
    const s0 = E.computeStaticScore(gs.board);
    console.log(`[1] 初始局面静态分 = ${s0}（期望 0）`);
    if (s0 !== 0) ok = false;

    // 2) 镜像局面静态分也应为 0
    const s1 = E.computeStaticScore(mirrorBoard(gs.board));
    console.log(`[2] 镜像初始局面静态分 = ${s1}（期望 0）`);
    if (s1 !== 0) ok = false;

    // 3) 镜像法一步杀验证：白车 (3,0)→(0,0) 将死黑将（黑方仅剩一将，
    //    白帅 (7,4) 与黑将对脸线由白兵 (1,4) 遮挡，白炮 (1,3)/(1,5) 由白兵保护）
    const mateBoard = emptyBoard();
    mateBoard[0][4] = [PT.KING, false];
    mateBoard[7][4] = [PT.KING, true];
    mateBoard[1][4] = [PT.PAWN, true];
    mateBoard[3][0] = [PT.ROOK, true];
    mateBoard[1][3] = [PT.CANNON, true];
    mateBoard[1][5] = [PT.CANNON, true];

    // 3a) 黑方路径（镜像局面直接搜索）：黑车应走 (6,0)→(9,0)
    gs.board = mirrorBoard(mateBoard);
    gs.currentPlayer = false;
    gs.boardHistory = [];
    gs.aiDifficulty = 'hard';
    const mBlack = E.findBestMove();
    const blackMateOk = mBlack && mBlack.fromRow === 6 && mBlack.fromCol === 0 &&
        mBlack.toRow === 9 && mBlack.toCol === 0;
    console.log(`[3a] 镜像黑方一步杀: ${mBlack ? `(${mBlack.fromRow},${mBlack.fromCol})→(${mBlack.toRow},${mBlack.toCol})` : 'null'}（期望 (6,0)→(9,0)）`);
    if (!blackMateOk) ok = false;

    // 3b) 白方路径（真实局面 + aiStep 镜像）：应返回 (3,0)→(0,0)
    gs.board = cloneBoard(mateBoard);
    gs.currentPlayer = true;
    gs.boardHistory = [];
    const mWhite = aiStep('hard');
    const whiteMateOk = mWhite && mWhite.fromRow === 3 && mWhite.fromCol === 0 &&
        mWhite.toRow === 0 && mWhite.toCol === 0;
    console.log(`[3b] 白方镜像路径一步杀: ${mWhite ? `(${mWhite.fromRow},${mWhite.fromCol})→(${mWhite.toRow},${mWhite.toCol})` : 'null'}（期望 (3,0)→(0,0)）`);
    if (!whiteMateOk) ok = false;

    // 4) 搜索后棋盘不变量：镜像路径结束后真实棋盘应与进入前一致
    const before = JSON.stringify(mateBoard);
    gs.board = cloneBoard(mateBoard);
    gs.currentPlayer = true;
    gs.boardHistory = [];
    aiStep('easy');
    const after = JSON.stringify(gs.board);
    console.log(`[4] aiStep 后棋盘还原: ${after === before ? 'OK' : 'FAIL'}`);
    if (after !== before) ok = false;

    console.log(ok ? '=== sanity 全部通过 ===' : '=== sanity 存在失败 ===');
    return ok;
}

// ---------- 汇总打印 ----------
function printGameResult(label, idx, r) {
    const res = r.result === 'white' ? '白胜' : r.result === 'black' ? '黑胜' : '和棋';
    console.log(`  #${idx} [${label}] ${res}（${r.reason}）| ${r.plies} 手 | 开局:${r.openingName} | ` +
        `终局子力差(黑-白)=${r.materialDiff.toFixed(1)} | 自评均值(白视角)=${r.avgSelfEval.toFixed(2)} 末值=${r.lastEval.toFixed(2)} | ` +
        `平均 ${r.avgMsPerMove}ms/${r.avgNodesPerMove}节点 深度${r.maxDepthSeen}`);
}

function summarize(label, results) {
    const w = results.filter(r => r.result === 'white').length;
    const b = results.filter(r => r.result === 'black').length;
    const d = results.filter(r => r.result === 'draw').length;
    const avgPlies = results.reduce((a, r) => a + r.plies, 0) / results.length;
    console.log(`\n【${label}】${results.length} 局: 白胜 ${w} / 黑胜 ${b} / 和 ${d} | 平均 ${avgPlies.toFixed(0)} 手`);
}

// ---------- 主流程 ----------
const mode = process.argv[2] || 'sanity';

if (mode === 'sanity') {
    const ok = sanity();
    process.exit(ok ? 0 : 1);
} else if (mode === 'smoke') {
    // 快速对弈验证：easy 1 局 + medium 1 局
    console.log('--- smoke: easy vs easy ---');
    const r1 = playOne({ whiteDiff: 'easy', blackDiff: 'easy', logMoves: 6 });
    printGameResult('easy', 1, r1);
    console.log('--- smoke: medium vs medium（无开局随机，验证确定性）---');
    const r2 = playOne({ whiteDiff: 'medium', blackDiff: 'medium', logMoves: 6 });
    printGameResult('medium', 1, r2);
    const r3 = playOne({ whiteDiff: 'medium', blackDiff: 'medium', logMoves: 6 });
    printGameResult('medium', 2, r3);
    console.log(`确定性检查: 两局均 ${r2.plies} 手 ${r2.result}/${r3.plies} 手 ${r3.result} → ${r2.plies === r3.plies && r2.result === r3.result ? '完全相同（引擎无随机）' : '不同'}`);
} else if (mode === 'full') {
    // 按组跑：node ai-vs-ai.js full g1 g2 g3（可拆多个进程并行）。
    // 逐局断点续跑：每局结果立即追加到 ai-vs-ai-progress-<g>.jsonl，
    // 重启时读取已完成局数，只跑剩下的。
    const fs = require('fs');
    const groups = process.argv.slice(3).length ? process.argv.slice(3) : ['g1', 'g2', 'g3'];
    const t0 = Date.now();

    function runGroup(gid, numGames, makeCfg, labeler) {
        const progressFile = `ai-vs-ai-progress-${gid}.jsonl`;
        let done = [];
        if (fs.existsSync(progressFile)) {
            done = fs.readFileSync(progressFile, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
        }
        console.log(`===== ${gid}（已完成 ${done.length}/${numGames}，续跑）=====`);
        const results = done.slice();
        for (let i = done.length; i < numGames; i++) {
            const r = playOne(makeCfg(i));
            printGameResult(labeler(makeCfg(i)), i + 1, r);
            fs.appendFileSync(progressFile, JSON.stringify(r) + '\n');
            results.push(r);
        }
        summarize(gid, results);
        fs.writeFileSync(`ai-vs-ai-results-${gid}.json`, JSON.stringify(results, null, 2));
    }

    if (groups.includes('g1')) {
        runGroup('g1', 20, i => ({
            whiteDiff: 'medium', blackDiff: 'medium',
            openingFirstMove: OPENING_WHITE_FIRST_MOVES[i % OPENING_WHITE_FIRST_MOVES.length],
        }), () => 'medium');
    }

    if (groups.includes('g2')) {
        runGroup('g2', 6, i => ({
            whiteDiff: 'hard', blackDiff: 'hard',
            openingFirstMove: OPENING_WHITE_FIRST_MOVES[i % OPENING_WHITE_FIRST_MOVES.length],
        }), () => 'hard');
    }

    if (groups.includes('g3')) {
        // G3: 深度差交叉 ×4（各方向 2 局）
        const pairs = ['medium,hard', 'hard,medium', 'medium,hard', 'hard,medium'];
        runGroup('g3', 4, i => {
            const [w, b] = pairs[i].split(',');
            return {
                whiteDiff: w, blackDiff: b,
                openingFirstMove: OPENING_WHITE_FIRST_MOVES[i % OPENING_WHITE_FIRST_MOVES.length],
            };
        }, cfg => `${cfg.whiteDiff}白 vs ${cfg.blackDiff}黑`);
    }

    console.log(`\n本进程组 [${groups.join(',')}] 总耗时 ${(Date.now() - t0) / 1000 | 0}s`);
} else {
    console.log('用法: node ai-vs-ai.js sanity | smoke | full');
}
