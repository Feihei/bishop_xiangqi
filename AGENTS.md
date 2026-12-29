# AGENTS.md — 编码代理工作指南

面向在本仓库工作的编码代理 / AI 助手。游戏玩法、变体规则与 AI 算法细节见 `README.md`，本文件只记录开发与验证约定，避免与 README 重复。

## 项目概览

- 纯前端单页游戏：原生 HTML / CSS / JavaScript，**无任何依赖、无构建步骤**。
- 所有游戏逻辑与 AI 引擎都在 `script.js` 一个文件内（顶层作用域，文件末尾按环境分发）。
- P6：`script.js` 同时作为主线程脚本与 Web Worker 脚本（同一份代码）：主线程负责 UI、走子应用与消息调度，AI 搜索在 Worker 线程异步执行（消除思考期 UI 冻结）；Worker 创建失败（如 file:// 直开）自动降级为主线程同步搜索。UI 元素查找与事件绑定集中在 `initUI()`。
- Node 仅用于运行测试与基准脚本（同样无依赖）。

## 常用命令

```bash
node test-engine.js                      # 引擎全量测试套件（改动 script.js 后必须跑）
node test-worker.js                      # Worker 层测试：调度/悔棋/难度交互回归（改动交互层后运行）
node bench.js                            # 性能基准：各难度搜索 + Zobrist 微基准
node ai-vs-ai.js sanity                  # 自对弈正确性验证
node ai-vs-ai.js smoke                   # 快速对弈冒烟（easy / medium 各一局）
node ai-vs-ai.js full g1 g2 g3           # 完整平衡性测试（可拆多进程并行）
python -m http.server 8000               # 本地预览（或直接双击 index.html）
```

## script.js 结构地图

按文件内 `// ============ ... ============` 分区注释定位：

| 分区 | 内容 |
| --- | --- |
| 文件开头 | `gameState`（棋盘、行棋方、模式、AI 难度/深度）、`PIECE_TYPES`（棋子编码为 `[type, isWhite]` 二元数组，`true` 为白方） |
| 反向射线攻击检测 | `isSquareAttacked` 从目标格向外扫描攻击者 |
| Zobrist 哈希基础设施 | int32 双键（hi/lo 模拟 64 位），组合键取 53 位防精度溢出 |
| Transposition Table | 置换表跨回合保留，按代次淘汰旧条目 |
| 评估 | 子力 + 位置价值表，随走子增量维护 | SEE | 静态交换评估（swap-off），主搜索吃子排序与静态搜索 delta 剪枝 |
| negamax 主搜索 | PVS、空着裁剪、LMR、Aspiration Windows、静态搜索、SEE 排序 |
| 栈式 make/unmake | 预分配撤销帧，`makeAIMoveInternal(move)` 返回撤销函数 |
| 开局多样性 | 前两手从接近最优候选池随机挑选 |
| 调试/测试钩子 | 引擎以 `window.__bishopEngine` 暴露（`findBestMove`、`getStats`、`MATE_BOUND`、`isPlayerMated`、`movePiece` 等） |

## 引擎关键约定（改引擎前必读）

1. **黑方视角硬编码**：`findBestMove` 的 maximizer 固定为黑方。让 AI 执白时靠镜像法（换色 + 行翻转）实现，见 `ai-vs-ai.js` 头部注释。评估与走法生成必须保持对该镜像变换对称。
2. **伪合法生成 + 懒合法性验证**：走法先生成后验证，合法性检查内嵌在搜索/静态搜索中；新增走法分支时不要在生成阶段做全量验证。
3. **增量状态必须一致**：Zobrist 键、增量静态分、王位置缓存都在 make/unmake 中增量维护，任何改动须保证搜索后棋盘、行棋方、增量分完全还原（测试 3、6、7 会检查）。
4. **mate 分数**：以 `MATE_BOUND = 90000` 为界，从 TT 读出时按 ply 校正；困毙与将死同值（游戏规则"困毙同负"）。
5. **搜索时限**：easy/medium/hard 深度见 `gameState.aiDepths`，5 秒墙钟兜底；调试可用测试钩子直接设时限。
6. **SEE 与攻击语义同步**：SEE 的攻击者识别（`seeLeastValuableAttacker`）必须与 `isSquareAttacked` 的反向射线语义逐条一致（车/炮/象/马/士/将/兵、蹩马腿、炮架、九宫半场限制），并受 `SEE_REMOVED` 虚拟腾空标记影响（交换中的 X-ray/炮架重算）。改动任一侧时两侧都要核对，否则排序与合法性判定脱节。
7. **easy 评估噪声**：easy 难度在叶评估叠加确定性噪声（`easyEvalNoise`，由 board-only Zobrist 双键哈希派生，幅度 ±3 ≈ ±1 个兵）。必须保持确定性——改成 `Math.random` 会让置换表缓存的分数自相矛盾；幅度调整时注意别超过小棋子价值导致 easy 送子。

## 测试与验证要求

- 改 `script.js`（引擎、走法、评估、UI 逻辑）后**必须**运行 `node test-engine.js`，全部断言通过才算完成。
- 涉及 Worker 调度、悔棋/难度交互或 `makeAIMove` 相关逻辑的改动，另跑 `node test-worker.js`（覆盖动画窗口悔棋回归等交互层断言）。
- 涉及搜索或评估的性能相关改动，另跑 `node bench.js` 对比节点数/耗时，避免性能回退。
- 涉及开局随机性或平衡性改动，跑 `node ai-vs-ai.js sanity && node ai-vs-ai.js smoke`。
- 三个测试脚本都通过 `makeStubEl()` DOM 桩在 Node 中直接加载 `script.js`，无需浏览器；修改 `script.js` 顶层结构时注意保持桩兼容。
- `ai-vs-ai-progress-*.jsonl` 与 `ai-vs-ai-results-*.json` 是运行产物（已加入 `.gitignore`，支持断点续跑），**不要提交、不要手工编辑**。

## 手写体字体（851LakeusNightWriting）

- 标题 `h1`、棋子 `.piece`、按钮 `.btn` 使用手写体 `@font-face`（族名 `LakeusNight`），回退顺序为 KaiTi/STKaiti/雅黑——字体文件缺失时页面照常显示。
- 字体子集 `fonts/851LakeusNightWriting-subset.woff2`（约 46KB）**必须入库**：GitHub Pages 等纯仓库部署只发布仓库内容，字体不入库页面就会缺字回落楷体。原始 27.5MB 字体才不入库（`.gitignore` 拦截 `fonts/*.ttf`）。
- **改动页面文案（index.html / script.js / style.css 里的中文）后必须重新子集化**，否则新字在页面上会渲染成空白：
  ```bash
  pip install fonttools brotli   # 仅首次需要
  python tools/subset-font.py
  ```
  脚本自动从三个源文件抽取字符集（script.js 只取字符串字面量、跳过注释），生成 woff2 并打印体积；源字体缺字会直接报错。

## 代码风格

- 无框架、无第三方依赖；新功能优先在现有单文件结构内按分区注释扩展。
- 注释与日志使用中文，注释说明"为什么"（含轮次标记如 P4/P5），与现有风格一致。
- 棋盘坐标统一为 `board[row][col]`，`row 0` 为黑方底线、`row 9` 为白方底线。
- UI 相关改动需在浏览器中实际验证（元素存在、事件绑定、模式切换循环正常）。

## Git 约定

- 换行符统一 LF，由 `.gitattributes` 强制（`* text=auto eol=lf`），不要在提交中混入 CRLF。
- 提交信息用中文一行式，参考现有历史（如"ai算法P4轮优化"）。
