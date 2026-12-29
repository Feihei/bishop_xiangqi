// P6 架构说明：本文件同时作为主线程脚本与 Web Worker 脚本（见文件末尾入口分发）。
// - 浏览器主线程：DOMContentLoaded 后执行 initUI()，棋盘渲染与交互都在主线程；
// - Worker 线程：环境无 document（typeof importScripts === 'function'）时走消息处理
//   分支，在后台线程执行 findBestMove，消除搜索期间 UI 冻结。
// 测试（test-engine.js / bench.js / ai-vs-ai.js）仍通过 DOM 桩在 Node 中加载本文件，
// 与浏览器走同一 initUI 分支，window.__bishopEngine 钩子保持不变。
//
// 游戏状态
const gameState = {
        board: [],
        currentPlayer: true, // true为白方，false为黑方
        selectedPiece: null,
        gameOver: false,
        possibleMoves: [],
        boardHistory: [], // 历史走棋记录
        historyIndex: -1,
        maxHistorySize: 1000,
        repetitionCount: new Map(), 
        gameMode: 'pvc',
        aiColor: 'black', // P5：人机对战中 AI 的执子方（'black' | 'white'），negamax 化后支持执白
        aiThinking: false,
        aiDifficulty: 'medium',
        aiDepths: { easy: 2, medium: 4, hard: 6 }, // P4：搜索提速后上调（5 秒墙钟兜底）
    };

    // 棋子类型定义
    const PIECE_TYPES = {
        KING: 0,      // 帅/将
        ROOK: 1,      // 车
        KNIGHT: 2,    // 马
        CANNON: 3,    // 炮
        BISHOP: 4,    // 象/相
        ADVISOR: 5,     // 士
        PAWN: 6       // 兵/卒
    };

    // 棋子显示字符
    const pieceChars = {
        [PIECE_TYPES.KING]: { true: '帅', false: '将' },
        [PIECE_TYPES.ROOK]: { true: '車', false: '車' },
        [PIECE_TYPES.KNIGHT]: { true: '馬', false: '馬' },
        [PIECE_TYPES.CANNON]: { true: '炮', false: '炮' },
        [PIECE_TYPES.BISHOP]: { true: '相', false: '象' },
        [PIECE_TYPES.ADVISOR]: { true: '士', false: '士' },
        [PIECE_TYPES.PAWN]: { true: '兵', false: '卒' }
    };
    
    // 棋子基本价值（P5：整体 ×3 重新校准量纲——原版位置价值表最大 5 分与兵=1 同量纲，
    // 位置分可压倒子力分（士的位置分 3 > 士本值 2）。×3 后位置占比：
    // 车 4/27≈15%、马 3/12=25%、炮 4/13.5≈30%、象 5/12≈42%、士 3/6=50%、兵 5/3≈167%
    // （兵冲到底线附近位置分高于本值属于刻意设计：兵的价值随推进大幅增长）。
    const pieceValues = [
        300,    // KING（王不会被吃，此值只影响 SEE 排序与 delta 剪枝）
        27,     // ROOK
        12,     // KNIGHT
        13.5,   // CANNON
        12,     // BISHOP
        6,      // ADVISOR
        3       // PAWN
    ];

    // 棋子初始布局
    const initialSetup = [
        // 黑方
        [[PIECE_TYPES.ROOK, false], [PIECE_TYPES.KNIGHT, false], [PIECE_TYPES.BISHOP, false], [PIECE_TYPES.ADVISOR, false], [PIECE_TYPES.KING, false], [PIECE_TYPES.ADVISOR, false], [PIECE_TYPES.KNIGHT, false], [PIECE_TYPES.BISHOP, false], [PIECE_TYPES.ROOK, false]],
        [null, null, null, null, null, null, null, null, null],
        [null, [PIECE_TYPES.CANNON, false], null, null, null, null, null, [PIECE_TYPES.CANNON, false], null],
        [[PIECE_TYPES.PAWN, false], null, [PIECE_TYPES.PAWN, false], null, [PIECE_TYPES.PAWN, false], null, [PIECE_TYPES.PAWN, false], null, [PIECE_TYPES.PAWN, false]],
        [null, null, null, null, null, null, null, null, null],
        [null, null, null, null, null, null, null, null, null],
        // 白方
        [[PIECE_TYPES.PAWN, true], null, [PIECE_TYPES.PAWN, true], null, [PIECE_TYPES.PAWN, true], null, [PIECE_TYPES.PAWN, true], null, [PIECE_TYPES.PAWN, true]],
        [null, [PIECE_TYPES.CANNON, true], null, null, null, null, null, [PIECE_TYPES.CANNON, true], null],
        [null, null, null, null, null, null, null, null, null],
        [[PIECE_TYPES.ROOK, true], [PIECE_TYPES.BISHOP, true], [PIECE_TYPES.KNIGHT, true], [PIECE_TYPES.ADVISOR, true], [PIECE_TYPES.KING, true], [PIECE_TYPES.ADVISOR, true], [PIECE_TYPES.BISHOP, true], [PIECE_TYPES.KNIGHT, true], [PIECE_TYPES.ROOK, true]]
    ];

    // UI 元素引用（P6：由 initUI() 在 DOMContentLoaded 后赋值；Worker 线程不初始化，保持 null）
    let chessboard = null;
    let statusText = null;
    let currentPlayerText = null;
    let turnIndicator = null;
    let gameModeText = null;
    let modeBtn = null;
    let easyBtn = null;
    let mediumBtn = null;
    let hardBtn = null;
    let humanFirstBtn = null;
    let aiFirstBtn = null;
    let sidePanel = null;

    // 手绘主题回合指示色（与 style.css 的 --ink-red/--ink-black 对应）：白方画红笔、黑方画黑笔
    const INK_WHITE = '#a32114';
    const INK_BLACK = '#17140f';

    // 深拷贝棋盘。board 是 10×9 数组，元素为 null 或 [type, isWhite]。
    // 比 JSON.parse(JSON.stringify()) 快——避免序列化开销，直接逐格拷贝小数组。
    function cloneBoard(src) {
        const dst = new Array(10);
        for (let r = 0; r < 10; r++) {
            const srcRow = src[r];
            const dstRow = new Array(9);
            for (let c = 0; c < 9; c++) {
                const cell = srcRow[c];
                dstRow[c] = cell ? [cell[0], cell[1]] : null;
            }
            dst[r] = dstRow;
        }
        return dst;
    }

    // P5：AI 执子方判断（negamax 化后 AI 可执白）。双人模式返回 false。
    function isAISide(isWhite) {
        return gameState.gameMode === 'pvc' &&
            gameState.aiColor === (isWhite ? 'white' : 'black');
    }

    // 初始化棋盘
    function initBoard() {
        gameState.board = cloneBoard(initialSetup);
        gameState.currentPlayer = true;
        gameState.selectedPiece = null;
        gameState.gameOver = false;
        gameState.moveHistory = [];
        gameState.possibleMoves = [];
        gameState.historyIndex = -1;
        gameState.repetitionCount.clear();
        gameState.aiThinking = false;
        cancelAISearch(); // P6：重开/切模式时终止后台搜索，作废未返回的结果
        
        // P7：AI 先手（AI 执红）时直接提示 AI 思考中，不闪现"红方回合，请走棋"误导玩家
        if (isAISide(gameState.currentPlayer)) {
            statusText.textContent = 'AI先行，思考中...';
            currentPlayerText.textContent = '红方回合（AI）';
        } else {
            statusText.textContent = '红方回合，请走棋';
            currentPlayerText.textContent = '红方回合';
        }
        turnIndicator.style.background = INK_WHITE;

        // 模式标签与按钮文案（P7：模式按钮只切人机/双人；先后手由先后手选择面板控制）
        gameModeText.textContent = gameState.gameMode === 'pvp' ? '双人对战'
            : (gameState.aiColor === 'white' ? '人机对战（AI执红）' : '人机对战（AI执黑）');
        modeBtn.textContent = gameState.gameMode === 'pvp' ? '切换为人机对战' : '切换为双人对战';
        updateSideUI();

        // 创建棋盘格子
        chessboard.innerHTML = '';
        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const cell = document.createElement('div');
                cell.className = `cell ${(row + col) % 2 === 0 ? 'white-cell' : 'black-cell'}`;
                cell.dataset.row = row;
                cell.dataset.col = col;
                cell.addEventListener('click', handleCellClick);
                chessboard.appendChild(cell);
            }
        }

        // 使用放置初始棋子
        updateBoard();
    
        // 获取棋盘格子的尺寸
        const firstCell = document.querySelector('.cell');
        const cellSize = firstCell.offsetWidth;

        // 上方九宫格外边框
        const topPalaceBorder = document.createElement('div');
        topPalaceBorder.className = 'palace-border';
        topPalaceBorder.style.top = '0px';
        topPalaceBorder.style.left = `${3 * cellSize}px`; // 3 * cellSize
        topPalaceBorder.style.width = `${3 * cellSize}px`; // 3 * cellSize
        topPalaceBorder.style.height = `${3 * cellSize}px`; // 3 * cellSize
        chessboard.appendChild(topPalaceBorder);
        
        // 下方九宫格外边框
        const bottomPalaceBorder = document.createElement('div');
        bottomPalaceBorder.className = 'palace-border';
        bottomPalaceBorder.style.top = `${7 * cellSize}px`; // 7 * cellSize
        bottomPalaceBorder.style.left = `${3 * cellSize}px`; // 3 * cellSize
        bottomPalaceBorder.style.width = `${3 * cellSize}px`; // 3 * cellSize
        bottomPalaceBorder.style.height = `${3 * cellSize}px`; // 3 * cellSize
        chessboard.appendChild(bottomPalaceBorder);
        
        // 创建河界标识（只在第5行底部显示）
        const riverHighlight = document.createElement('div');
        riverHighlight.className = 'river-highlight';
        riverHighlight.style.top = `${5 * cellSize}px`; // 5 * cellSize
        riverHighlight.style.left = '0px';
        riverHighlight.style.width = `${9 * cellSize}px`; // 9 * cellSize
        chessboard.appendChild(riverHighlight);
        
        // 清除走子提示标记
        clearMoveIndicators();

        // 如果轮到 AI 执子的一方走棋，则触发AI移动（P5：支持 AI 执白先手）
        if (isAISide(gameState.currentPlayer)) {
            // P6：记录排程时的行棋方与局面位置，触发时校验，悔棋/重开可作废本次排程
            scheduleAIMove(500, { player: gameState.currentPlayer, historyIndex: gameState.historyIndex });
        }
    }
    
    // 创建棋子元素
    function createPieceElement(piece, row, col) {
        if (!piece) return null;
        
        const [type, isWhite] = piece;
        const pieceElement = document.createElement('div');
        const player = isWhite ? 'white' : 'black';
        pieceElement.className = `piece ${player}`;
        pieceElement.textContent = pieceChars[type][isWhite];
        pieceElement.dataset.piece = `${type}_${isWhite}`;
        pieceElement.dataset.row = row;
        pieceElement.dataset.col = col;
        pieceElement.addEventListener('click', handlePieceClick);
        return pieceElement;
    }

    // 更新棋盘显示
    // 更新棋盘显示
    // changedCells（可选）：仅更新变化的格子数组 [{row, col}, ...]，增量更新，更快。
    // 不传则全量重建（用于初始化、悔棋等场景）。
    function updateBoard(changedCells) {
        if (changedCells && changedCells.length > 0) {
            // 增量更新：只刷新变化的格子
            for (const { row, col } of changedCells) {
                const cell = document.querySelector(`.cell[data-row="${row}"][data-col="${col}"]`);
                if (!cell) continue;
                // 移除该格子内的棋子 DOM
                const existing = cell.querySelector('.piece');
                if (existing) existing.remove();
                // 如果有新棋子，创建并放置
                const piece = gameState.board[row][col];
                if (piece) {
                    cell.appendChild(createPieceElement(piece, row, col));
                }
            }
        } else {
            // 全量重建
            document.querySelectorAll('.piece').forEach(piece => piece.remove());
            for (let row = 0; row < 10; row++) {
                for (let col = 0; col < 9; col++) {
                    const piece = gameState.board[row][col];
                    if (piece) {
                        const cell = document.querySelector(`.cell[data-row="${row}"][data-col="${col}"]`);
                        cell.appendChild(createPieceElement(piece, row, col));
                    }
                }
            }
        }
    }

    // 切换游戏模式（P7：两态切换 人机对战 ↔ 双人对战）
    // 人机对战的先后手（AI 执子方）由独立的先后手选择面板控制，切换模式时保留上次选择。
    // 模式按钮监听在 initUI() 中绑定（P6）
    function switchGameMode() {
        gameState.gameMode = gameState.gameMode === 'pvc' ? 'pvp' : 'pvc';
        initBoard();
    }

    // 先后手选择面板显隐与高亮（P7）：仅人机对战显示；AI 执黑 = 我先手，AI 执红 = AI 先手
    function updateSideUI() {
        sidePanel.style.display = gameState.gameMode === 'pvc' ? '' : 'none';
        humanFirstBtn.classList.remove('active');
        aiFirstBtn.classList.remove('active');
        (gameState.aiColor === 'white' ? aiFirstBtn : humanFirstBtn).classList.add('active');
    }

    // 选择先后手（P7，仅人机对战）：aiFirst=true 表示 AI 先手（AI 执红），false 表示我先手（我执红）。
    // 切换会重新开局（AI 先手时由 initBoard 自动触发 AI 思考）；点击当前已生效的选项不重开，
    // 避免误触清空进行中的棋局。
    function setFirstHand(aiFirst) {
        if (gameState.gameMode !== 'pvc') return;
        const target = aiFirst ? 'white' : 'black';
        if (gameState.aiColor === target) return;
        gameState.aiColor = target;
        initBoard();
    }
    
    // 处理棋子点击
    function handlePieceClick(event) {
        if (gameState.gameOver) return;
        
        // 如果是人机对战模式且AI正在思考，禁用点击
        // AI 回合且正在思考时禁用点击（P5：AI 可能执白或执黑）
        if (gameState.aiThinking && isAISide(gameState.currentPlayer)) return;
        
        event.stopPropagation();
        const pieceElement = event.target;
        const [type, isWhite] = gameState.board[pieceElement.dataset.row][pieceElement.dataset.col];
        const player = isWhite ? 'white' : 'black';
        const row = parseInt(pieceElement.dataset.row);
        const col = parseInt(pieceElement.dataset.col);
        
        // 如果已经有选中的棋子
        if (gameState.selectedPiece) {
            // 检查是否点击了可被吃的棋子
            const isMoveValid = gameState.possibleMoves.some(move => 
                move[0] === row && move[1] === col
            );
            
            if (isMoveValid && isWhite !== gameState.currentPlayer) {
                // 执行吃子操作
                movePiece(gameState.selectedPiece.row, gameState.selectedPiece.col, row, col);
                return;
            }
            
            // 如果点击的是自己的棋子，切换选中状态
            if (isWhite === gameState.currentPlayer) {
                // 清除之前的选择
                clearSelection();
                
                // 选中当前棋子
                pieceElement.classList.add('selected');
                gameState.selectedPiece = {
                    element: pieceElement,
                    piece: [type, isWhite],
                    row: row,
                    col: col
                };
                
                // 显示可行走位置
                showPossibleMoves(row, col, type, isWhite);
                return;
            }
        }
        
        // 只能选择当前玩家的棋子
        if (isWhite !== gameState.currentPlayer) return;
        
        // 清除之前的选择
        clearSelection();
        
        // 选中当前棋子
        pieceElement.classList.add('selected');
        gameState.selectedPiece = {
            element: pieceElement,
            piece: [type, isWhite],
            row: row,
            col: col
        };
        
        // 显示可行走位置
        showPossibleMoves(row, col, type, isWhite);
    }
    
    // 处理格子点击
    function handleCellClick(event) {
        if (gameState.gameOver || !gameState.selectedPiece) return;
        
        // 如果是人机对战模式且AI正在思考，禁用点击
        if (gameState.aiThinking && isAISide(gameState.currentPlayer)) return;
        
        const cell = event.currentTarget;
        const row = parseInt(cell.dataset.row);
        const col = parseInt(cell.dataset.col);
        
        // 检查是否是可行走位置
        const isMoveValid = gameState.possibleMoves.some(move => 
            move[0] === row && move[1] === col
        );
        
        if (!isMoveValid) return;
        
        // 执行移动
        const [selectedType, selectedIsWhite] = gameState.selectedPiece.piece;
        movePiece(gameState.selectedPiece.row, gameState.selectedPiece.col, row, col);
    }
    
    // 攻击检测已并入下方 isSquareAttacked（P4：反向射线扫描，从目标格向外找攻击者，
    // 替代 P2 的全盘扫描 + canPieceAttack 系列，速度提升数倍，是搜索深度的关键）。

    // 棋子基础移动规则
    // P5：走法生成的静态偏移表（避免每次调用分配数组与闭包）
    // 马：[dr, dc, legDr, legDc] 平铺 × 8（腿格 = 长轴方向贴身一格）
    const KNIGHT_OFFSETS = [
        -2, -1, -1, 0,  -2, 1, -1, 0,
        -1, -2, 0, -1,  -1, 2, 0, 1,
        1, -2, 0, -1,   1, 2, 0, 1,
        2, -1, 1, 0,    2, 1, 1, 0
    ];
    const BISHOP_DIRS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    const ADVISOR_OFFSETS = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
    const KING_OFFSETS = [[-1, 0], [1, 0], [0, -1], [0, 1]];

    function getBasicMoves(row, col, piece) {
        const moves = [];
        const [type, isWhite] = piece;
        
        switch (type) {
            case PIECE_TYPES.ROOK: // 车
                // 水平方向
                for (let c = col - 1; c >= 0; c--) {
                    if (!addMoveIfValid(row, c, isWhite, moves)) break;
                }
                for (let c = col + 1; c < 9; c++) {
                    if (!addMoveIfValid(row, c, isWhite, moves)) break;
                }
                // 垂直方向
                for (let r = row - 1; r >= 0; r--) {
                    if (!addMoveIfValid(r, col, isWhite, moves)) break;
                }
                for (let r = row + 1; r < 10; r++) {
                    if (!addMoveIfValid(r, col, isWhite, moves)) break;
                }
                break;
                
            case PIECE_TYPES.KNIGHT: // 马
                // P5：静态偏移表平铺循环（原版每次调用分配 8 元素数组 + forEach 闭包）
                for (let k = 0; k < 8; k++) {
                    const base = k << 2;
                    const r = row + KNIGHT_OFFSETS[base];
                    const c = col + KNIGHT_OFFSETS[base + 1];
                    if (r < 0 || r >= 10 || c < 0 || c >= 9) continue;
                    // 检查蹩马腿
                    if (gameState.board[row + KNIGHT_OFFSETS[base + 2]][col + KNIGHT_OFFSETS[base + 3]] === null) {
                        addMoveIfValid(r, c, isWhite, moves);
                    }
                }
                break;
                
            case PIECE_TYPES.BISHOP: // 象（国际象棋主教走法：对角线无距离限制，可过河。非传统中国象棋"象不过河"规则。）
                // 四个斜线方向（P5：静态方向表 + 循环）
                for (let d = 0; d < 4; d++) {
                    const dr = BISHOP_DIRS[d][0], dc = BISHOP_DIRS[d][1];
                    for (let i = 1; i < 9; i++) {
                        const r = row + dr * i;
                        const c = col + dc * i;
                        
                        if (r < 0 || r >= 10 || c < 0 || c >= 9) break;
                        
                        if (!addMoveIfValid(r, c, isWhite, moves)) break;
                    }
                }
                break;
                
            case PIECE_TYPES.ADVISOR: // 士
                for (let d = 0; d < 4; d++) {
                    const r = row + ADVISOR_OFFSETS[d][0], c = col + ADVISOR_OFFSETS[d][1];
                    if (r >= 0 && r < 10 && c >= 3 && c <= 5) {
                        if (isWhite && r >= 7) {
                            addMoveIfValid(r, c, isWhite, moves);
                        } else if (!isWhite && r <= 2) {
                            addMoveIfValid(r, c, isWhite, moves);
                        }
                    }
                }
                break;
                

            case PIECE_TYPES.KING: // 将帅
                for (let d = 0; d < 4; d++) {
                    const r = row + KING_OFFSETS[d][0], c = col + KING_OFFSETS[d][1];
                    if (r >= 0 && r < 10 && c >= 3 && c <= 5) {
                        if (isWhite && r >= 7) {
                            addMoveIfValid(r, c, isWhite, moves);
                        } else if (!isWhite && r <= 2) {
                            addMoveIfValid(r, c, isWhite, moves);
                        }
                    }
                }
                
                // 将帅对脸规则
                for (let r = row - 1; r >= 0; r--) {
                    const targetPiece = gameState.board[r][col];
                    if (targetPiece) {
                        if (targetPiece[0] === PIECE_TYPES.KING && targetPiece[1] !== isWhite) {
                            let hasPieceBetween = false;
                            for (let i = row - 1; i > r; i--) {
                                if (gameState.board[i][col]) {
                                    hasPieceBetween = true;
                                    break;
                                }
                            }
                            if (!hasPieceBetween) {
                                moves.push([r, col]);
                            }
                        }
                        break;
                    }
                }
                break;
                
            case PIECE_TYPES.CANNON: // 炮
                // 水平方向
                let hasJumped = false;
                for (let c = col - 1; c >= 0; c--) {
                    if (!processCannonMove(row, c, isWhite, moves, hasJumped)) {
                        if (gameState.board[row][c]) hasJumped = true;
                    } else {
                        break;
                    }
                }
                
                hasJumped = false;
                for (let c = col + 1; c < 9; c++) {
                    if (!processCannonMove(row, c, isWhite, moves, hasJumped)) {
                        if (gameState.board[row][c]) hasJumped = true;
                    } else {
                        break;
                    }
                }
                
                // 垂直方向
                hasJumped = false;
                for (let r = row - 1; r >= 0; r--) {
                    if (!processCannonMove(r, col, isWhite, moves, hasJumped)) {
                        if (gameState.board[r][col]) hasJumped = true;
                    } else {
                        break;
                    }
                }
                
                hasJumped = false;
                for (let r = row + 1; r < 10; r++) {
                    if (!processCannonMove(r, col, isWhite, moves, hasJumped)) {
                        if (gameState.board[r][col]) hasJumped = true;
                    } else {
                        break;
                    }
                }
                break;
                
            case PIECE_TYPES.PAWN: // 兵/卒
                // P5：直接调用（原版每次调用分配 pawnMoves 数组 + forEach 闭包）
                if (isWhite) {
                    // 白方向上移动
                    if (row - 1 >= 0) addMoveIfValid(row - 1, col, isWhite, moves);
                    if (row <= 4) { // 过河后可以左右移动
                        if (col - 1 >= 0) addMoveIfValid(row, col - 1, isWhite, moves);
                        if (col + 1 < 9) addMoveIfValid(row, col + 1, isWhite, moves);
                    }
                } else {
                    // 黑方向下移动
                    if (row + 1 < 10) addMoveIfValid(row + 1, col, isWhite, moves);
                    if (row >= 5) { // 过河后可以左右移动
                        if (col - 1 >= 0) addMoveIfValid(row, col - 1, isWhite, moves);
                        if (col + 1 < 9) addMoveIfValid(row, col + 1, isWhite, moves);
                    }
                }
                break;
        }
        return moves;
    }
    
    // 炮的特殊移动处理
    function processCannonMove(row, col, isWhite, moves, hasJumped) {
        if (row < 0 || row >= 10 || col < 0 || col >= 9) return true;
        
        const targetPiece = gameState.board[row][col];
        
        if (!hasJumped) {
            if (targetPiece) {
                // 遇到棋子后设置hasJumped为true，但该位置不能吃子
                return false;
            }
            moves.push([row, col]);
            return false;
        } else {
            // 已经跳跃过，只能吃子
            if (targetPiece) {
                // 跳过炮架后遇到敌方棋子，可吃子；遇到己方棋子则停止
                if (targetPiece[1] !== isWhite) {
                    moves.push([row, col]);
                }
                return true; // 无论是否吃子，遇到棋子后停止该方向搜索
            }
            // 跳过炮架后遇到空格，继续搜索但不可吃子
            return false;
        }
    }
    
    // 辅助函数：添加有效移动
    function addMoveIfValid(row, col, isWhite, moves) {
        if (row < 0 || row >= 10 || col < 0 || col >= 9) return false;
        
        const targetPiece = gameState.board[row][col];
        // 如果目标位置为空或是敌方棋子，可以移动
        if (!targetPiece || targetPiece[1] !== isWhite) {
            moves.push([row, col]);
        }
        
        // 如果目标位置有棋子（无论是己方还是敌方），停止在该方向继续搜索
        return targetPiece === null;
    }
    
    // 辅助函数：检查移动后是否会被将军
    // kingPosHint（可选）：搜索路径传入缓存的王位置 {row, col}，避免全盘找王。
    //   注意：若走的就是王本身，hint 是走之前的旧位置，需用 (toRow, toCol) 作为新位置。
    function wouldBeInCheck(fromRow, fromCol, toRow, toCol, isWhite, kingPosHint) {
        // 保存原始状态
        const originalPiece = gameState.board[toRow][toCol];
        const movingPiece = gameState.board[fromRow][fromCol];

        // 模拟移动
        gameState.board[toRow][toCol] = movingPiece;
        gameState.board[fromRow][fromCol] = null;

        // 确定己方将/帅位置
        let kingPos;
        if (kingPosHint) {
            // 搜索路径：用缓存。若走的棋子是王本身，新位置是 (toRow, toCol)
            if (movingPiece[0] === PIECE_TYPES.KING) {
                kingPos = { row: toRow, col: toCol };
            } else {
                kingPos = kingPosHint;
            }
        } else {
            // UI 路径：全盘找王
            kingPos = null;
            for (let row = 0; row < 10; row++) {
                for (let col = 0; col < 9; col++) {
                    const piece = gameState.board[row][col];
                    if (piece && piece[0] === PIECE_TYPES.KING && piece[1] === isWhite) {
                        kingPos = { row, col };
                        break;
                    }
                }
                if (kingPos) break;
            }
        }

        // 检查是否被将军
        let inCheck = false;
        if (kingPos) {
            inCheck = isSquareAttacked(kingPos.row, kingPos.col, isWhite);
        }

        // 恢复原始状态
        gameState.board[fromRow][fromCol] = movingPiece;
        gameState.board[toRow][toCol] = originalPiece;

        return inCheck;
    }

    // 获取合法移动位置（过滤被将军走法）
    // kingPosHint（可选）：搜索路径透传给 wouldBeInCheck 的缓存王位置。
    function getPossibleMoves(row, col, type, isWhite, kingPosHint) {
        const moves = getBasicMoves(row, col, [type, isWhite]);
        // 过滤掉会导致己方被将军的移动
        return moves.filter(move => !wouldBeInCheck(row, col, move[0], move[1], isWhite, kingPosHint));
    }
    
    // 显示合法移动位置
    function showPossibleMoves(row, col, type, isWhite) {
        clearPossibleMoves();
        
        const moves = getPossibleMoves(row, col, type, isWhite);
        
        // 保存可移动位置
        gameState.possibleMoves = moves;
        
        moves.forEach(move => {
            const [targetRow, targetCol] = move;
            const targetPiece = gameState.board[targetRow][targetCol];
            
            if (targetPiece) {
                // 吃子位置 - 行棋方笔色潦草大圈套住目标棋子
                const marker = document.createElement('div');
                marker.className = `possible-capture ${isWhite ? 'white' : 'black'}`;
                marker.dataset.row = targetRow;
                marker.dataset.col = targetCol;
                
                const cell = document.querySelector(`.cell[data-row="${targetRow}"][data-col="${targetCol}"]`);
                cell.appendChild(marker);
            } else {
                // 空位置 - 行棋方笔色草绘小圆圈
                const marker = document.createElement('div');
                marker.className = `possible-move ${isWhite ? 'white' : 'black'}`;
                marker.dataset.row = targetRow;
                marker.dataset.col = targetCol;
                
                const cell = document.querySelector(`.cell[data-row="${targetRow}"][data-col="${targetCol}"]`);
                cell.appendChild(marker);
            }
        });
    }
    
    // 检查玩家是否被将死或困毙（短路优化：找到第一个合法走法即返回 false）
    function isPlayerMated(isWhite) {
        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = gameState.board[row][col];
                if (!piece || piece[1] !== isWhite) continue;
                // 逐个检查基础走法的合法性，第一个合法即返回 false
                const basicMoves = getBasicMoves(row, col, piece);
                for (let i = 0; i < basicMoves.length; i++) {
                    if (!wouldBeInCheck(row, col, basicMoves[i][0], basicMoves[i][1], isWhite)) {
                        return false;
                    }
                }
            }
        }
        // 没有合法移动，被将死或困毙
        return true;
    }
    
    // ============ 反向射线攻击检测（P4） ============
    // 检查某个位置是否被对方攻击。从目标格向外扫描射线找攻击者，
    // 只探测约 30~40 个格子且大多为直接索引，替代旧版"90 格全盘扫描 × canPieceAttack"，
    // 速度提升数倍。语义与旧版完全一致（由 test-engine.js 一致性测试保证）。
    const ORTHO_DR = [-1, 1, 0, 0], ORTHO_DC = [0, 0, -1, 1];
    const DIAG_DR = [-1, -1, 1, 1], DIAG_DC = [-1, 1, -1, 1];
    const KNIGHT_DR = [-2, -2, -1, -1, 1, 1, 2, 2];
    const KNIGHT_DC = [-1, 1, -2, 2, -2, 2, -1, 1];

    function isSquareAttacked(row, col, isWhite) {
        const board = gameState.board;
        const attWhite = !isWhite; // 攻击方颜色

        // ---- 正交射线：车 / 炮 / 将（含飞将）----
        // 射线上第 1 个棋子：车（直接攻击）或将（纵向=飞将规则，含相邻纵向）；
        // 第 1 个棋子充当炮架，第 2 个棋子若是敌方炮则被攻击。
        for (let dir = 0; dir < 4; dir++) {
            const dr = ORTHO_DR[dir], dc = ORTHO_DC[dir];
            let r = row + dr, c = col + dc;
            let screenSeen = false;
            while (r >= 0 && r < 10 && c >= 0 && c < 9) {
                const piece = board[r][c];
                if (piece) {
                    const type = piece[0];
                    if (!screenSeen) {
                        if (piece[1] === attWhite) {
                            if (type === PIECE_TYPES.ROOK) return true;
                            // 飞将：纵向射线第 1 个棋子是敌方将帅。与旧版 canKingAttack 的
                            // 飞将分支一致：只有当目标格确实是防守方的将帅时才构成攻击
                            // （目标格为空/其他棋子时，相邻纵向由下方九宫分支覆盖）
                            if (type === PIECE_TYPES.KING && dc === 0) {
                                const targetPiece = board[row][col];
                                if (targetPiece && targetPiece[0] === PIECE_TYPES.KING &&
                                    targetPiece[1] === isWhite) {
                                    return true;
                                }
                            }
                        }
                        screenSeen = true; // 炮架（无论敌我）
                    } else {
                        // 第 2 个棋子：只有敌方炮构成跳跃攻击，其后不可能再有攻击线
                        if (piece[1] === attWhite && type === PIECE_TYPES.CANNON) return true;
                        break;
                    }
                }
                r += dr;
                c += dc;
            }
        }

        // ---- 斜向射线：象（主教走法，第 1 个棋子若是敌方象则被攻击）----
        for (let dir = 0; dir < 4; dir++) {
            let r = row + DIAG_DR[dir], c = col + DIAG_DC[dir];
            while (r >= 0 && r < 10 && c >= 0 && c < 9) {
                const piece = board[r][c];
                if (piece) {
                    if (piece[1] === attWhite && piece[0] === PIECE_TYPES.BISHOP) return true;
                    break;
                }
                r += DIAG_DR[dir];
                c += DIAG_DC[dir];
            }
        }

        // ---- 马：8 个反向马位 + 蹩马腿（腿在马位旁、朝目标长轴方向一步）----
        for (let i = 0; i < 8; i++) {
            const kr = row + KNIGHT_DR[i], kc = col + KNIGHT_DC[i];
            if (kr < 0 || kr >= 10 || kc < 0 || kc >= 9) continue;
            const piece = board[kr][kc];
            if (!piece || piece[1] !== attWhite || piece[0] !== PIECE_TYPES.KNIGHT) continue;
            const dr = row - kr, dc = col - kc;
            const legRow = kr + Math.sign(dr) * (Math.abs(dr) > 1 ? 1 : 0);
            const legCol = kc + Math.sign(dc) * (Math.abs(dc) > 1 ? 1 : 0);
            if (board[legRow][legCol] === null) return true;
        }

        // ---- 士 / 将的贴身攻击：仅当目标格位于攻击方九宫半场（与旧版语义一致）----
        // 防守方白 → 攻击方黑，目标须在黑方九宫（上，row<=2）；反之在白方九宫（下，row>=7）
        const palaceTarget = col >= 3 && col <= 5 && (isWhite ? row <= 2 : row >= 7);
        if (palaceTarget) {
            // 士：斜向贴身
            for (let i = 0; i < 4; i++) {
                const r = row + DIAG_DR[i], c = col + DIAG_DC[i];
                if (r < 0 || r >= 10) continue;
                const piece = board[r][c];
                if (piece && piece[1] === attWhite && piece[0] === PIECE_TYPES.ADVISOR) return true;
            }
            // 将：正交贴身（与旧版 canKingAttack 普通走法一致：目标在攻击方九宫半场即可，
            // 不要求目标格有子；远距离纵向已在飞将分支覆盖）
            for (let i = 0; i < 4; i++) {
                const r = row + ORTHO_DR[i], c = col + ORTHO_DC[i];
                if (r < 0 || r >= 10 || c < 0 || c >= 9) continue;
                const piece = board[r][c];
                if (piece && piece[1] === attWhite && piece[0] === PIECE_TYPES.KING) return true;
            }
        }

        // ---- 兵/卒：攻击方正前方一格，或攻击方过河后的左右贴身 ----
        if (attWhite) {
            // 攻击方白（向上 -1）：兵在目标下一格
            if (row + 1 < 10) {
                const piece = board[row + 1][col];
                if (piece && piece[1] === true && piece[0] === PIECE_TYPES.PAWN) return true;
            }
            // 白兵过河（row<=4）后可横击
            if (row <= 4) {
                if (col - 1 >= 0) {
                    const piece = board[row][col - 1];
                    if (piece && piece[1] === true && piece[0] === PIECE_TYPES.PAWN) return true;
                }
                if (col + 1 < 9) {
                    const piece = board[row][col + 1];
                    if (piece && piece[1] === true && piece[0] === PIECE_TYPES.PAWN) return true;
                }
            }
        } else {
            // 攻击方黑（向下 +1）：兵在目标上一格
            if (row - 1 >= 0) {
                const piece = board[row - 1][col];
                if (piece && piece[1] === false && piece[0] === PIECE_TYPES.PAWN) return true;
            }
            // 黑卒过河（row>=5）后可横击
            if (row >= 5) {
                if (col - 1 >= 0) {
                    const piece = board[row][col - 1];
                    if (piece && piece[1] === false && piece[0] === PIECE_TYPES.PAWN) return true;
                }
                if (col + 1 < 9) {
                    const piece = board[row][col + 1];
                    if (piece && piece[1] === false && piece[0] === PIECE_TYPES.PAWN) return true;
                }
            }
        }

        return false;
    }
    
    // 检查当前玩家是否被将军
    // kingPosHint（可选）：搜索路径传入缓存的王位置，避免全盘找王。
    function isInCheck(isWhite, kingPosHint) {
        // 确定该玩家的将/帅位置
        let kingPos;
        if (kingPosHint) {
            kingPos = kingPosHint;
        } else {
            kingPos = null;
            for (let row = 0; row < 10; row++) {
                for (let col = 0; col < 9; col++) {
                    const piece = gameState.board[row][col];
                    if (piece && piece[0] === PIECE_TYPES.KING && piece[1] === isWhite) {
                        kingPos = { row, col };
                        break;
                    }
                }
                if (kingPos) break;
            }
        }

        // 如果找不到将/帅，返回false
        if (!kingPos) return false;

        // 检查将/帅是否被攻击
        return isSquareAttacked(kingPos.row, kingPos.col, isWhite);
    }

    // 添加走子提示标记
    function addMoveIndicator(row, col, isWhite) {
        const cell = document.querySelector(`.cell[data-row="${row}"][data-col="${col}"]`);
        if (cell) {
            // 检查是否已有标记，如果有则先移除
            const existingIndicator = cell.querySelector('.move-indicator');
            if (existingIndicator) {
                existingIndicator.remove();
            }
            
            const indicator = document.createElement('div');
            indicator.className = `move-indicator ${isWhite ? 'white' : 'black'}`;
            cell.appendChild(indicator);
        }
    }
    
    // 清除所有走子提示标记
    function clearMoveIndicators() {
        document.querySelectorAll('.move-indicator').forEach(marker => marker.remove());
    }

    // 移动棋子
    function movePiece(fromRow, fromCol, toRow, toCol) {
        const piece = gameState.board[fromRow][fromCol];
        const targetPiece = gameState.board[toRow][toCol];
        const pieceElement = document.querySelector(`.piece[data-row="${fromRow}"][data-col="${fromCol}"]`);
        
        // 计算移动距离
        const fromCell = document.querySelector(`.cell[data-row="${fromRow}"][data-col="${fromCol}"]`);
        const toCell = document.querySelector(`.cell[data-row="${toRow}"][data-col="${toCol}"]`);
        const deltaX = toCell.offsetLeft - fromCell.offsetLeft;
        const deltaY = toCell.offsetTop - fromCell.offsetTop;
        
        // 应用移动动画
        pieceElement.classList.add('moving');
        pieceElement.style.transform = `translate(${deltaX}px, ${deltaY}px)`;
        
        // P6：落盘令牌——动画期间发生悔棋/重开时，行棋方与历史位置会改变，
        // 此时放弃本次落盘，避免在已回退的棋盘上执行过期走子（状态错位）。
        const commitToken = { historyIndex: gameState.historyIndex, currentPlayer: gameState.currentPlayer };

        // 等待动画完成后更新棋盘状态
        setTimeout(() => {
            if (gameState.historyIndex !== commitToken.historyIndex ||
                gameState.currentPlayer !== commitToken.currentPlayer) {
                // 棋盘已回退/重开：跳过本次落盘（DOM 由 updateBoard 兜底重建）
                pieceElement.classList.remove('moving');
                return;
            }

            // 移除moving类
            pieceElement.classList.remove('moving');

            // 执行移动
            gameState.board[fromRow][fromCol] = null;
            gameState.board[toRow][toCol] = piece;

            // 如果当前不在历史记录的末尾，删除后面的记录
            if (gameState.historyIndex < gameState.boardHistory.length - 1) {
                // 清理被删除记录的重复计数
                for (let i = gameState.historyIndex + 1; i < gameState.boardHistory.length; i++) {
                    const boardState = JSON.stringify(gameState.boardHistory[i]);
                    const count = gameState.repetitionCount.get(boardState);
                    if (count === 1) {
                        gameState.repetitionCount.delete(boardState);
                    } else {
                        gameState.repetitionCount.set(boardState, count - 1);
                    }
                }
                gameState.boardHistory = gameState.boardHistory.slice(0, gameState.historyIndex + 1);
            }

            // 保存移动后棋盘状态
            const currentBoard = cloneBoard(gameState.board);
            gameState.boardHistory.push(currentBoard);
            gameState.historyIndex++;

            // 记录走子信息（用于悔棋时显示走子标记）
            gameState.moveHistory.push({ fromRow, fromCol, toRow, toCol, pieceMoved: piece, captured: targetPiece });

            // 如果超过最大历史记录数，删除最早的记录
            if (gameState.boardHistory.length > gameState.maxHistorySize) {
                const removedBoard = gameState.boardHistory.shift();
                gameState.historyIndex--;
                // 清理被删除记录的重复计数
                const boardState = JSON.stringify(removedBoard);
                const count = gameState.repetitionCount.get(boardState);
                if (count === 1) {
                    gameState.repetitionCount.delete(boardState);
                } else {
                    gameState.repetitionCount.set(boardState, count - 1);
                }
            }

            // 更新重复局面计数
            const boardState = JSON.stringify(gameState.board);
            const count = gameState.repetitionCount.get(boardState) || 0;
            gameState.repetitionCount.set(boardState, count + 1);

            // 检查是否形成三步重复局面
            if (count >= 2) {
                statusText.innerHTML = `<span style="color:yellow;font-weight:bold;">和棋！三次出现重复局面</span>`;
                currentPlayerText.textContent = '游戏结束';
                turnIndicator.style.background = 'transparent';
                gameState.gameOver = true;
                return;
            }

            // 清除所有旧的走子标记
            clearMoveIndicators();

            // 更新棋盘状态
            gameState.board[fromRow][fromCol] = null;
            gameState.board[toRow][toCol] = piece;
            
            // 更新界面（增量：只刷新 from/to 两个格子）
            updateBoard([{ row: fromRow, col: fromCol }, { row: toRow, col: toCol }]);

            // 添加走子提示标记（原位置和新位置）
            addMoveIndicator(fromRow, fromCol, piece[1]);
            addMoveIndicator(toRow, toCol, piece[1]);

            // 清除选择
            clearSelection();
            clearPossibleMoves();

            // 检查是否将死或困毙对方
            const opponent = !gameState.currentPlayer;
            if (isPlayerMated(opponent)) {
                gameState.gameOver = true;
                statusText.innerHTML = `<span style="color:#a32114;font-weight:bold;">${gameState.currentPlayer ? '红方' : '黑方'}胜利！</span>`;
                currentPlayerText.textContent = '游戏结束';
                turnIndicator.style.background = 'transparent';
                return;
            }
            
            if (!gameState.gameOver) {
                // 切换玩家
                gameState.currentPlayer = !gameState.currentPlayer;
                
                // 检查新回合的玩家是否被将军
                const inCheck = isInCheck(gameState.currentPlayer);
        
                if (inCheck) {
                    statusText.innerHTML = `<span style="color:#a32114;font-weight:bold;">${gameState.currentPlayer ? '红方' : '黑方'}被将军！</span>`;
                    currentPlayerText.textContent = `${gameState.currentPlayer ? '红方' : '黑方'}回合（将军）`;
                } else {
                    statusText.textContent = `${gameState.currentPlayer ? '红方' : '黑方'}回合，请走棋`;
                    currentPlayerText.textContent = `${gameState.currentPlayer ? '红方' : '黑方'}回合`;
                }
                
                turnIndicator.style.background = gameState.currentPlayer ? INK_WHITE : INK_BLACK;

                // 如果是人机对战且轮到AI，则触发AI移动
                // 轮到 AI 执子的一方走棋（P5：AI 可执白或执黑）
                if (isAISide(gameState.currentPlayer) && !gameState.gameOver) {
                    // P6：触发时校验局面未变（延迟窗口内的悔棋会作废本次排程）
                    scheduleAIMove(500, { player: gameState.currentPlayer, historyIndex: gameState.historyIndex });
                }
            }
        }, 300); // 与CSS过渡时间保持一致
    }
  
    // 清除选择
    function clearSelection() {
        document.querySelectorAll('.piece.selected').forEach(piece => {
            piece.classList.remove('selected');
        });
        gameState.selectedPiece = null;
        gameState.possibleMoves = [];
    }
    
    // 清除可行走标记
    function clearPossibleMoves() {
        document.querySelectorAll('.possible-move, .possible-capture').forEach(marker => {
            marker.remove();
        });
    }
    
    // 事件监听在 initUI() 中绑定（P6）
    
    // 单步回退（P6 由原悔棋主体提取）：historyIndex-- 并恢复对应快照；
    // 支持回退到 historyIndex = -1 的初始局面（boardHistory 不含开局快照）。
    function rollbackOneStep() {
        gameState.historyIndex--;
        if (gameState.historyIndex >= 0) {
            gameState.board = cloneBoard(gameState.boardHistory[gameState.historyIndex]);
        } else {
            // 回到初始局面
            gameState.board = cloneBoard(initialSetup);
        }

        // 同步移除走子记录
        if (gameState.moveHistory.length > 0) {
            gameState.moveHistory.pop();
        }

        // 更新重复局面计数（与原单步悔棋口径一致）
        const boardState = JSON.stringify(gameState.board);
        const count = gameState.repetitionCount.get(boardState) || 0;
        if (count > 0) {
            gameState.repetitionCount.set(boardState, count - 1);
        }

        gameState.currentPlayer = !gameState.currentPlayer;
        gameState.gameOver = false;
    }

    // 悔棋功能
    // P6 语义：人机模式悔棋 = 撤销到"玩家上一步走子之前"（AI 的应手一并撤销），
    // 悔棋后必定轮到玩家，不再出现"撤掉 AI 应手后轮到 AI 却不触发思考"的卡死。
    // AI 思考中点击悔棋 = 取消后台搜索（其结果基于旧局面，requestId 已作废）再撤销。
    // 双人模式保持原有单步悔棋。
    function undoMove() {
        if (gameState.gameOver) return;

        if (gameState.aiThinking) {
            // 思考中悔棋：取消后台搜索（结果基于旧局面，requestId 已作废），
            // 顶部必是玩家刚走的一手（AI 尚未应手），撤回到玩家走子前。
            // historyIndex 为 0 时同样允许（撤回玩家的第一步，回到初始局面）。
            if (gameState.historyIndex < 0) return;
            cancelAISearch();
            gameState.aiThinking = false;
            rollbackOneStep();
        } else {
            if (gameState.historyIndex <= 0) return; // 无已完成的走子可撤
            rollbackOneStep();
            // 人机模式：撤完若轮到 AI（上一步是 AI 的应手），再撤一步回到玩家行棋前
            if (gameState.gameMode === 'pvc' && isAISide(gameState.currentPlayer)) {
                rollbackOneStep();
            }
        }
        
        // 更新界面
        updateBoard();

        // 显示上一步的走子提示
        if (gameState.moveHistory.length > 0) {
            const prevMove = gameState.moveHistory[gameState.moveHistory.length - 1];
            addMoveIndicator(prevMove.fromRow, prevMove.fromCol, prevMove.pieceMoved[1]);
        }

        statusText.textContent = `${gameState.currentPlayer ? '红方' : '黑方'}回合，请走棋`;
        currentPlayerText.textContent = `${gameState.currentPlayer ? '红方' : '黑方'}回合`;
        turnIndicator.style.background = gameState.currentPlayer ? INK_WHITE : INK_BLACK;
    }

    // 难度按钮监听在 initUI() 中绑定（P6）
    
    // 设置难度函数
    function setDifficulty(difficulty) {
        gameState.aiDifficulty = difficulty;
        
        // 更新按钮样式
        easyBtn.classList.remove('active');
        mediumBtn.classList.remove('active');
        hardBtn.classList.remove('active');
        
        document.getElementById(`${difficulty}Btn`).classList.add('active');
        
        statusText.textContent = `已设置为${getDifficultyName(difficulty)}难度`;

        // P6：AI 思考中切换难度 → 终止当前搜索并按新难度立即重搜（本手即生效）。
        // 不在思考中时只影响下一手。
        if (gameState.aiThinking && isAISide(gameState.currentPlayer)) {
            cancelAISearch();
            gameState.aiThinking = false;
            makeAIMove();
        }

        setTimeout(() => {
            if (!gameState.aiThinking && isAISide(gameState.currentPlayer)) {
                statusText.textContent = `${gameState.currentPlayer ? '红方' : '黑方'}回合，请走棋`;
            }
        }, 1000);
    }
    
    // 初始化游戏由 initUI() 调用（P6）

    // AI

    // ============ Zobrist 哈希基础设施 ============
    // P5：由 BigInt 改为 int32 双键（hi/lo 两个 32 位整数模拟 64 位）。
    // 微基准：BigInt XOR 比 int32 XOR 慢约 5 倍，而 make/unmake 每步都要做 3-4 次哈希。
    // 14 = 7 种棋子类型 × 2 种颜色。棋子 [type, isWhite] 映射到索引 type * 2 + (isWhite ? 1 : 0)。
    // 注意：键在 findBestMove 内部维护，搜索开始时从棋盘全量重算，
    // 搜索结束后不被信任（避免污染 UI 路径）。
    const ZOBRIST_PIECE_STATES = 14;
    const zobristPieceHi = Array.from({ length: 10 }, () =>
        Array.from({ length: 9 }, () => new Array(ZOBRIST_PIECE_STATES)));
    const zobristPieceLo = Array.from({ length: 10 }, () =>
        Array.from({ length: 9 }, () => new Array(ZOBRIST_PIECE_STATES)));
    for (let zr = 0; zr < 10; zr++) {
        for (let zc = 0; zc < 9; zc++) {
            for (let zs = 0; zs < ZOBRIST_PIECE_STATES; zs++) {
                zobristPieceHi[zr][zc][zs] = (Math.random() * 0x100000000) | 0;
                zobristPieceLo[zr][zc][zs] = (Math.random() * 0x100000000) | 0;
            }
        }
    }
    // 黑方行棋标记键（含轮次的完整键 = 棋子键 XOR 轮次键，仅黑方行棋时纳入）
    const zobristTurnHi = (Math.random() * 0x100000000) | 0;
    const zobristTurnLo = (Math.random() * 0x100000000) | 0;

    // 棋子到 zobrist 第三维索引的映射
    function zobristPieceIndex(piece) {
        return piece[0] * 2 + (piece[1] ? 1 : 0);
    }

    // 两个 int32 组合成 ≤53 位 Number 键（取 hi 的高 21 位 + lo 全 32 位）。
    // Number 精确整数范围 2^53：30 万条目下碰撞概率 ~n²/2^54 ≈ 5e-6，可忽略。
    function combineKey(hi, lo) {
        return ((hi >>> 11) * 4294967296) + (lo >>> 0);
    }

    // 当前搜索局面的完整键 hi/lo 与组合键（仅在 findBestMove 搜索期间有效）
    let currentZobristHi = 0, currentZobristLo = 0, currentZobristKey = 0;
    // board-only 键 hi/lo 与组合键（不含轮次——与游戏"三次重复局面判和"口径一致：
    // 游戏内重复计数只比较棋盘内容，不比较行棋方）
    let currentBoardHi = 0, currentBoardLo = 0, currentBoardKey = 0;

    // 从任意棋盘快照全量计算 board-only Zobrist 键（不含轮次）。
    // 用于重复局面检测（与游戏重复判和口径一致：只比较棋盘内容）。
    function computeBoardKeyFromBoard(board) {
        let hi = 0, lo = 0;
        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = board[row][col];
                if (piece) {
                    const idx = zobristPieceIndex(piece);
                    hi ^= zobristPieceHi[row][col][idx];
                    lo ^= zobristPieceLo[row][col][idx];
                }
            }
        }
        return combineKey(hi, lo);
    }

    // 从当前棋盘全量计算 Zobrist 键（写入模块级缓存变量）。
    // isBlackToMove: 当前是否黑方走棋，决定是否纳入轮次键（默认 true）。
    function computeZobristKeys(isBlackToMove = true) {
        let hi = 0, lo = 0;
        const board = gameState.board;
        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = board[row][col];
                if (piece) {
                    const idx = zobristPieceIndex(piece);
                    hi ^= zobristPieceHi[row][col][idx];
                    lo ^= zobristPieceLo[row][col][idx];
                }
            }
        }
        currentBoardHi = hi;
        currentBoardLo = lo;
        currentBoardKey = combineKey(hi, lo);
        if (isBlackToMove) {
            currentZobristHi = hi ^ zobristTurnHi;
            currentZobristLo = lo ^ zobristTurnLo;
        } else {
            currentZobristHi = hi;
            currentZobristLo = lo;
        }
        currentZobristKey = combineKey(currentZobristHi, currentZobristLo);
    }

    // ============ Transposition Table（置换表） ============
    const TT_EXACT = 0;       // 节点值是精确的（在 (alpha, beta) 之间）
    const TT_LOWER_BOUND = 1; // 下界（来自 fail-high，即 value >= beta）
    const TT_UPPER_BOUND = 2; // 上界（来自 fail-low，即 value <= alpha）
    const TT_MAX_SIZE = 300000; // P5：TT 跨回合保留 + 旧代淘汰，不再每回合整体清空
    const transpositionTable = new Map();
    // 代次标记：每次 findBestMove 递增。满表时优先淘汰旧代条目（保留本回合已算好的）。
    let ttGeneration = 0;

    function ttStore(key, depth, flag, value, bestMove, ply) {
        if (transpositionTable.size >= TT_MAX_SIZE) {
            // 淘汰上一代及更旧条目至半容量；若全是本代条目则退回整体清空
            for (const [k, e] of transpositionTable) {
                if (e.gen !== ttGeneration) transpositionTable.delete(k);
                if (transpositionTable.size <= (TT_MAX_SIZE >> 1)) break;
            }
            if (transpositionTable.size >= TT_MAX_SIZE) {
                transpositionTable.clear();
            }
        }
        // mate 分数换算为"距本节点"口径存入（值 + ply / -MATE 侧值 - ply），
        // probe 时再按当前 ply 换算回去，保证同一局面在不同 ply 命中时 mate 距离正确
        if (value > MATE_BOUND) {
            value += ply;
        } else if (value < -MATE_BOUND) {
            value -= ply;
        }
        transpositionTable.set(key, { gen: ttGeneration, depth, flag, value, bestMove });
    }

    function ttProbe(key) {
        return transpositionTable.get(key);
    }

    // ============ 杀手走法 + 历史启发 ============
    // killerMoves[ply][2]：每个 ply 层最多记两个引发剪枝的非吃子走法。
    // historyTable[fromIndex][toIndex]：累计历史得分，fromIndex/toIndex = row*9+col。
    // P5：两表跨回合保留（只是排序启发式，不影响正确性），历史得分每回合衰减一半。
    const MAX_SEARCH_PLY = 64;
    let killerMoves = Array.from({ length: MAX_SEARCH_PLY }, () => [null, null]);
    let historyTable = Array.from({ length: 90 }, () => new Array(90).fill(0));

    function initHeuristics() {
        // 历史得分衰减一半：保留跨回合的排序经验，同时防止旧分数无限累积
        for (let i = 0; i < 90; i++) {
            const row = historyTable[i];
            for (let j = 0; j < 90; j++) {
                if (row[j] > 0) row[j] >>= 1;
            }
        }
    }

    // ============ 评估：棋子位置价值表 ============
    const positionValues = {
        [PIECE_TYPES.PAWN]: [  // 兵/卒
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [1,  0,  1,  0,  1,  0,  1,  0,  1],
            [2,  0,  2,  0,  2,  0,  2,  0,  2],
            [4,  4,  4,  4,  4,  4,  4,  4,  4],
            [4,  4,  4,  4,  4,  4,  4,  4,  4],
            [5,  5,  5,  5,  5,  5,  5,  5,  5],
            [5,  5,  5,  5,  5,  5,  5,  5,  5],
            [0,  1,  2,  3,  3,  3,  2,  1,  0]
        ],
        [PIECE_TYPES.CANNON]: [  // 炮
            [1,  1,  1,  1,  1,  1,  1,  1,  1],
            [1,  1,  1,  1,  1,  1,  1,  1,  1],
            [2,  1,  2,  2,  4,  2,  2,  1,  2],
            [1,  1,  1,  1,  4,  1,  1,  1,  1],
            [2,  2,  2,  2,  4,  2,  2,  2,  2],
            [2,  2,  2,  2,  4,  2,  2,  2,  2],
            [2,  2,  2,  2,  4,  2,  2,  2,  2],
            [2,  1,  1,  2,  3,  2,  1,  1,  2],
            [2,  1,  1,  1,  1,  1,  1,  1,  2],
            [3,  3,  2,  1,  1,  1,  2,  3,  3]
        ],
        [PIECE_TYPES.KNIGHT]: [  // 马
            [0,  1,  1,  1,  1,  1,  1,  1,  0],
            [1,  1,  1,  1,  1,  1,  1,  1,  1],
            [1,  2,  3,  2,  2,  2,  3,  2,  1],
            [1,  2,  2,  2,  3,  2,  2,  2,  1],
            [1,  2,  2,  3,  3,  3,  2,  2,  1],
            [1,  2,  2,  3,  3,  3,  2,  2,  1],
            [1,  2,  3,  2,  3,  2,  3,  2,  1],
            [1,  2,  3,  3,  1,  3,  3,  2,  1],
            [1,  2,  3,  2,  1,  2,  3,  2,  1],
            [0,  1,  1,  1,  1,  1,  1,  1,  0]
        ],
        [PIECE_TYPES.BISHOP]: [  // 象
            [1,  1,  1,  1,  1,  1,  1,  1,  1],
            [1,  2,  2,  2,  2,  2,  2,  2,  1],
            [1,  2,  3,  3,  3,  3,  3,  2,  1],
            [1,  2,  3,  4,  4,  4,  3,  2,  1],
            [1,  2,  3,  4,  5,  4,  3,  2,  1],
            [1,  2,  3,  4,  5,  4,  3,  2,  1],
            [1,  2,  3,  4,  4,  4,  3,  2,  1],
            [1,  2,  3,  3,  3,  3,  3,  2,  1],
            [1,  2,  2,  2,  2,  2,  2,  2,  1],
            [1,  1,  1,  1,  1,  1,  1,  1,  1]
        ],
        [PIECE_TYPES.ADVISOR]: [  // 士
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  2,  0,  2,  0,  0,  0],
            [0,  0,  0,  0,  3,  0,  0,  0,  0],
            [0,  0,  0,  2,  0,  2,  0,  0,  0]
        ],
        [PIECE_TYPES.ROOK]: [  // 车
            [2,  4,  2,  3,  1,  3,  2,  4,  2],
            [2,  4,  2,  3,  1,  3,  2,  4,  2],
            [2,  4,  2,  3,  2,  3,  2,  4,  2],
            [2,  4,  2,  3,  2,  3,  2,  4,  2],
            [4,  4,  4,  4,  4,  4,  4,  4,  4],
            [4,  4,  4,  4,  4,  4,  4,  4,  4],
            [2,  4,  2,  3,  3,  3,  2,  4,  2],
            [2,  4,  2,  3,  3,  3,  2,  4,  2],
            [2,  4,  2,  3,  3,  3,  2,  4,  2],
            [4,  4,  4,  4,  2,  4,  4,  4,  4]
        ],
        [PIECE_TYPES.KING]: [  // 帅/将
            [0,  0,  0,  1,  1,  1,  0,  0,  0],
            [0,  0,  0,  1,  1,  1,  0,  0,  0],
            [0,  0,  0,  1,  1,  1,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  0,  0,  0,  0,  0,  0],
            [0,  0,  0,  1,  1,  1,  0,  0,  0],
            [0,  0,  0,  1,  1,  1,  0,  0,  0],
            [0,  0,  0,  1,  1,  1,  0,  0,  0]
        ]
    };

    // 全量计算当前棋盘的静态分（子力 + 位置价值表，正分=对黑方/AI 有利）。
    // 仅在 initSearchContext 时调用一次；搜索期间由 makeAIMoveInternal 增量维护。
    function computeStaticScore(board) {
        let score = 0;
        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = board[row][col];
                if (piece) {
                    const [type, isWhite] = piece;
                    const positionValue = positionValues[type][isWhite ? (9 - row) : row][col];
                    const material = pieceValues[type];
                    score += isWhite ? -(positionValue + material) : (positionValue + material);
                }
            }
        }
        return score;
    }

    // 搜索超时哨兵：findBestMove 在超时时抛出，由根节点捕获
    const SEARCH_TIMEOUT = Symbol('search_timeout');
    let searchDeadline = 0;
    // 调试/测试钩子：直接设置搜索时限（findBestMove 会覆盖它）
    function setSearchDeadline(ms) { searchDeadline = ms; }

    // 将死分数（P4）：MATE - ply，ply 越小分越高 → 优先进更快将死 / 更慢被将死
    const MATE = 100000;
    const MATE_BOUND = 90000;
    // 静态搜索 delta 剪枝余量（P5：随量纲校准调整——覆盖位置价值表摆动(≤5)
    // 与评估噪声，确保被误剪的吃子不会真实改变局面评估）
    const DELTA_MARGIN = 16;

    // 搜索路径上的 board-only 组合键栈 + 集合（P5：Set 使重复检测从 O(ply) 降为 O(1)）
    const searchPathKeys = [];
    const searchPathKeySet = new Set();
    // 对局历史中出现过的 board-only 组合键（findBestMove 开始时全量重建）
    let gameHistoryKeys = new Set();

    // 搜索专用王位置缓存（仅在 findBestMove 搜索期间有效，消除 wouldBeInCheck/isInCheck 的全盘找王）。
    // P5：王走子时直接原地改 row/col（不再新建对象，消除王移动时的分配）。
    let searchKingPos = { white: { row: 0, col: 0 }, black: { row: 0, col: 0 } };

    // 空着裁剪守护：双方"主力子"（车/马/炮/象）计数。
    // 只剩将/士/兵的一方走空着可能被 zugzwang（困毙式被迫送将）误剪，须排除。
    // 由 makeSearchMove/unmakeSearchMove 增量维护，initSearchContext 全量重算。
    const nonPawnMajor = [0, 0]; // [0]=黑方, [1]=白方

    // 增量维护的静态分（子力 + 位置价值表，正分=对黑方/AI 有利）。
    // 由 makeSearchMove 在走子/撤销时增量更新，initSearchContext 时全量重算，
    // 使 evaluateBoard 从 O(90) 全盘遍历降为 O(1)——静态搜索每叶子节点都要评估，
    // 这是搜索速度的主要瓶颈。一致性由 test-engine.js 保证。
    let searchScore = 0;
    // 搜索统计（调试/测试用）
    let searchStats = { nodes: 0, qnodes: 0, depth: 0, timeMs: 0, rootValue: 0 };

    function pushSearchPathKey(key) {
        searchPathKeys.push(key);
        searchPathKeySet.add(key);
    }
    function popSearchPathKey() {
        searchPathKeySet.delete(searchPathKeys.pop());
    }

    // 重复局面按和棋（0）估值：
    //   - 搜索路径内重复 → 长将/长捉循环收敛为和棋，不再误判为优
    //   - 对局历史重复 → AI 优势时避免走进三次重复判和；落后时把重复当和棋资源
    function isRepetitionDraw(key) {
        return searchPathKeySet.has(key) || gameHistoryKeys.has(key);
    }

    // ============ negamax 主搜索（P5：由 minimax 双分支重构而来） ============
    // 值统一为"行棋方视角"（正 = 当前行棋方占优），一份代码支持任意执子方
    // （AI 执黑/执白/自对弈），也消除整套 isMaximizing 分支。
    // alpha/beta 为行棋方视角窗口。TT、mate 分数、重复估值全部采用同一视角。
    function negamax(depth, alpha, beta, ply, isWhite) {
        searchStats.nodes++;
        // 超时检查（下沉到内部节点，避免搜一半树）
        if (Date.now() > searchDeadline) {
            throw SEARCH_TIMEOUT;
        }

        // 当前走棋方的王位置 hint（搜索期间由 makeSearchMove 增量维护）
        const kingPosHint = isWhite ? searchKingPos.white : searchKingPos.black;

        // 安全阀：将军延伸可能让 ply 超出启发式表范围，超限时静态返回
        if (ply >= MAX_SEARCH_PLY) {
            return evaluateBoard(isWhite);
        }

        // 重复局面按和棋处理。必须在查 TT 之前：同一局面在不同路径下的重复状态不同，
        // TT 里的值可能来自"不构成重复"的路径
        if (isRepetitionDraw(currentBoardKey)) {
            return 0;
        }

        // 查置换表（mate 分数以"距本节点"口径存取，见 ttStore）
        const ttEntry = ttProbe(currentZobristKey);
        let ttBestMove = null;
        if (ttEntry) {
            ttBestMove = ttEntry.bestMove;
            // 命中且深度足够：按 flag 直接返回边界值
            if (ttEntry.depth >= depth) {
                let ttValue = ttEntry.value;
                if (ttValue > MATE_BOUND) ttValue -= ply;
                else if (ttValue < -MATE_BOUND) ttValue += ply;
                if (ttEntry.flag === TT_EXACT) {
                    return ttValue;
                } else if (ttEntry.flag === TT_LOWER_BOUND) {
                    if (ttValue > alpha) alpha = ttValue;
                } else if (ttEntry.flag === TT_UPPER_BOUND) {
                    if (ttValue < beta) beta = ttValue;
                }
                if (alpha >= beta) {
                    return ttValue;
                }
            }
        }

        // 将军延伸（P4）：被将军时多搜一层，避免应将/长将战术被地平线效应吞掉
        const inCheck = isInCheck(isWhite, kingPosHint);
        if (inCheck && ply < MAX_SEARCH_PLY - 8) {
            depth++;
        }

        if (depth <= 0) {
            // 叶子节点：进入静态搜索（只延伸吃子/应将），消除地平线效应
            return qsearch(alpha, beta, ply, inCheck, isWhite);
        }

        // 空着裁剪（Null Move Pruning，P5）：轮到己方却"放弃一手"——
        // 若对方连一手都吃不住（子节点仍 fail-high），说明当前局面已远超 beta，直接剪。
        // 条件：非被将军、深度足够、己方仍有主力子力（排除困毙式 zugzwang）、beta 非杀分。
        // 空着不改棋盘：board-only 键不变，也不入路径栈（否则子节点会立刻"自重复"判和）。
        if (!inCheck && depth >= 3 && beta < MATE_BOUND && beta > -MATE_BOUND &&
            nonPawnMajor[isWhite ? 1 : 0] > 0) {
            currentZobristHi ^= zobristTurnHi;
            currentZobristLo ^= zobristTurnLo;
            currentZobristKey = combineKey(currentZobristHi, currentZobristLo);
            const nullR = depth >= 6 ? 3 : 2;
            const nullValue = -negamax(depth - 1 - nullR, -beta, -beta + 1, ply + 1, !isWhite);
            currentZobristHi ^= zobristTurnHi;
            currentZobristLo ^= zobristTurnLo;
            currentZobristKey = combineKey(currentZobristHi, currentZobristLo);
            if (nullValue >= beta) {
                return nullValue; // fail-soft
            }
        }

        pushSearchPathKey(currentBoardKey);
        try {
            // 伪合法生成 + 懒合法性验证（P4）：走完之后才检查己方王安全。
            // 配合 alpha-beta 剪枝，绝大多数走法在合法性验证之前就被剪掉，
            // 相比旧版"先生成全部合法走法再搜索"，每个节点省下几十次攻击检测。
            const moves = getAllPseudoLegalMoves(isWhite, {
                ply,
                ttBestMove,
                killers: killerMoves[ply],
                history: historyTable
            });

            const origAlpha = alpha, origBeta = beta;
            let bestValue = -Infinity;
            let bestMove = null;
            let legalCount = 0;

            for (const move of moves) {
                makeSearchMove(move);
                // 懒合法性检查：走完后己方王被攻击则放弃该走法。
                // searchKingPos 由 makeSearchMove 增量维护（含走王的情况），总是与棋盘同步
                if (isInCheck(isWhite, isWhite ? searchKingPos.white : searchKingPos.black)) {
                    unmakeSearchMove();
                    continue;
                }
                legalCount++;

                let eval;
                try {
                    if (legalCount === 1) {
                        // 第一个走法（TT/PV 走法排序置顶）：全窗口搜索
                        eval = -negamax(depth - 1, -beta, -alpha, ply + 1, !isWhite);
                    } else {
                        // PVS（Principal Variation Search）零窗口试探：
                        // 先用 (alpha, alpha+1) 廉价验证"是否值得深究"，提升才全窗重搜。
                        // LMR（Late Move Reductions，P5）：排序靠后的安静走法先降深试探，
                        // fail-high 再回全深度验证——靠后的走法大概率不重要。
                        let reduce = 0;
                        if (depth >= 3 && legalCount >= 4 && !move.captured && !inCheck) {
                            reduce = (legalCount >= 8 && depth >= 5) ? 2 : 1;
                        }
                        if (reduce > 0) {
                            eval = -negamax(depth - 1 - reduce, -alpha - 1, -alpha, ply + 1, !isWhite);
                            if (eval > alpha) {
                                // 降深后仍然提升：全深度验证
                                eval = -negamax(depth - 1, -beta, -alpha, ply + 1, !isWhite);
                            }
                        } else {
                            eval = -negamax(depth - 1, -alpha - 1, -alpha, ply + 1, !isWhite);
                            if (eval > alpha && eval < beta) {
                                // 零窗口内提升（可能成为新最佳）：需要精确值，全窗口重搜
                                eval = -negamax(depth - 1, -beta, -alpha, ply + 1, !isWhite);
                            }
                        }
                    }
                } finally {
                    unmakeSearchMove(); // 超时抛 SEARCH_TIMEOUT 时也保证棋盘/Zobrist 键还原
                }

                if (eval > bestValue) {
                    bestValue = eval;
                    bestMove = move;
                }
                if (eval > alpha) alpha = eval;
                if (alpha >= beta) {
                    // 剪枝：记录杀手走法与历史得分（仅对非吃子走法）
                    if (!move.captured) {
                        recordKillerAndHistory(move, ply);
                    }
                    break; // Beta/Alpha剪枝
                }
            }

            // 没有合法走法：将死/困毙（本游戏困毙同负）。mate 分数随 ply 递减，
            // 行棋方视角：被将死的一方拿 -(MATE - ply)
            if (legalCount === 0) {
                return -(MATE - ply);
            }

            // 存置换表：根据相对 origAlpha/origBeta 判断 flag（与 P4 修复口径一致）
            let flag;
            if (bestValue <= origAlpha) {
                flag = TT_UPPER_BOUND; // fail-low
            } else if (bestValue >= origBeta) {
                flag = TT_LOWER_BOUND; // fail-high
            } else {
                flag = TT_EXACT;
            }
            ttStore(currentZobristKey, depth, flag, bestValue, bestMove, ply);

            return bestValue;
        } finally {
            popSearchPathKey();
        }
    }

    // 静态搜索（Quiescence Search，P4；P5 改为 negamax 视角）：
    // 叶子节点不再直接返回静态评估，而是继续搜索所有吃子走法直到局面"安静"。
    // 旧版会在最后一层吃子却看不见对手的回吃（地平线效应），造成严重战术盲区。
    // 被将军时不能"站住不动"，改为全宽搜索所有应将走法（无合法走法 = 将死）。
    // P5 修复：吃子走法此前未做己方王安全过滤（主搜索的懒合法性检查没有覆盖到
    // 静态搜索路径），被牵制棋子的吃子会搜出"送掉己方王"的伪分支（还可能引出
    // 吃王子的怪异局面）；现在与主搜索对齐，走完后立即检查己方王安全。
    function qsearch(alpha, beta, ply, inCheck, isWhite) {
        searchStats.qnodes++;
        if (Date.now() > searchDeadline) {
            throw SEARCH_TIMEOUT;
        }

        // 安全阀（应将链可能包含非吃子走法，靠重复检测与 ply 上限收敛）
        if (ply >= MAX_SEARCH_PLY + 32) {
            return evaluateBoard(isWhite);
        }

        // 重复局面按和棋处理（长将循环在此收敛）
        if (isRepetitionDraw(currentBoardKey)) {
            return 0;
        }

        pushSearchPathKey(currentBoardKey);
        try {
            if (inCheck) {
                // 应将：全宽搜索（与主搜索同构，但不记杀手/历史、不查 TT）
                const moves = getAllPseudoLegalMoves(isWhite, null);
                let bestValue = -Infinity;
                let legalCount = 0;

                for (const move of moves) {
                    makeSearchMove(move);
                    if (isInCheck(isWhite, isWhite ? searchKingPos.white : searchKingPos.black)) {
                        unmakeSearchMove();
                        continue;
                    }
                    legalCount++;

                    // 走完后对手是否被反将（闪将）
                    const childInCheck = isInCheck(!isWhite,
                        isWhite ? searchKingPos.black : searchKingPos.white);
                    let eval;
                    try {
                        eval = qsearch(-beta, -alpha, ply + 1, childInCheck, !isWhite);
                    } finally {
                        unmakeSearchMove();
                    }

                    if (eval > bestValue) bestValue = eval;
                    if (eval > alpha) alpha = eval;
                    if (alpha >= beta) break;
                }

                if (legalCount === 0) {
                    return -(MATE - ply);
                }
                return bestValue;
            }

            // stand-pat：当前走棋方至少可以保持现状，作为评估下界（行棋方视角）
            const standPat = evaluateBoard(isWhite);
            if (standPat >= beta) return standPat;
            if (standPat > alpha) alpha = standPat;
            let bestValue = standPat;

            // 只搜吃子走法（按被吃子价值 MVV 排序）
            const captures = getAllCaptures(isWhite);
            for (const move of captures) {
                // delta 剪枝（P6：改用 SEE 净收益替代被吃子毛值）：
                // 即使按交换净收益补回也追不回 alpha/beta，直接跳过——
                // SEE 精确于毛值，亏本交换会被更早剪掉，同时减少战术性交换的误剪
                if (standPat + move.see + DELTA_MARGIN <= alpha) continue;

                makeSearchMove(move);
                // P5：己方王安全过滤（与主搜索懒合法性一致）
                if (isInCheck(isWhite, isWhite ? searchKingPos.white : searchKingPos.black)) {
                    unmakeSearchMove();
                    continue;
                }
                const childInCheck = isInCheck(!isWhite,
                    isWhite ? searchKingPos.black : searchKingPos.white);
                let eval;
                try {
                    eval = qsearch(-beta, -alpha, ply + 1, childInCheck, !isWhite);
                } finally {
                    unmakeSearchMove();
                }

                if (eval > bestValue) bestValue = eval;
                if (eval > alpha) alpha = eval;
                if (alpha >= beta) break;
            }

            return bestValue;
        } finally {
            popSearchPathKey();
        }
    }

    // 记录杀手走法（同一 ply 最多两个，不重复）与历史得分
    function recordKillerAndHistory(move, ply) {
        const slot = killerMoves[ply];
        if (!slot) return;
        // 与已有杀手走法都不相同才记录（去重）
        const sameAs = (m) => m && m.fromRow === move.fromRow && m.fromCol === move.fromCol &&
            m.toRow === move.toRow && m.toCol === move.toCol;
        if (sameAs(slot[0])) return;
        if (sameAs(slot[1])) {
            // 命中第二槽，提升到第一槽
            slot[1] = slot[0];
            slot[0] = move;
            return;
        }
        // 下移：新走法进第一槽，原第一槽降为第二槽
        slot[1] = slot[0];
        slot[0] = move;
        // 历史得分：以深度加权累加，剪枝越靠上层得分越高
        historyTable[move.fromRow * 9 + move.fromCol][move.toRow * 9 + move.toCol] += ply * ply;
    }

    // 生成某方全部伪合法走法并按启发式排序（搜索专用，P4）。
    // 与旧版 getAllPossibleMoves 的区别：不做 wouldBeInCheck 过滤——
    // 合法性验证改为在 minimax/quiescence 的 make 之后懒执行。
    // heuristics 可为 null（静态搜索路径，此时只按 MVV-LVA 排序）。
    function getAllPseudoLegalMoves(isWhite, heuristics) {
        const moves = [];

        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = gameState.board[row][col];
                if (piece && piece[1] === isWhite) {
                    const type = piece[0];
                    const pieceMoves = getBasicMoves(row, col, piece);

                    for (const [toRow, toCol] of pieceMoves) {
                        moves.push({
                            fromRow: row,
                            fromCol: col,
                            toRow: toRow,
                            toCol: toCol,
                            type: type,
                            captured: gameState.board[toRow][toCol] !== null,
                            score: 0
                        });
                    }
                }
            }
        }

        // 为每个走法计算排序得分并写入 move.score
        if (heuristics) {
            scoreMoves(moves, heuristics);
        }
        moves.sort((a, b) => b.score - a.score);
        return moves;
    }

    // ============ SEE 静态交换评估（P6：替代 MVV-LVA 排序与吃子 delta 剪枝） ============
    // 模拟目标格上的连续互吃（swap-off）：双方轮流以最小价值攻击者吃回，
    // 用 negamax 还原"任一方可随时停手"，返回发起吃子方的净子力收益：
    //   >0 赢得子力 / =0 等价交换 / <0 亏本交换。
    // 与 MVV-LVA 的区别：MVV-LVA 只看"谁吃谁"，SEE 会算完整个交换序列——
    // 送到对方炮口的"高值吃低值"会被正确判为亏本并降级。
    // 实现要点：
    //   - 攻击者识别复用 isSquareAttacked 的反向射线语义（车/炮/象/马/士/将/兵 + 飞将例外），
    //     需保持一致否则排序与合法性判定脱节；
    //   - SEE_REMOVED 标记交换中腾空的格子（from 与各轮攻击者原位），
    //     使车/炮/象的 X-ray 暴露与炮架变化在交换过程中被正确重算；
    //   - 王占据目标格后交换终止（王不可被吃）；飞将攻击仅当目标格是防守方王，
    //     此时循环早已终止，故攻击者扫描中忽略飞将分支；
    //   - 忽略牵制（pin）——简单 SEE 的通用做法，合法性由懒验证兜底。
    const SEE_REMOVED = new Uint8Array(90); // 1 = 该格已在虚拟交换中腾空
    const SEE_TOUCHED = new Int32Array(24); // 本轮 SEE 触碰过的格子（结束后精确恢复，避免 fill(0)）
    const SEE_GAINS = new Float64Array(32); // 交换收益序列（复用，避免每节点分配）
    const KING_VALUE = pieceValues[PIECE_TYPES.KING];
    const SEE_NONE = -1; // 无攻击者

    // 从 to 格向外反扫，找 attackerWhite 方价值最小的攻击者，按价值升序探测以尽早返回。
    // removed 格视为空（交换中已被"吃掉/起飞"）。
    // 返回打包整数 sq * 8 + type（sq = row*9+col），无攻击者返回 SEE_NONE（零分配热路径）。
    function seeLeastValuableAttacker(toRow, toCol, attackerWhite) {
        const board = gameState.board;
        const removed = SEE_REMOVED;
        const P = PIECE_TYPES;
        let r, c, piece;

        // ---- 兵/卒（3）：攻击方前向一格，或攻击方过河后的左右贴身 ----
        r = attackerWhite ? toRow + 1 : toRow - 1;
        if (r >= 0 && r < 10 && !removed[r * 9 + toCol]) {
            piece = board[r][toCol];
            if (piece && piece[0] === P.PAWN && piece[1] === attackerWhite) {
                return (r * 9 + toCol) * 8 + P.PAWN;
            }
        }
        // 白兵过河（目标行 row<=4，兵在同行左右）可横击；黑卒 row>=5
        if (attackerWhite ? toRow <= 4 : toRow >= 5) {
            c = toCol - 1;
            if (c >= 0 && !removed[toRow * 9 + c]) {
                piece = board[toRow][c];
                if (piece && piece[0] === P.PAWN && piece[1] === attackerWhite) {
                    return (toRow * 9 + c) * 8 + P.PAWN;
                }
            }
            c = toCol + 1;
            if (c < 9 && !removed[toRow * 9 + c]) {
                piece = board[toRow][c];
                if (piece && piece[0] === P.PAWN && piece[1] === attackerWhite) {
                    return (toRow * 9 + c) * 8 + P.PAWN;
                }
            }
        }

        // ---- 士（6）/ 将（贴身）：目标格必须位于攻击方九宫半场（与 isSquareAttacked 一致）----
        const palaceTarget = toCol >= 3 && toCol <= 5 &&
            (attackerWhite ? toRow >= 7 : toRow <= 2);
        if (palaceTarget) {
            for (let i = 0; i < 4; i++) {
                r = toRow + DIAG_DR[i];
                c = toCol + DIAG_DC[i];
                if (r < 0 || r >= 10) continue;
                if (!removed[r * 9 + c]) {
                    piece = board[r][c];
                    if (piece && piece[1] === attackerWhite && piece[0] === P.ADVISOR) {
                        return (r * 9 + c) * 8 + P.ADVISOR;
                    }
                }
            }
        }

        // ---- 马（12）：8 个反向马位 + 蹩马腿（腿格也受 removed 影响）----
        for (let i = 0; i < 8; i++) {
            const kr = toRow + KNIGHT_DR[i], kc = toCol + KNIGHT_DC[i];
            if (kr < 0 || kr >= 10 || kc < 0 || kc >= 9) continue;
            if (removed[kr * 9 + kc]) continue;
            piece = board[kr][kc];
            if (!piece || piece[1] !== attackerWhite || piece[0] !== P.KNIGHT) continue;
            const dr = toRow - kr, dc = toCol - kc;
            const legRow = kr + Math.sign(dr) * (Math.abs(dr) > 1 ? 1 : 0);
            const legCol = kc + Math.sign(dc) * (Math.abs(dc) > 1 ? 1 : 0);
            if (!removed[legRow * 9 + legCol] && board[legRow][legCol] === null) {
                return (kr * 9 + kc) * 8 + P.KNIGHT;
            }
        }

        // ---- 象（12）：斜向射线，第 1 个棋子若是攻击方象则攻击 ----
        for (let dir = 0; dir < 4; dir++) {
            const dr = DIAG_DR[dir], dc = DIAG_DC[dir];
            r = toRow + dr;
            c = toCol + dc;
            while (r >= 0 && r < 10 && c >= 0 && c < 9) {
                if (!removed[r * 9 + c]) {
                    piece = board[r][c];
                    if (piece) {
                        if (piece[1] === attackerWhite && piece[0] === P.BISHOP) {
                            return (r * 9 + c) * 8 + P.BISHOP;
                        }
                        break;
                    }
                }
                r += dr;
                c += dc;
            }
        }

        // ---- 炮（13.5）/ 车（27）：正交射线。炮价值更低，两条线索合并取最小：
        //      射线上第 1 个棋子若是攻击方车则记下车攻击；
        //      第 1 子为炮架、第 2 子若是攻击方炮则炮攻击（炮 < 车，发现即返回）----
        let rookSq = SEE_NONE;
        for (let dir = 0; dir < 4; dir++) {
            const dr = ORTHO_DR[dir], dc = ORTHO_DC[dir];
            r = toRow + dr;
            c = toCol + dc;
            let screenSeen = false;
            while (r >= 0 && r < 10 && c >= 0 && c < 9) {
                const idx = r * 9 + c;
                if (!removed[idx]) {
                    piece = board[r][c];
                    if (piece) {
                        if (!screenSeen) {
                            if (piece[1] === attackerWhite && piece[0] === P.ROOK && rookSq === SEE_NONE) {
                                rookSq = idx * 8 + P.ROOK;
                            }
                            screenSeen = true; // 炮架（无论敌我）
                        } else {
                            // 第 2 个棋子：攻击方炮构成跳跃攻击，其后不可能再有攻击线
                            if (piece[1] === attackerWhite && piece[0] === P.CANNON) {
                                return idx * 8 + P.CANNON;
                            }
                            break;
                        }
                    }
                }
                r += dr;
                c += dc;
            }
        }
        if (rookSq !== SEE_NONE) return rookSq;

        // ---- 将（300）：正交贴身攻击（飞将仅对防守方王成立，SEE 中不适用）----
        if (palaceTarget) {
            for (let i = 0; i < 4; i++) {
                r = toRow + ORTHO_DR[i];
                c = toCol + ORTHO_DC[i];
                if (r < 0 || r >= 10 || c < 0 || c >= 9) continue;
                if (!removed[r * 9 + c]) {
                    piece = board[r][c];
                    if (piece && piece[1] === attackerWhite && piece[0] === P.KING) {
                        return (r * 9 + c) * 8 + P.KING;
                    }
                }
            }
        }
        return SEE_NONE;
    }

    // 计算 from→to 吃子的静态交换净收益（发起方视角，排序与剪枝只关心相对大小）。
    // 热路径零分配：removed 用触碰恢复代替整表清零，收益序列复用模块级缓冲。
    function seeCapture(fromRow, fromCol, toRow, toCol) {
        const board = gameState.board;
        const victim = board[toRow][toCol];
        const mover = board[fromRow][fromCol];
        if (!victim || !mover) return 0;

        const removed = SEE_REMOVED;
        const touched = SEE_TOUCHED;
        let touchedCount = 0;
        const removeSq = (sq) => {
            removed[sq] = 1;
            touched[touchedCount++] = sq;
        };

        const fromSq = fromRow * 9 + fromCol;
        removed[fromSq] = 1; // 走子方起飞（X-ray 暴露）
        touched[touchedCount++] = fromSq;

        const moverWhite = mover[1];
        // gains[k] = 交换进行 k+1 手后的累计净收益（发起方视角，任一方停手前的假想线）
        const gains = SEE_GAINS;
        gains[0] = pieceValues[victim[0]];
        let occupant = pieceValues[mover[0]]; // 当前占据 to 的棋子价值
        let sideWhite = !moverWhite;          // 下一手交换权归属
        let d = 0;
        const toSq = toRow * 9 + toCol;

        while (occupant !== KING_VALUE) {
            const packed = seeLeastValuableAttacker(toRow, toCol, sideWhite);
            if (packed === SEE_NONE) break;
            d++;
            const attSq = packed >> 3;
            const attType = packed & 7;
            // sideWhite 吃掉 occupant：发起方视角的累计增减
            gains[d] = gains[d - 1] + (sideWhite === moverWhite ? occupant : -occupant);
            occupant = pieceValues[attType];
            removeSq(attSq);
            sideWhite = !sideWhite;
        }

        // 还原"任一方可随时停手"：从最后一手往前，capture k+1 的决策方
        // （k 为奇数 → 对手方取 min；偶数 → 发起方取 max）只在改善自身时继续交换
        for (let k = d; k >= 1; k--) {
            gains[k - 1] = (k % 2 === 1)
                ? Math.min(gains[k - 1], gains[k])
                : Math.max(gains[k - 1], gains[k]);
        }

        // 精确恢复 removed 标记（下次 SEE 从全零状态开始）
        for (let i = 0; i < touchedCount; i++) removed[touched[i]] = 0;
        return gains[0];
    }

    // 生成某方全部吃子走法（静态搜索专用），按 SEE 降序（P6：替代 MVV 排序）
    function getAllCaptures(isWhite) {
        const moves = [];

        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = gameState.board[row][col];
                if (piece && piece[1] === isWhite) {
                    const pieceMoves = getBasicMoves(row, col, piece);
                    for (const [toRow, toCol] of pieceMoves) {
                        const victim = gameState.board[toRow][toCol];
                        if (victim) {
                            moves.push({
                                fromRow: row,
                                fromCol: col,
                                toRow: toRow,
                                toCol: toCol,
                                type: piece[0],
                                captured: true,
                                victim: victim[0],
                                see: seeCapture(row, col, toRow, toCol),
                                score: 0
                            });
                        }
                    }
                }
            }
        }

        moves.sort((a, b) => b.see - a.see || pieceValues[b.victim] - pieceValues[a.victim]);
        return moves;
    }

    // 计算每个走法的排序得分（写入 move.score），确定性的启发式：
    //   TT best move (置顶) > 赢得/等价交换 (SEE≥0，按 SEE 降序) > 杀手走法 > 历史得分 > 亏本交换 (SEE<0)
    // P6：吃子排序由 MVV-LVA 改为 SEE——静态交换评估会算完互吃序列，
    // "用车吃有保护的兵"这类 MVV-LVA 高估的走法会被正确降级。
    function scoreMoves(moves, heuristics) {
        const ttBest = heuristics && heuristics.ttBestMove;
        const killers = heuristics && heuristics.killers; // [move|null, move|null]
        const history = heuristics && heuristics.history;
        const ply = heuristics ? heuristics.ply : 0;

        for (const move of moves) {
            let s = 0;

            // 1) TT 最佳走法置顶（用大数保证排在最前）
            if (ttBest && move.fromRow === ttBest.fromRow && move.fromCol === ttBest.fromCol &&
                move.toRow === ttBest.toRow && move.toCol === ttBest.toCol) {
                s += 1000000;
            }

            // 2) 吃子走法：SEE 静态交换评估（P6 替代 MVV-LVA）。
            //    赢得/等价交换（SEE ≥ 0）紧随 TT 走法按 SEE 降序；
            //    亏本交换（SEE < 0）大幅降级到杀手走法/历史表之后（仍高于无历史安静走法），
            //    避免浪费搜索在送子交换上——这正是 SEE 相对 MVV-LVA 的核心收益。
            if (move.captured) {
                const see = seeCapture(move.fromRow, move.fromCol, move.toRow, move.toCol);
                s += see >= 0 ? 10000 + see * 10 : 1000 + see * 10;
            }

            // 3) 杀手走法（仅非吃子，因为吃子已由 MVV-LVA 覆盖）
            if (!move.captured && killers) {
                for (let i = 0; i < killers.length; i++) {
                    const k = killers[i];
                    if (k && k.fromRow === move.fromRow && k.fromCol === move.fromCol &&
                        k.toRow === move.toRow && k.toCol === move.toCol) {
                        // 第一槽权重高于第二槽
                        s += i === 0 ? 9000 : 8000;
                        break;
                    }
                }
            }

            // 4) 历史得分（仅非吃子）
            if (!move.captured && history) {
                s += Math.min(history[move.fromRow * 9 + move.fromCol][move.toRow * 9 + move.toCol], 8000);
            }

            move.score = s;
        }
    }

    // 评估棋盘状态（确定性的——这是 TT 生效的前提，绝不能引入随机性）
    // sideToMove: 当前要走棋的一方（true=白方/人，false=黑方/AI）
    // kingPosHints（可选）: { white, black } 缓存王位置（保留参数兼容旧调用）。
    //
    // P4：子力+位置分改为增量维护的 searchScore（makeSearchMove 维护），评估降为 O(1)。
    // P5：返回值改为"行棋方视角"（negamax 契约，正 = 行棋方占优）。
    // P5 清理：旧版在此处做"对方被将军 +20"加成——懒合法性验证下，搜索路径中
    // "刚走子的一方被将军"不可能出现（走后己王被攻击的走法已被过滤），
    // 该分支是死代码却让每个叶子节点多付一次攻击检测，已移除。
    // ============ easy 难度评估噪声（P6） ============
    // 幅度 ±3 ≈ ±1 个兵（量纲见 P5 校准：兵=3），让 easy 偶尔错过微弱优势/轻微失位，
    // 但不至于送子（车/马/炮 12~27 远超噪声幅度）。仅 easy 难度叠加，不影响 medium/hard。
    const EASY_EVAL_NOISE = 3;

    // 由 board-only Zobrist 双键派生确定性伪随机数 ∈ [-1, 1)：
    // 同一局面（无论行棋视角、搜索路径、搜索轮次）得到相同噪声——
    // 因此不会破坏置换表一致性/重复检测，也不会让同一局面反复摇摆。
    // 注意：勿改为 Math.random（随机噪声会让 TT 缓存的分数自相矛盾）。
    function easyEvalNoise() {
        let h = Math.imul(currentBoardHi, 0x9E3779B1) ^ Math.imul(currentBoardLo, 0x85EBCA77);
        h ^= h >>> 13;
        h = Math.imul(h, 0xC2B2AE3D);
        h ^= h >>> 16;
        return ((h >>> 0) / 4294967296 * 2 - 1) * EASY_EVAL_NOISE;
    }

    function evaluateBoard(sideToMove) {
        if (gameState.aiDifficulty === 'easy') {
            // 噪声以黑方正量纲叠加在 searchScore 上、再转行棋方视角，
            // 保证白/黑两个视角对同一局面拿到一致的确定性扰动（negamax 契约不变）
            const noisy = searchScore + easyEvalNoise();
            return sideToMove ? -noisy : noisy;
        }
        return sideToMove ? -searchScore : searchScore;
    }

    // ============ 栈式 make/unmake（P5：替代每节点分配一个撤销闭包） ============
    // 走子时把撤销信息压入预分配帧栈（零分配），撤销时弹出还原。
    // 维护：棋盘、完整/ board-only Zobrist 键、增量静态分、王位置缓存、主力子计数。
    const UNDO_FRAMES_MAX = 160; // MAX_SEARCH_PLY(64) + qsearch 余量(32) + 根/NMP 富余
    const undoFrames = new Array(UNDO_FRAMES_MAX);
    for (let i = 0; i < UNDO_FRAMES_MAX; i++) {
        undoFrames[i] = {
            fromRow: 0, fromCol: 0, toRow: 0, toCol: 0,
            moved: null, captured: null,
            wasKing: false, kingIsWhite: false,
            oldKingRow: 0, oldKingCol: 0,
            deltaHi: 0, deltaLo: 0, boardDeltaHi: 0, boardDeltaLo: 0,
            scoreDelta: 0, capturedMajorSide: -1
        };
    }
    let undoStackTop = 0;

    function makeSearchMove(move) {
        if (undoStackTop >= UNDO_FRAMES_MAX) {
            throw new Error('undo stack overflow'); // 理论不可达：ply 上限保护
        }
        const f = undoFrames[undoStackTop++];
        const board = gameState.board;
        const moved = board[move.fromRow][move.fromCol];
        const captured = board[move.toRow][move.toCol];
        f.fromRow = move.fromRow; f.fromCol = move.fromCol;
        f.toRow = move.toRow; f.toCol = move.toCol;
        f.moved = moved; f.captured = captured;

        // 增量维护 Zobrist 键：本次走子要 XOR 的键之和（利用 XOR 自逆，undo 时再 XOR 同一个 delta 即可还原）
        const movedIdx = zobristPieceIndex(moved);
        let dHi = zobristPieceHi[move.fromRow][move.fromCol][movedIdx];
        let dLo = zobristPieceLo[move.fromRow][move.fromCol][movedIdx];
        if (captured) {
            const capIdx = zobristPieceIndex(captured);
            dHi ^= zobristPieceHi[move.toRow][move.toCol][capIdx];
            dLo ^= zobristPieceLo[move.toRow][move.toCol][capIdx];
        }
        dHi ^= zobristPieceHi[move.toRow][move.toCol][movedIdx];
        dLo ^= zobristPieceLo[move.toRow][move.toCol][movedIdx];
        // 完整键 = 棋子键 + 轮次键；board-only 键（不含轮次）用于重复局面检测
        f.deltaHi = dHi ^ zobristTurnHi;
        f.deltaLo = dLo ^ zobristTurnLo;
        f.boardDeltaHi = dHi;
        f.boardDeltaLo = dLo;

        // 王位置：原地改 row/col（不新建对象），undo 从帧还原
        f.wasKing = moved[0] === PIECE_TYPES.KING;
        f.kingIsWhite = moved[1];
        if (f.wasKing) {
            const kp = f.kingIsWhite ? searchKingPos.white : searchKingPos.black;
            f.oldKingRow = kp.row; f.oldKingCol = kp.col;
            kp.row = move.toRow; kp.col = move.toCol;
        }

        // 增量维护静态分（子力+位置价值，正分=对黑方有利）：
        //   - 移除 from 格走子的分值
        //   - 移除 to 格被吃棋子的分值（若有）
        //   - 加上走子落在 to 格后的分值
        const fromType = moved[0], fromWhite = moved[1];
        let scoreDelta = fromWhite
            ? (pieceValues[fromType] + positionValues[fromType][9 - move.fromRow][move.fromCol])
            : -(pieceValues[fromType] + positionValues[fromType][move.fromRow][move.fromCol]);
        if (captured) {
            const toType = captured[0], toWhite = captured[1];
            scoreDelta += toWhite
                ? (pieceValues[toType] + positionValues[toType][9 - move.toRow][move.toCol])
                : -(pieceValues[toType] + positionValues[toType][move.toRow][move.toCol]);
        }
        scoreDelta += fromWhite
            ? -(pieceValues[fromType] + positionValues[fromType][9 - move.toRow][move.toCol])
            : (pieceValues[fromType] + positionValues[fromType][move.toRow][move.toCol]);
        f.scoreDelta = scoreDelta;

        // 空着裁剪守护：主力子计数（被吃方 -1；走子方的子还在盘上，计数不变）
        f.capturedMajorSide = -1;
        if (captured && captured[0] >= PIECE_TYPES.ROOK && captured[0] <= PIECE_TYPES.BISHOP) {
            f.capturedMajorSide = captured[1] ? 1 : 0;
            nonPawnMajor[f.capturedMajorSide]--;
        }

        // 执行移动
        board[move.fromRow][move.fromCol] = null;
        board[move.toRow][move.toCol] = moved;
        currentZobristHi ^= f.deltaHi;
        currentZobristLo ^= f.deltaLo;
        currentZobristKey = combineKey(currentZobristHi, currentZobristLo);
        currentBoardHi ^= f.boardDeltaHi;
        currentBoardLo ^= f.boardDeltaLo;
        currentBoardKey = combineKey(currentBoardHi, currentBoardLo);
        searchScore += scoreDelta;
    }

    function unmakeSearchMove() {
        const f = undoFrames[--undoStackTop];
        const board = gameState.board;
        board[f.fromRow][f.fromCol] = f.moved;
        board[f.toRow][f.toCol] = f.captured;
        currentZobristHi ^= f.deltaHi;
        currentZobristLo ^= f.deltaLo;
        currentZobristKey = combineKey(currentZobristHi, currentZobristLo);
        currentBoardHi ^= f.boardDeltaHi;
        currentBoardLo ^= f.boardDeltaLo;
        currentBoardKey = combineKey(currentBoardHi, currentBoardLo);
        searchScore -= f.scoreDelta;
        if (f.wasKing) {
            const kp = f.kingIsWhite ? searchKingPos.white : searchKingPos.black;
            kp.row = f.oldKingRow; kp.col = f.oldKingCol;
        }
        if (f.capturedMajorSide >= 0) {
            nonPawnMajor[f.capturedMajorSide]++;
        }
    }

    // 兼容 API（test-engine.js 契约）：走子并返回撤销闭包（测试按 LIFO 顺序使用）
    function makeAIMoveInternal(move) {
        makeSearchMove(move);
        return function undo() { unmakeSearchMove(); };
    }

    // 初始化搜索上下文（每次 findBestMove 开始时调用）：
    // Zobrist 键（完整 + board-only）、TT 代次、启发式表衰减、王位置缓存、
    // 主力子计数、对局历史重复键。
    // P5：TT 与杀手/历史表跨回合保留（TT 用代次标记淘汰旧条目）。
    function initSearchContext() {
        computeZobristKeys(); // 默认按黑方行棋；执白搜索时由 findBestMove 翻转轮次键
        searchScore = computeStaticScore(gameState.board);
        ttGeneration++; // 上一回合条目降为旧代：满表时优先淘汰，本回合内持续复用
        initHeuristics(); // 历史得分衰减一半（杀手/历史表跨回合保留）

        // 初始化王位置缓存（搜索开始时全盘找一次，后续由 makeSearchMove 增量维护）
        searchKingPos.white = null;
        searchKingPos.black = null;
        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = gameState.board[row][col];
                if (piece && piece[0] === PIECE_TYPES.KING) {
                    if (piece[1]) searchKingPos.white = { row, col };
                    else searchKingPos.black = { row, col };
                }
            }
        }

        // 主力子计数（空着裁剪守护）：车/马/炮/象
        nonPawnMajor[0] = 0;
        nonPawnMajor[1] = 0;
        for (let row = 0; row < 10; row++) {
            for (let col = 0; col < 9; col++) {
                const piece = gameState.board[row][col];
                if (piece && piece[0] >= PIECE_TYPES.ROOK && piece[0] <= PIECE_TYPES.BISHOP) {
                    nonPawnMajor[piece[1] ? 1 : 0]++;
                }
            }
        }

        // 对局历史中出现过的局面（board-only 口径），供搜索内重复判和检测
        gameHistoryKeys = new Set();
        for (const snap of gameState.boardHistory) {
            gameHistoryKeys.add(computeBoardKeyFromBoard(snap));
        }

        searchPathKeys.length = 0;
        searchPathKeySet.clear();
        undoStackTop = 0;
        searchStats = { nodes: 0, qnodes: 0, depth: 0, timeMs: 0, rootValue: 0 };
    }

    // ============ 开局多样性（P5） ============
    // 引擎完全确定性：同一难度、同一开局序列下 AI 每局走出完全相同的棋。
    // 在 AI 每局的前两手（boardHistory ≤ 3），用浅层全窗扫描取"接近最优"的
    // 走法池，随机挑选其一——对局有变化而不明显损失棋力（池内分差 ≤ 约 0.5 兵）。
    const OPENING_DIVERSITY_MARGIN = 1.5; // 与最优分值的最大允许差距
    const OPENING_DIVERSITY_POOL = 4;     // 候选池上限（取分值最高的前几个）
    const OPENING_DIVERSITY_MIN_PIECES = 24; // 子力数守卫：低于此值视为非开局形态，不随机化

    function pickDiverseOpeningMove(rootIsWhite) {
        try {
            // 扫描独享时限（扫描本身极浅，一般远小于此限）
            const savedDeadline = searchDeadline;
            searchDeadline = Math.min(savedDeadline, Date.now() + 1500);
            try {
                const moves = getAllPseudoLegalMoves(rootIsWhite, null);
                const scored = [];
                for (const move of moves) {
                    makeSearchMove(move);
                    if (isInCheck(rootIsWhite,
                            rootIsWhite ? searchKingPos.white : searchKingPos.black)) {
                        unmakeSearchMove();
                        continue;
                    }
                    let value;
                    try {
                        // 深度 2 全窗：根走法 + 对手应对（含静态搜索，无吃子盲区）
                        value = -negamax(1, -Infinity, Infinity, 1, !rootIsWhite);
                    } finally {
                        unmakeSearchMove();
                    }
                    scored.push({ move, value });
                }
                if (!scored.length) return null;
                let best = -Infinity;
                for (const s of scored) if (s.value > best) best = s.value;
                const pool = scored
                    .filter(s => s.value >= best - OPENING_DIVERSITY_MARGIN)
                    .sort((a, b) => b.value - a.value)
                    .slice(0, OPENING_DIVERSITY_POOL);
                if (pool.length <= 1) return null;
                return pool[Math.floor(Math.random() * pool.length)];
            } finally {
                searchDeadline = savedDeadline;
            }
        } catch (e) {
            if (e === SEARCH_TIMEOUT) return null; // 扫描超时：退回主搜索结果
            throw e;
        }
    }

    function findBestMove() {
        const startTime = Date.now();
        const maxTime = 5000; // 限制搜索时间为5秒
        const maxDepth = gameState.aiDepths[gameState.aiDifficulty];

        // P5：negamax 化后根节点可以是任意执子方（AI 执黑/执白/自对弈均可）
        const rootIsWhite = gameState.currentPlayer;
        initSearchContext();
        if (rootIsWhite) {
            // initSearchContext 默认按"黑方行棋"组装键；白方行棋时翻转轮次键
            currentZobristHi ^= zobristTurnHi;
            currentZobristLo ^= zobristTurnLo;
            currentZobristKey = combineKey(currentZobristHi, currentZobristLo);
        }
        searchDeadline = startTime + maxTime;

        let depth = 1;
        let bestMove = null; // 上一次完整搜完的最佳走法（兜底）
        let bestValue = 0;

        while (depth <= maxDepth) {
            let currentBestMove = null;
            let currentBestValue = -Infinity;
            let anyLegal = false;
            let passWindowFull = true; // 当前 pass 是否全窗口（超时部分结果的可信前提）

            try {
                // 根节点走法也用启发式排序（TT bestMove 优先，便于深层搜索尽早命中）
                const moves = getAllPseudoLegalMoves(rootIsWhite, {
                    ply: 0,
                    ttBestMove: bestMove, // 以上一轮迭代的最佳走法作为 PV
                    killers: killerMoves[0],
                    history: historyTable
                });

                // Aspiration window（P5）：以上一层分值为中心的小窗口起步，miss 后全窗重搜。
                // 深度 1、尚无上轮结果、杀分附近时直接全窗。
                let aspAlpha = -Infinity, aspBeta = Infinity;
                if (depth >= 2 && bestMove && Math.abs(bestValue) < MATE_BOUND) {
                    aspAlpha = bestValue - 1;
                    aspBeta = bestValue + 1;
                }

                for (;;) {
                    passWindowFull = aspAlpha === -Infinity;
                    currentBestMove = null;
                    currentBestValue = -Infinity;
                    anyLegal = false;
                    let alpha = aspAlpha, beta = aspBeta;

                    for (const move of moves) {
                        makeSearchMove(move);
                        // 根节点懒合法性检查
                        if (isInCheck(rootIsWhite,
                                rootIsWhite ? searchKingPos.white : searchKingPos.black)) {
                            unmakeSearchMove();
                            continue;
                        }
                        anyLegal = true;
                        let value;
                        try {
                            if (currentBestMove === null) {
                                // 第一个合法走法：全窗口
                                value = -negamax(depth - 1, -beta, -alpha, 1, !rootIsWhite);
                            } else {
                                // 根节点 PVS：零窗口试探，窗口内提升才全窗重搜
                                value = -negamax(depth - 1, -alpha - 1, -alpha, 1, !rootIsWhite);
                                if (value > alpha && value < beta) {
                                    value = -negamax(depth - 1, -beta, -alpha, 1, !rootIsWhite);
                                }
                            }
                        } finally {
                            unmakeSearchMove(); // 超时抛 SEARCH_TIMEOUT 时也保证棋盘/Zobrist 键还原
                        }

                        if (value > currentBestValue) {
                            currentBestValue = value;
                            currentBestMove = move;
                        }
                        if (value > alpha) alpha = value;
                    }

                    if (!anyLegal) break; // 根节点无合法走法：已被将死/困毙

                    // aspiration miss（fail-low 全部低于下界 / fail-high 越上界）：全窗重搜一次
                    if (!passWindowFull &&
                        (currentBestValue <= aspAlpha || alpha >= aspBeta)) {
                        aspAlpha = -Infinity;
                        aspBeta = Infinity;
                        continue;
                    }
                    break;
                }

                if (!anyLegal) break; // 根节点无合法走法：已被将死/困毙

                // 本层完整搜完，更新 bestMove（跨迭代复用 TT 与 PV）
                bestMove = currentBestMove;
                bestValue = currentBestValue;
                searchStats.depth = depth;
                depth++;
                // P6：进度经钩子上报（主线程更新状态栏；Worker 线程 postMessage 给主线程）
                if (reportSearchProgress) reportSearchProgress(depth - 1);
            } catch (e) {
                if (e === SEARCH_TIMEOUT) {
                    // 超时打断。本轮根走法按启发式排序（上一轮最佳置顶），
                    // 只要已完整搜完至少一个根走法（且当前 pass 为全窗口），
                    // 其值就是真实的本层深度值，且后续走法只有搜出更高值才会替换——
                    // 采用部分结果不劣于上一层完整结果。
                    // aspiration 窗口下的部分结果只是窗口边界值（可能失真），不采用，
                    // 保留上一层完整结果。
                    if (passWindowFull && currentBestMove !== null) {
                        bestMove = currentBestMove;
                        bestValue = currentBestValue;
                    }
                    break;
                }
                throw e; // 真实异常重新抛出
            }
        }

        // P5：开局多样性——仅 AI 每局前两手且盘面子力充足时启用。
        // 子力数守卫排除战术局面（测试用残局、对杀形态等）：
        // 这类局面常有多个等值胜着（将死/困毙同分），随机化会替换掉关键胜着的确定性。
        if (bestMove && gameState.boardHistory.length <= 3) {
            let pieceCount = 0;
            const countBoard = gameState.board;
            for (let r = 0; r < 10 && pieceCount < OPENING_DIVERSITY_MIN_PIECES; r++) {
                for (let c = 0; c < 9; c++) {
                    if (countBoard[r][c]) pieceCount++;
                }
            }
            if (pieceCount >= OPENING_DIVERSITY_MIN_PIECES) {
                const diverse = pickDiverseOpeningMove(rootIsWhite);
                if (diverse) {
                    bestMove = diverse.move;
                    bestValue = diverse.value;
                }
            }
        }

        searchStats.timeMs = Date.now() - startTime;
        searchStats.rootValue = bestMove ? bestValue : 0;
        return bestMove;
    }

    // ============ AI 后台搜索（P6：Web Worker） ============
    // 搜索在独立 Worker 线程执行（同一份 script.js，Worker 环境无 document 走消息分支），
    // 主线程 UI 全程不冻结。Worker 生命周期跨回合保留，TT / 杀手表 / 历史表随之跨回合复用。
    let aiWorker = null;
    let aiWorkerFailed = false; // Worker 创建失败（如 file:// 直开）后降级为主线程同步搜索
    let aiRequestId = 0;       // 请求序号：重开/切模式后作废未返回的过期结果
    let reportSearchProgress = null; // 搜索进度上报钩子（findBestMove 每搜完一层调用）

    function ensureAIWorker() {
        if (aiWorker || aiWorkerFailed) return aiWorker;
        try {
            // 复用 script.js 作为 Worker 脚本：文件内按环境分发，无需第二份引擎代码
            aiWorker = new Worker('script.js');
            aiWorker.onmessage = (e) => {
                const msg = e.data;
                if (!msg) return;
                if (msg.type === 'progress') {
                    // 深度进度（AI 仍在思考，requestId 必然有效，仍校验以防万一）
                    if (msg.requestId === aiRequestId && gameState.aiThinking) {
                        statusText.textContent = `AI思考中...深度 ${msg.depth}`;
                    }
                    return;
                }
                if (msg.type === 'error') {
                    // 后台搜索异常：主线程盘面未动，降级为同步重搜一次
                    fallbackSyncAIMove(msg.requestId);
                    return;
                }
                if (msg.type === 'result' && msg.requestId === aiRequestId) {
                    applyAIMoveResult(msg.move, msg.stats);
                }
                // requestId 不匹配 = 过期结果（已重开/切模式），直接丢弃
            };
            aiWorker.onerror = () => {
                // 迟到的 onerror（P7）：本次请求已被 Worker 结果兑现（搜索完成、aiThinking 已复位），
                // 说明 Worker 本身可用，多半是收尾期异常——只重建实例，不降级、不补搜。
                if (!gameState.aiThinking) {
                    terminateAIWorker();
                    return;
                }
                // Worker 加载失败（file:// 协议等）：标记降级，当前请求回退同步搜索
                aiWorkerFailed = true;
                terminateAIWorker();
                fallbackSyncAIMove(aiRequestId);
            };
        } catch (e) {
            aiWorkerFailed = true;
            aiWorker = null;
        }
        return aiWorker;
    }

    function terminateAIWorker() {
        if (aiWorker) {
            aiWorker.terminate();
            aiWorker = null;
        }
    }

    // 重开 / 切换模式时调用：终止后台搜索并作废未返回的结果
    function cancelAISearch() {
        aiRequestId++;
        terminateAIWorker();
    }

    // 延迟触发 AI 行棋（P6）：走子动画后延迟 500ms 才真正 makeAIMove。
    // 触发时校验局面未变——否则玩家在延迟窗口内悔棋后，过期触发会让 AI 替玩家行棋
    //（复现：白方走子 → 动画结束排程触发 → 窗口内悔棋 → 触发仍开火 → AI 以白方视角搜索并落子）。
    function scheduleAIMove(delay, expected) {
        setTimeout(() => {
            if (gameState.gameOver || gameState.aiThinking) return;
            if (expected &&
                (gameState.currentPlayer !== expected.player ||
                 gameState.historyIndex !== expected.historyIndex)) {
                return; // 排程后局面已变化（悔棋/重开等），触发作废
            }
            if (!isAISide(gameState.currentPlayer)) return; // 轮到的已不是 AI 执子方
            makeAIMove();
        }, delay);
    }

    // 主线程把 Worker 返回的最佳走法落盘（与旧版同步路径相同的 UI 收尾）
    function applyAIMoveResult(bestMove, stats) {
        if (bestMove) {
            movePiece(bestMove.fromRow, bestMove.fromCol, bestMove.toRow, bestMove.toCol);
        } else {
            // AI无合法移动，说明被将死或困毙，游戏结束（P5：AI 可执白或执黑，胜利方随之变化）
            gameState.gameOver = true;
            statusText.innerHTML = `<span style="color:#a32114;font-weight:bold;">${gameState.aiColor === 'white' ? '黑方胜利！' : '红方胜利！'}</span>`;
            currentPlayerText.textContent = '游戏结束';
            turnIndicator.style.background = 'transparent';
        }
        gameState.aiThinking = false;
        if (stats) searchStats = stats;
    }

    // Worker 不可用/异常时的同步降级：退回旧版行为（搜索期间 UI 冻结，但游戏可继续）
    function fallbackSyncAIMove(requestId) {
        if (requestId !== aiRequestId) return;
        // 迟到降级守卫（P7）：该请求若已被 Worker 结果兑现（aiThinking 已复位），
        // 不得再按"当前行棋方"补搜落子——否则 AI 会替玩家走一手。
        if (!gameState.aiThinking) return;
        setTimeout(() => {
            if (requestId !== aiRequestId) return;
            let bestMove = null;
            try {
                bestMove = findBestMove();
            } catch (err) {
                bestMove = null; // 与旧版一致：异常时视为无合法走法收尾
            }
            applyAIMoveResult(bestMove, null);
        }, 30);
    }

    // AI移动函数，使用当前难度
    function getDifficultyName(difficulty) {
        const names = { easy: '简单', medium: '中等', hard: '困难' };
        return names[difficulty];
    }
    
    function makeAIMove() {
        if (gameState.gameOver || gameState.aiThinking) return;
        
        gameState.aiThinking = true;
        statusText.textContent = `AI思考中 (${getDifficultyName(gameState.aiDifficulty)}难度)...`;

        const requestId = ++aiRequestId;
        const worker = ensureAIWorker();
        if (worker) {
            // 发送盘面快照给后台线程搜索（boardHistory 供搜索内重复判和与开局多样性判断）
            worker.postMessage({
                type: 'search',
                requestId,
                board: gameState.board.map(row =>
                    row.map(cell => (cell ? [cell[0], cell[1]] : null))),
                currentPlayer: gameState.currentPlayer,
                difficulty: gameState.aiDifficulty,
                boardHistory: gameState.boardHistory,
            });
        } else {
            fallbackSyncAIMove(requestId);
        }
    }

    // ============ 调试/测试钩子（P4） ============
    // 暴露引擎内部给自动化测试（test-engine.js）与控制台调试使用，不影响正常游戏。
    // P6：Worker 环境没有 window，跳过挂载；Node 测试与浏览器主线程照常暴露。
    if (typeof window !== 'undefined') {
    window.__bishopEngine = {
        gameState,
        PIECE_TYPES,
        pieceValues,
        MATE,
        MATE_BOUND,
        initialSetup,
        getBasicMoves,
        getPossibleMoves,
        wouldBeInCheck,
        isSquareAttacked,
        isInCheck,
        isPlayerMated,
        getAllPseudoLegalMoves,
        evaluateBoard,
        negamax, // P5：调试/测试用（negamax 化后暴露主搜索引擎）
        setSearchDeadline,
        isRepetitionDraw,
        computeBoardKeyFromBoard,
        computeStaticScore,
        initSearchContext,
        findBestMove,
        makeAIMoveInternal,
        getStats: () => searchStats,
        getStaticScore: () => searchScore,
        movePiece, // P6：测试/调试用（worker-smoke.js 直接驱动玩家走子，覆盖动画窗口悔棋复现）
        seeCapture, // P6：测试/调试用（SEE 正确性验证）
        getAllCaptures, // P6：测试/调试用（SEE 排序验证）
    };
    }

    // ============ UI 初始化（P6：原 DOMContentLoaded 闭包体的 UI 部分） ============
    // 元素查找与事件绑定推迟到 DOM 就绪后；Worker 分支不会调用本函数。
    function initUI() {
        chessboard = document.getElementById('chessboard');
        statusText = document.getElementById('statusText');
        currentPlayerText = document.getElementById('currentPlayer');
        turnIndicator = document.getElementById('turnIndicator');
        gameModeText = document.getElementById('gameModeText');
        modeBtn = document.getElementById('modeBtn');
        easyBtn = document.getElementById('easyBtn');
        mediumBtn = document.getElementById('mediumBtn');
        hardBtn = document.getElementById('hardBtn');
        humanFirstBtn = document.getElementById('humanFirstBtn');
        aiFirstBtn = document.getElementById('aiFirstBtn');
        sidePanel = document.getElementById('sidePanel');

        modeBtn.addEventListener('click', switchGameMode);
        document.getElementById('restartBtn').addEventListener('click', initBoard);
        document.getElementById('undoBtn').addEventListener('click', undoMove);
        easyBtn.addEventListener('click', () => setDifficulty('easy'));
        mediumBtn.addEventListener('click', () => setDifficulty('medium'));
        hardBtn.addEventListener('click', () => setDifficulty('hard'));
        humanFirstBtn.addEventListener('click', () => setFirstHand(false));
        aiFirstBtn.addEventListener('click', () => setFirstHand(true));

        // 搜索进度钩子（P6）：状态栏实时显示搜索深度
        reportSearchProgress = (depth) => {
            statusText.textContent = `AI思考中...深度 ${depth}`;
        };

        initBoard();
    }

    // ============ 入口分发（P6） ============
    if (typeof document === 'undefined' && typeof importScripts === 'function') {
        // Worker 分支：监听主线程请求，在后台线程执行 findBestMove。
        // Worker 实例跨回合存活：TT / 杀手表 / 历史表随 initSearchContext 跨回合保留。
        let workerRequestId = 0;
        reportSearchProgress = (depth) => {
            self.postMessage({ type: 'progress', requestId: workerRequestId, depth });
        };
        self.onmessage = (e) => {
            const msg = e.data;
            if (!msg || msg.type !== 'search') return;
            workerRequestId = msg.requestId;
            // 用主线程发来的盘面快照覆盖本地 gameState（Worker 自持一份独立状态）
            gameState.board = msg.board;
            gameState.currentPlayer = msg.currentPlayer;
            gameState.aiDifficulty = msg.difficulty;
            gameState.boardHistory = msg.boardHistory;
            try {
                const move = findBestMove();
                self.postMessage({
                    type: 'result',
                    requestId: msg.requestId,
                    move,
                    stats: { ...searchStats },
                });
            } catch (err) {
                self.postMessage({
                    type: 'error',
                    requestId: msg.requestId,
                    message: String(err && err.message || err),
                });
            }
        };
    } else {
        // 浏览器 / Node 测试分支：与改造前一致，DOMContentLoaded 后初始化 UI
        document.addEventListener('DOMContentLoaded', initUI);
    }
