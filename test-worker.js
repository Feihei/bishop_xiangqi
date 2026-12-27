// Worker 层自动化测试（P6 引入，用 `node test-worker.js` 运行，无任何依赖）。
//
// 通过 DOM 桩 + FakeWorker 加载 script.js 主线程分支，并用 VM 模拟无 document 的
// Worker 全局环境加载 script.js Worker 分支，覆盖 test-engine.js 无法触及的
// UI 调度/交互层：
//   1. Worker 分支消息协议（search → result/progress、requestId、stats）
//   2. 主线程异步调度：进度上报、过期结果作废、思考中重开终止、onerror 同步降级
//   3. P6 悔棋语义（思考中悔棋取消搜索；AI 应手后悔棋连撤两手）与切难度立即生效
//   4. 回归：动画/触发延迟窗口内悔棋，过期触发不得替玩家行棋
// 注意：onerror 同步降级用例放在最后（它会永久禁用 FakeWorker 通道）。
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SCRIPT = path.resolve(__dirname, 'script.js');
const code = fs.readFileSync(SCRIPT, 'utf8');
let passed = 0;
const failures = [];
function assert(cond, msg) {
    if (cond) { passed++; console.log('  ✓ ' + msg); }
    else { failures.push(msg); console.error('  ✗ ' + msg); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- Part 1: Worker 分支（VM 模拟 Worker 全局环境） ----------
async function testWorkerBranch() {
    console.log('== Part 1: Worker 分支消息协议 ==');
    const received = [];
    const sandbox = {
        importScripts: () => {},
        self: null,
        console: { log() {}, error() {} },
    };
    sandbox.self = {
        onmessage: null,
        postMessage: (m) => received.push(m),
    };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, { filename: 'script.js' });

    assert(typeof sandbox.self.onmessage === 'function', 'Worker 模式下 self.onmessage 已注册');
    assert(received.length === 0, '加载阶段不发送任何消息');

    const setup = vm.runInContext('initialSetup', sandbox);
    const board = setup.map(row => row.map(cell => (cell ? [cell[0], cell[1]] : null)));
    const snapshot = board.map(row => row.map(cell => (cell ? [cell[0], cell[1]] : null)));

    sandbox.self.onmessage({ data: {
        type: 'search', requestId: 1,
        board, currentPlayer: false, difficulty: 'medium',
        boardHistory: [snapshot],
    } });

    const result = received.filter(m => m.type === 'result');
    const progress = received.filter(m => m.type === 'progress');
    assert(result.length === 1, '返回恰好一条 result 消息');
    assert(result[0].requestId === 1, 'result 带正确 requestId');
    const move = result[0].move;
    assert(move && typeof move.fromRow === 'number', 'result.move 是合法走法对象');
    assert(board[move.fromRow][move.fromCol] && board[move.fromRow][move.fromCol][1] === false,
        '走法起点是黑方棋子（AI 执黑）');
    assert(result[0].stats && result[0].stats.depth >= 1 && result[0].stats.depth <= 4,
        'stats.depth 在 medium 预期范围 (实际 ' + (result[0].stats && result[0].stats.depth) + ')');
    assert(progress.length >= 1 && progress.every(p => p.requestId === 1),
        '搜索过程中上报了深度进度消息');
    assert(!received.some(m => m.type === 'error'), '正常路径无 error 消息');
}

// ---------- Part 2: 主线程异步调度 ----------
async function testMainThread() {
    console.log('== Part 2: 主线程 Worker 调度 / P6 悔棋与难度语义 ==');
    const elements = {};
    function makeStubEl(id) {
        const listeners = {};
        const classes = new Set();
        return {
            id, className: '', textContent: '', innerHTML: '',
            style: {}, dataset: {},
            classList: {
                add(c) { classes.add(c); },
                remove(c) { classes.delete(c); },
                contains(c) { return classes.has(c); },
            },
            addEventListener(type, cb) { (listeners[type] = listeners[type] || []).push(cb); },
            appendChild() {}, remove() {},
            querySelector: () => makeStubEl(),
            querySelectorAll: () => [],
            offsetWidth: 40, offsetLeft: 0, offsetTop: 0,
            __listeners: listeners,
        };
    }
    global.window = {};
    global.document = {
        addEventListener(type, cb) { global.__domReadyCb = cb; },
        getElementById(id) { return elements[id] = elements[id] || makeStubEl(id); },
        createElement: () => makeStubEl(),
        querySelector: () => makeStubEl(),
        querySelectorAll: () => [],
    };
    const workers = [];
    global.Worker = class FakeWorker {
        constructor(url) {
            this.url = url;
            this.terminated = false;
            workers.push(this);
        }
        postMessage(m) { this.sent = this.sent || []; this.sent.push(m); }
        terminate() { this.terminated = true; }
    };

    require(SCRIPT);
    global.__domReadyCb(); // initUI()

    const E = global.window.__bishopEngine;
    const G = E.gameState;
    assert(G.board[0][0] && G.board[9][0], 'initUI 后棋盘已初始化');

    // AI 执白 → 重开 → initBoard 自动触发 makeAIMove（500ms 后）
    G.aiColor = 'white';
    elements.restartBtn.__listeners.click[0]();
    await sleep(650);

    assert(workers.length === 1, 'AI 思考时创建了 Worker');
    assert(workers[0].url === 'script.js', 'Worker 脚本为 script.js');
    assert(G.aiThinking === true, '思考期间 aiThinking = true');
    const msg = workers[0].sent[workers[0].sent.length - 1];
    assert(msg && msg.type === 'search' && typeof msg.requestId === 'number',
        '发送 search 请求（requestId 递增）');
    const reqId1 = msg.requestId;
    assert(Array.isArray(msg.board) && msg.board.length === 10 && msg.board[0].length === 9,
        '消息携带 10x9 盘面快照');
    assert(msg.currentPlayer === true && msg.difficulty === 'medium',
        '消息携带行棋方与难度');
    assert(G.currentPlayer === true && G.aiColor === 'white', 'AI 执白先手自动思考');

    // 进度消息 → 状态栏更新
    workers[0].onmessage({ data: { type: 'progress', requestId: reqId1, depth: 2 } });
    assert(elements.statusText.textContent.includes('深度 2'), '进度消息更新状态栏');

    // 过期结果（requestId=0）被丢弃
    workers[0].onmessage({ data: { type: 'result', requestId: 0, move: null } });
    assert(G.aiThinking === true, '过期 requestId 的结果被丢弃');

    // 正常结果：白车 (9,0)→(8,0)（初始局面 (9,0) 是白方车）
    workers[0].onmessage({ data: { type: 'result', requestId: reqId1,
        move: { fromRow: 9, fromCol: 0, toRow: 8, toCol: 0 } } });
    assert(G.aiThinking === false, '结果落地后 aiThinking 立即复位');
    await sleep(400); // movePiece 有 300ms 移动动画后才更新棋盘状态（既有 UI 行为）
    assert(G.board[9][0] === null && G.board[8][0] && G.board[8][0][0] === 1 && G.board[8][0][1] === true,
        'AI 走子已落到主线程棋盘（白车 (9,0)→(8,0)）');
    assert(G.currentPlayer === false, '行棋方已切换到黑方');
    assert(G.historyIndex === 0, '走子已记入历史（initBoard 后从 -1 起算）');

    // 黑方也走一手，使 historyIndex=1，再验证悔棋
    G.aiColor = 'black'; // 此时黑方为 AI 执子方：这手黑棋相当于 AI 的应手
    workers[0].onmessage({ data: { type: 'result', requestId: reqId1,
        move: { fromRow: 0, fromCol: 0, toRow: 1, toCol: 0 } } });
    await sleep(400);
    assert(G.historyIndex === 1 && G.currentPlayer === true && G.aiThinking === false,
        '黑方走子已落地（historyIndex=1）');
    elements.undoBtn.__listeners.click[0](); // 上一手是黑方（AI 方）→ P6 连撤两手
    await sleep(0);
    assert(G.historyIndex === -1 && G.currentPlayer === true,
        'P6 悔棋新语义：撤到玩家上一步之前（连撤两手回初始局面）');
    assert(G.board[0][0] && G.board[0][0][0] === 1 && G.board[0][0][1] === false,
        '悔棋后黑车回到 (0,0)');

    // 第二次思考 → 思考中重开取消 → 迟到结果被丢弃
    G.aiColor = 'white';
    elements.restartBtn.__listeners.click[0]();
    await sleep(650);
    const w2 = workers[1];
    assert(w2 && !w2.terminated && G.aiThinking === true, '第二次搜索已启动');
    const reqId2 = w2.sent[w2.sent.length - 1].requestId;
    elements.restartBtn.__listeners.click[0](); // 思考中重开 → cancelAISearch
    assert(w2.terminated === true, '重开时 Worker 已被 terminate');
    assert(G.aiThinking === false, '取消后 aiThinking 复位');
    w2.onmessage({ data: { type: 'result', requestId: reqId2, move: null } });
    assert(G.aiThinking === false && G.historyIndex === -1 && G.gameOver === false,
        '取消后的迟到结果被丢弃（无走子、未误判终局）');

    // ---- T1: 思考中悔棋 = 取消搜索 + 撤到玩家行棋前 ----
    G.aiColor = 'white';
    elements.restartBtn.__listeners.click[0]();
    await sleep(650);
    const wA = workers[2];
    assert(wA && G.aiThinking === true, 'T1: AI 执白开局思考');
    wA.onmessage({ data: { type: 'result', requestId: wA.sent[0].requestId,
        move: { fromRow: 9, fromCol: 0, toRow: 8, toCol: 0 } } });
    await sleep(900); // 300ms 动画；轮到黑方玩家，无 AI 自动触发
    assert(G.historyIndex === 0 && G.currentPlayer === false, 'T1: AI 白车开局落地，轮到黑方');
    wA.onmessage({ data: { type: 'result', requestId: wA.sent[0].requestId,
        move: { fromRow: 0, fromCol: 0, toRow: 1, toCol: 0 } } });
    await sleep(900); // 300ms 动画 + 500ms 后自动触发 AI（白）思考（复用同一 Worker）
    assert(G.aiThinking === true && G.currentPlayer === true && wA.sent.length === 2,
        'T1: 黑方走子后 AI 自动开始思考（复用同一 Worker）');
    const histBefore = G.historyIndex;
    elements.undoBtn.__listeners.click[0](); // 思考中悔棋
    assert(wA.terminated === true, 'T1: 思考中悔棋已取消后台搜索');
    assert(G.aiThinking === false, 'T1: aiThinking 复位');
    assert(G.historyIndex === histBefore - 1 && G.currentPlayer === false,
        'T1: 只撤玩家黑方这手，悔棋后轮到玩家');
    assert(G.board[1][0] === null && G.board[0][0] && G.board[0][0][1] === false,
        'T1: 黑车回到 (0,0)，AI 白车应手保留在 (8,0)');

    // ---- T2: AI 应手落地后（非思考）悔棋 → 连撤两手回到玩家行棋前 ----
    G.gameMode = 'pvc';
    G.aiColor = 'black';
    const snap = (b) => b.map(row => row.map(c => (c ? [c[0], c[1]] : null)));
    const initSnap = snap(E.initialSetup);
    G.boardHistory = [snap(initSnap), snap(initSnap)];
    G.historyIndex = 1;
    G.moveHistory = [
        { fromRow: 9, fromCol: 0, toRow: 8, toCol: 0, pieceMoved: [1, true], captured: null },
        { fromRow: 0, fromCol: 0, toRow: 1, toCol: 0, pieceMoved: [1, false], captured: null },
    ];
    G.currentPlayer = true;
    G.aiThinking = false;
    const workersBeforeT2 = workers.length;
    elements.undoBtn.__listeners.click[0]();
    assert(G.historyIndex === -1 && G.currentPlayer === true,
        'T2: AI 应手后悔棋连撤两手，回到初始局面且轮到玩家（白）');
    assert(G.board[0][0] && G.board[0][0][0] === 1 && G.board[0][0][1] === false,
        'T2: 黑车回到 (0,0)');
    assert(G.board[9][0] && G.board[9][0][0] === 1 && G.board[9][0][1] === true,
        'T2: 白车回到 (9,0)');
    assert(workers.length === workersBeforeT2, 'T2: 非思考悔棋不创建/终止 Worker');

    // ---- T3: 思考中切难度 → 立即终止旧搜索并按新难度重搜 ----
    G.aiColor = 'white';
    elements.restartBtn.__listeners.click[0]();
    await sleep(650);
    const wC = workers[3];
    assert(wC && G.aiThinking === true, 'T3: AI 思考中');
    elements.hardBtn.__listeners.click[0](); // 思考中切到困难
    assert(wC.terminated === true, 'T3: 旧搜索已终止');
    const wD = workers[4];
    assert(wD && G.aiThinking === true, 'T3: 已按新难度重新发起搜索');
    const msgD = wD.sent[wD.sent.length - 1];
    assert(msgD.difficulty === 'hard', 'T3: 新搜索使用 hard 难度');
    assert(elements.statusText.textContent.includes('困难'), 'T3: 状态栏提示新难度');
    wD.onmessage({ data: { type: 'result', requestId: msgD.requestId,
        move: { fromRow: 9, fromCol: 0, toRow: 8, toCol: 0 } } });
    await sleep(400);
    assert(G.aiThinking === false && G.board[8][0] && G.board[8][0][1] === true,
        'T3: 新搜索结果正常落地');

    // ---- T4: 双人模式保持单步悔棋；模式按钮两态切换（P7）----
    G.aiColor = 'black';
    elements.modeBtn.__listeners.click[0](); // 人机 → 双人
    assert(G.gameMode === 'pvp', 'T4: 已切到双人模式');
    assert(elements.sidePanel.style.display === 'none', 'T4: 双人模式隐藏先后手面板');
    G.boardHistory = [snap(initSnap), snap(initSnap)];
    G.historyIndex = 1;
    G.moveHistory = [
        { fromRow: 9, fromCol: 0, toRow: 8, toCol: 0, pieceMoved: [1, true], captured: null },
        { fromRow: 0, fromCol: 0, toRow: 1, toCol: 0, pieceMoved: [1, false], captured: null },
    ];
    G.currentPlayer = true;
    elements.undoBtn.__listeners.click[0]();
    assert(G.historyIndex === 0 && G.currentPlayer === false, 'T4: 双人模式单步悔棋');
    elements.modeBtn.__listeners.click[0](); // 双人 → 人机（保留原先后手）
    assert(G.gameMode === 'pvc' && G.aiColor === 'black', 'T4: 恢复人机（保留原先后手设置）');
    assert(elements.sidePanel.style.display !== 'none', 'T4: 人机模式显示先后手面板');

    // ---- T4b: 先后手选择（P7）----
    assert(elements.humanFirstBtn.classList.contains('active') &&
        !elements.aiFirstBtn.classList.contains('active'), 'T4b: 默认「我先手」高亮');
    const workersBeforeSide = workers.length;
    elements.aiFirstBtn.__listeners.click[0](); // 切换 AI 先手
    assert(G.aiColor === 'white', 'T4b: 选择 AI 先手后 aiColor=white');
    assert(elements.aiFirstBtn.classList.contains('active') &&
        !elements.humanFirstBtn.classList.contains('active'), 'T4b: 「AI先手」按钮高亮');
    assert(G.historyIndex === -1 && G.currentPlayer === true && G.gameOver === false,
        'T4b: 切换先后手后重新开局，红方先行');
    await sleep(650);
    const wSide = workers[workersBeforeSide];
    assert(wSide && G.aiThinking === true, 'T4b: AI 先手（执红）自动开始思考');
    assert(wSide && wSide.sent[0].currentPlayer === true, 'T4b: 搜索请求行棋方为红方');
    elements.aiFirstBtn.__listeners.click[0](); // 重复点击当前选项
    assert(G.aiThinking === true && workers.length === workersBeforeSide + 1,
        'T4b: 重复点击当前先后手不重开对局');
    elements.humanFirstBtn.__listeners.click[0](); // 思考中切回我先手
    assert(G.aiColor === 'black' && G.aiThinking === false && wSide.terminated === true,
        'T4b: 思考中切回我先手，取消搜索并重开');
    assert(elements.humanFirstBtn.classList.contains('active') &&
        !elements.aiFirstBtn.classList.contains('active'), 'T4b: 「我先手」按钮高亮');
    await sleep(650);
    assert(G.aiThinking === false && G.historyIndex === -1,
        'T4b: 我先手重开后不触发 AI');

    // ---- T4c: AI 先手（玩家执黑）下的悔棋语义 ----
    elements.aiFirstBtn.__listeners.click[0]();
    await sleep(650);
    const wB = workers[workers.length - 1];
    assert(wB && G.aiThinking === true, 'T4c: AI 先手开局思考');
    wB.onmessage({ data: { type: 'result', requestId: wB.sent[0].requestId,
        move: { fromRow: 9, fromCol: 0, toRow: 8, toCol: 0 } } }); // AI 红车开局
    await sleep(400);
    assert(G.historyIndex === 0 && G.currentPlayer === false, 'T4c: AI 开局落地，轮到玩家（黑）');
    elements.undoBtn.__listeners.click[0](); // 玩家尚未走子
    assert(G.historyIndex === 0 && G.currentPlayer === false, 'T4c: 玩家未走子时悔棋不生效');
    E.movePiece(0, 0, 1, 0); // 玩家黑车 (0,0)→(1,0)
    await sleep(900); // 动画 300ms + 延迟 500ms → AI 思考
    assert(G.aiThinking === true && G.currentPlayer === true, 'T4c: 玩家走子后 AI 自动思考');
    elements.undoBtn.__listeners.click[0](); // 思考中悔棋
    assert(G.aiThinking === false && wB.terminated === true, 'T4c: 思考中悔棋取消搜索');
    assert(G.historyIndex === 0 && G.currentPlayer === false,
        'T4c: 撤回玩家这手，AI 开局保留，仍轮到玩家（黑）');
    E.movePiece(0, 0, 1, 0); // 玩家再走一手
    await sleep(900);
    const wB2 = workers[workers.length - 1];
    assert(wB2 && wB2 !== wB && G.aiThinking === true, 'T4c: AI 重新开始思考');
    wB2.onmessage({ data: { type: 'result', requestId: wB2.sent[0].requestId,
        move: { fromRow: 8, fromCol: 0, toRow: 7, toCol: 0 } } }); // AI 应手
    await sleep(400);
    assert(G.historyIndex === 2 && G.currentPlayer === false, 'T4c: AI 应手落地');
    elements.undoBtn.__listeners.click[0](); // 应手后悔棋 → 连撤两手
    assert(G.historyIndex === 0 && G.currentPlayer === false,
        'T4c: 应手后悔棋连撤两手，回到 AI 开局后轮到玩家（黑）');
    elements.humanFirstBtn.__listeners.click[0](); // 恢复我先手（AI 执黑）供后续用例使用
    assert(G.aiColor === 'black' && G.gameMode === 'pvc', 'T4c: 恢复我先手（AI 执黑）');
    await sleep(50);

    // ---- T6: 用户报告回归——动画/触发延迟窗口内悔棋，过期触发不得替玩家行棋 ----
    // 复现：AI执黑、玩家白方。白方走子 → 动画 300ms 后排程 500ms 延迟触发 →
    // 旧代码在触发开火前悔棋，触发仍会以"当前行棋方=白方"搜索并落子（AI 帮白棋走）。
    elements.restartBtn.__listeners.click[0](); // 白先手，AI 执黑不触发
    await sleep(50);
    const workersBeforeT6 = workers.length;
    E.movePiece(9, 0, 8, 0); // 玩家白车 (9,0)→(8,0)
    await sleep(900);        // 动画 + 延迟触发 → AI（黑）开始思考
    const wF = workers[workersBeforeT6];
    assert(wF && G.aiThinking === true && G.currentPlayer === false,
        'T6: 白方走子后 AI（黑）开始思考');
    wF.onmessage({ data: { type: 'result', requestId: wF.sent[0].requestId,
        move: { fromRow: 0, fromCol: 0, toRow: 1, toCol: 0 } } }); // AI 应手：黑车 (0,0)→(1,0)
    await sleep(400);
    assert(G.historyIndex === 1 && G.currentPlayer === true, 'T6: AI 应手落地，轮到白方');
    E.movePiece(9, 8, 8, 8); // 玩家白车 (9,8)→(8,8)，进入动画 + 触发延迟窗口
    await sleep(350);        // 动画已结束、触发尚未开火（用户怀疑的窗口）
    assert(G.historyIndex === 2 && G.currentPlayer === false, 'T6: 白方第二手落地，轮到黑方');
    elements.undoBtn.__listeners.click[0](); // 窗口内悔棋
    assert(G.historyIndex === 1 && G.currentPlayer === true,
        'T6: 悔棋撤回玩家第二手，轮到白方');
    assert(G.board[8][8] === null && G.board[9][8] && G.board[9][8][1] === true,
        'T6: 白车回到 (9,8)');
    await sleep(1000); // 越过原触发排程点（第二手后约 800ms）
    assert(workers.length === workersBeforeT6 + 1 && G.aiThinking === false,
        'T6: 过期触发已作废，没有发起任何 AI 搜索');
    assert(G.board[9][8] && G.board[9][8][1] === true && G.board[8][8] === null,
        'T6: AI 没有替白棋走子');
    assert(G.currentPlayer === true && G.historyIndex === 1, 'T6: 仍轮到白方（玩家）');

    // ---- T7: 玩家走子后 AI 思考中悔棋（含白车第二步场景）----
    E.movePiece(9, 8, 8, 8); // 再走白车 → 触发 AI（黑）
    await sleep(900);
    assert(G.aiThinking === true && G.currentPlayer === false && wF.sent.length === 2,
        'T7: AI 开始思考（复用同一 Worker）');
    elements.undoBtn.__listeners.click[0](); // 思考中悔棋
    assert(wF.terminated === true && G.aiThinking === false, 'T7: 后台搜索已取消');
    assert(G.historyIndex === 1 && G.currentPlayer === true,
        'T7: 撤回玩家这手，AI 应手保留，轮到白方');
    await sleep(900);
    assert(G.historyIndex === 1 && G.currentPlayer === true && G.aiThinking === false,
        'T7: 没有迟到的 AI 走子落地');

    // ---- T8: 悔棋后玩家再走子，游戏正常继续 ----
    E.movePiece(9, 8, 8, 8);
    await sleep(900);
    const wH = workers[workersBeforeT6 + 1]; // T7 复用了 wF 未新建，新实例顺延一位
    assert(wH && G.aiThinking === true && G.currentPlayer === false,
        'T8: 悔棋后玩家再走子，AI 正常触发');
    wH.onmessage({ data: { type: 'result', requestId: wH.sent[0].requestId,
        move: { fromRow: 0, fromCol: 1, toRow: 2, toCol: 0 } } }); // AI 马 (0,1)→(2,0)
    await sleep(400);
    assert(G.board[2][0] && G.board[2][0][0] === 2 && G.board[2][0][1] === false,
        'T8: AI 马正常落地');
    elements.restartBtn.__listeners.click[0](); // 清场

    // ---- T5: onerror 同步降级（放最后：会永久禁用 Worker 通道）----
    G.aiColor = 'white';
    elements.restartBtn.__listeners.click[0]();
    await sleep(650);
    const wE = workers[workers.length - 1];
    const nBeforeT5 = workers.length;
    assert(wE && G.aiThinking === true, 'T5: 降级前搜索已启动');
    wE.onerror(new Error('simulated load failure'));
    assert(G.aiThinking === true, 'T5: onerror 后等待同步降级搜索');
    let okT5 = false;
    for (let i = 0; i < 50 && !okT5; i++) { // 轮询等待：30ms 退避 + medium 搜索 + 300ms 动画
        await sleep(100);
        okT5 = G.aiThinking === false && G.historyIndex === 0 && G.currentPlayer === false;
    }
    assert(okT5, 'T5: 同步降级搜索落子完成');
    assert(workers.length === nBeforeT5, 'T5: 降级后不再创建新 Worker');
    G.aiColor = 'black';
}

(async () => {
    try {
        await testWorkerBranch();
        await testMainThread();
    } catch (e) {
        failures.push('异常中断: ' + (e && e.stack || e));
        console.error(e && e.stack || e);
    }
    console.log('========================================');
    console.log(`总计：${passed} 项断言通过，${failures.length} 项失败`);
    if (failures.length) {
        failures.forEach(f => console.error('  ✗ ' + f));
        process.exit(1);
    }
    console.log('全部通过 ✓');
})();
