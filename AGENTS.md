# 仓库协作规则

## WebUI 设计与审查

- 对 `web/` 下的用户可见改动，使用 [nq2am-ui-design](.agents/skills/nq2am-ui-design/SKILL.md)。产品流程见 [PRODUCT.md](.agents/skills/nq2am-ui-design/PRODUCT.md)，视觉与交互规范见 [DESIGN.md](.agents/skills/nq2am-ui-design/DESIGN.md)。
- 明确当前任务、可见范围、主操作与恢复路径；使用渐进式披露降低视觉噪音，同时保持歌单与匹配列表的高可读信息密度。保留显式用户决策（手动选曲、标记不匹配、按需触发 Agent 匹配、创建 Apple Music 歌单）以及普通匹配与 Agent 匹配的明确区分。
- 按需结合 [Impeccable](.agents/skills/impeccable/SKILL.md)。在仓库根目录使用 `.agents/skills/impeccable/scripts/impeccable context --target '.agents/skills/nq2am-ui-design/SKILL.md'` 加载上下文，并分别检查受影响的 `web/` 文件；指南统一保存在该 skill 目录中。仓库规则优先。
- 审查任务只输出发现与建议，不修改源码；UI 修改后需在中英文下对比桌面端与移动端行为，并用 `pnpm run build:web` 验证构建，严格遵守下方禁止新增测试的规定。

## 唯一匹配评测：356 首真实网易云歌单

主代理和子代理只准使用 `scripts/agent-playlist-eval.mjs` 对指定的 **356 首真实歌单**做全量评测。禁止运行其他匹配评测，包括 smoke test、10 题合成目录、生成数据、模拟服务、离线回放和抽样子集。不得用回归测试通过数、构建成功或历史成绩证明匹配效果。

- **评测文件只放仓库内。** 私人歌单、快照、报告、日志和临时评测文件统一存放在仓库根目录的 `.benchmarks/` 下，已由 `.gitignore` 忽略。不得写入 `~/.local` 等仓库外目录，不得强制加入 Git。每轮使用独立输出目录，不覆盖既有记录。
- **固定输入。** 使用 `.benchmarks/v27-oauth/playlist.json`，在仓库根目录按 `.benchmarks/v27-oauth/inputs.sha256` 核对输入文件，保留全部条目和原始顺序。不得自行换歌单、刷新快照、删题或挑曲重跑。
- **先跑基线，再改策略。** 每轮改动后用相同条件重跑全量，固定 `tr` 账户区、四库快照、模型、并发和预算。仅改 Agent 时，两版复用同一份 `.benchmarks/v27-oauth/ordinary-after-backoff.json`，处理全部未匹配项，包括请求失败项；改普通匹配时，两版必须从同一份 `playlist.json` 分别重跑普通匹配，再完成整单 Agent 评测。
- **只用 Codex OAuth。** 使用本机 ChatGPT 登录和 `--agent --codex --workers 2`，禁止使用或回退到 API Key。通过 `--verify-store` 只读核验两版结果，不创建歌单或写入资料库。不得启动未经授权的付费评测。
- **逐曲对照。** 分别报告正确匹配、误配、弃权（`no_match` / `uncertain`）和执行失败，列出新增命中、丢失命中及换错 ID 的条目，同时比较 `selectedId` 和 `appleMusicId`。没有真值时标明正确和误配数未知，不得把覆盖率、可播性或 ISRC 核验当成准确率。
- **无法完成对照就暂停。** 快照缺失、输入不一致、限流或其他故障导致对照不完整时，先说明原因、保留失败记录，暂停修改匹配策略。不得把执行失败算成弃权，不得改用其他评测或宣称优化有效。

## 测试与脚本边界

- **禁止新增测试。** 主代理和子代理均不得新增、扩写或改写测试用例、测试夹具、断言或评分判据，不得新增测试脚本，也不得在临时目录另写测试。
- **仅允许修改上述整单评测脚本的认证方式、调用接口和结果统计。** 必须保持题目、顺序、输入数据、预期结果和计分逻辑不变。除此之外，不得扩写或改写测试脚本。
