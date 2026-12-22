# 可调试歌曲匹配 Agent

1. 在设置页的 **Agent / LLM API** 填写 OpenAI 兼容 Base URL、模型和可选密钥，保存。
2. **测试工具调用连接** 使用当前表单，不保存；空密钥保留已保存密钥。测试会发送一次最小 function-call 对话，可能计费（瞬时错误或参数兼容处理可能重试）。
3. 先完成普通匹配，在 **Agent 匹配（N）** 旁选择范围：请求失败、未找到、评分未通过、存在歧义、已选择或全部，与普通重试使用相同分组。默认「已选择」仅处理勾选歌曲；切换到问题分类标签时，范围会随标签切换。确认数量后点击 Agent 按钮；选择范围本身不会发起请求。普通匹配和普通重试不会调用 LLM。
4. 原列表保持可见。只有通过服务端校验、确认账户区域可用的匹配才替换原结果；其他结论仅附加执行记录。完成后仍可人工改选；显式普通重试会清除重试行的旧 Agent 记录。
5. 使用报告中的路径查看本地日志。日志不会自动清理，包含歌曲信息和完整的脱敏模型上下文，请勿随意公开。

## 多 Agent 怎么协作

普通匹配不变。用户启动 Agent 后，先在本地核对身份、发行和版本，再由主模型选歌。**只有依赖新条件性证据的选择才需要第二个模型会话复核**。它与主模型使用相同的模型配置和服务，不是第三方人工审核，也不是把多个模型的答案多数表决。

1. **固定批次证据。** [batchReview.ts](../server/agent/batchReview.ts) 在第一首之前读取本批的普通候选。人工选择、既有 Agent 选择和有 Agent 记录的行不参与跨曲佐证。相同来源、专辑名与封面地址仅用于分组，不下载封面。两首不同歌若有相同的 Apple 专辑 ID、地区、相符的艺人、对应的专辑名版本后缀，且各自 ID 和 ISRC 均不同、时差方向及数值相符（两首偏移量相差不超过 20 ms），可支持 `release_edition`，不适用于任意混音或现场版。其他曲目共同署名只能给出检索线索。
2. **核查姓名。** [artistReview.ts](../server/agent/artistReview.ts) 对照当地发行、曲名、版本、时差和完整联合署名；用未截断的反向别名组核对一一对应关系。必须有独立佐证才允许 `anchored_alias` 或 `anchored_name`，不改变全局索引。存在争议的已展示候选最多触发一次本地主动 `lookup_artist_aliases`（最多五个名字，计入查询预算）。主模型可再查其他名字。含歧义的查询回执不能作为正向依据。
3. **核查发行。** [releaseIndex.ts](../src/apple/releaseIndex.ts) 在独立 Worker 中按本批专辑投影本地的 `alias-dumps/{vocadb,utaitedb,touhoudb}-dump.zip`；[releaseReview.ts](../server/agent/releaseReview.ts) 用唯一的发行曲目、角色、完整演唱者和时长校验，已有碟轨号不得矛盾。普通同名、只有作曲署名、成员关系或相邻曲目的歌手不够。源端省略通用 `Remix` 标签时，仅同一发行曲目明确记录为 Remix 且两端时长毫秒一致才可能得到 `catalog_remix`。`catalogCredit` 记录来源、专辑与歌曲 ID、碟轨，不同于手工 `releaseCredit`。
4. **主模型与账户区。** 模型只可提交已展示、已引用的候选。服务端重新计算阻断项；外区还需在账户区查 ISRC。新增的 [本地化核验](../server/agent/localizedReview.ts) 仅限已通过源录音校验的日区候选映射到其他区，要求相同目录 ID、ISRC、毫秒时长和发行日期，并校验所有署名、客唱、角色与声优的绑定及版本。严格假名转写与别名证据只在该映射内生效。
5. **独立反证。** [independentReview.ts](../server/agent/independentReview.ts) 为有身份佐证、数据库逐曲署名或 `localized_credits` 映射的提案建立新上下文。即使原区署名无争议，只要账户区需要条件性证据，也会保留单独的 `accountEvidence` 并触发复核。复核只看到源曲、单个候选、必要的账户区信息及校验证据，不看主模型理由或其他候选。唯一工具 `review_recording` 不能搜索、换歌或写入。仅同一 `candidateKey` 的 `support` 可以应用；`conflict`、`insufficient`、`budget` 均保留原选择并记 `uncertain`。调用失败、超时或取消也不写入新选择。报告显示实际复核状态；没有该字段的旧记录不推断为已复核。

四库名称索引需先刷新并加载；MusicBrainz 在这里提供艺人名称，不作为发行曲目库。三个发行库只读取本地文件，不在匹配时联网下载或持久化派生索引。缺档或损坏的资料不构成反证；仍可使用其他可用证据。来源：[MusicBrainz](https://musicbrainz.org/)（CC0）、[VocaDB](https://vocadb.net/)、[UtaiteDB](https://utaitedb.net/)、[TouhouDB](https://touhoudb.com/)（后三者为 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)，按批次筛选、关联并规范化名称与署名）。

## 召回与回归测试

保留前五条及原分页顺序，前 50 条中最多补充一条符合条件且尚未展示的录音。通常要求账户区、标题归一化一致、时长一致、没有阻断项；若有逐曲发行证据，可以展示经核实的译名或带 ISRC 的外区候选，外区仍需账户区核验。未展示项不能作为证据。`suggestedSearches` 提供最多四个查询建议；去除标题边缘装饰符、别名和专辑署名只用于检索，不改写源曲，也不能证明查无结果。实际成功返回的 `checkedSearches` 才有可引用的查询证据。

设置 `OPENAI_API_KEY` 后运行 `pnpm exec tsx scripts/agent-eval.mjs` 会产生真实费用，使用 `gpt-5.4-nano` 与合成目录，不读取账户或歌单。十个用例覆盖直接选择、深分页、重新搜索、错误版本和翻唱、时长冲突、空结果，以及日文别名、日区版本不合、分页不确定和账户区不可用。正例按准确 ID、负例按未选中且明确 `no_match` 计分。模型有随机性，应重复比较；结果不代表真实歌单准确率。

### 整份歌单评测

使用本地标准化歌单 JSON（不是歌单 URL），需要 Apple Music 登录。脚本只读取目录，不创建歌单。先做普通匹配，再在同一批问题曲目上比对 Agent 版本：

```sh
pnpm exec tsx scripts/agent-playlist-eval.mjs --playlist playlist.json --out ordinary.json
# 仅显式 --agent 会使用 OPENAI_API_KEY 付费调用 gpt-5.4-nano，发送歌曲及候选元数据。
pnpm exec tsx scripts/agent-playlist-eval.mjs --playlist playlist.json --report ordinary.json --agent --out reviewed.json
# 可独立复核选中的 Apple 目录 ID，不调用模型、不写入资料库。
pnpm exec tsx scripts/agent-playlist-eval.mjs --playlist playlist.json --report reviewed.json --verify-store
```

不传 `--report` 时在当前版本重新匹配；指定时严格核对歌曲与顺序，模型对照不接受已由人工或 Agent 改选的结果。仅执行 `--verify-store` 时可以读入带 Agent 结论的报告：每批至多 50 个 ID，统计账户区返回、`playParams` 和所选录音 ISRC。`verified` 要求三者一致且映射已标记为当前账户区，否则脚本退出非零。此项验证不代表已向用户资料库写入成功。评测默认与实际批处理一样串行；`--workers 2` 仅用于双并发评测。不要同时运行多个在线批次，以免遇到 Apple 限流。标准输出只含汇总；`--out` 写到权限 `0600` 的新文件，不覆盖已有文件。输入和输出都可能含个人信息，请勿提交。`final` 统计是否实际选中，`agent.outcomes` 单独统计结论，不能把匹配覆盖率写成准确率。

使用 `--agent` 时，标准输出的 `agent.cooperation` 可分辨各环节的实际工作：`requests.selector/reviewer` 分列主模型和复核 HTTP（包括重试）；`aliases.specialist/model` 分列本地专家及主模型发起的别名工具调用，`calls` 是请求数，`completed` 是成功返回数，`found/ambiguous/not_found/unavailable` 则按工具返回的名称条目计。`artistReviews` 是身份检查次数，`recoverySearches` 区分专辑和标题补查，`verdicts` 按最终复核裁决计数。一次查库可返回多个名字，歧义不是命中，某环节被调用也不表示由它独立找回一首歌。不传 `--agent` 时不根据历史结果补造这些计数。

需要系统代理时可在支持的 Node 版本设置 `NODE_USE_ENV_PROXY=1`。Playwright 自带 Chromium 无法启动时，可将 `NQ2AM_CHROME_PATH` 指向系统 Chrome 可执行文件，用于登录、拉取和 Apple 目录访问。

## 配置与安全

仅支持本机、单用户。新接口检查真实 loopback socket、Host 和 Origin；允许同源及本机 HTTP Vite 5173 Origin，不信任转发头。首版不支持公开代理部署或多用户。

- 密钥是本地明文，保存在 `<getDataDir()>/agent-settings.json`，权限 `0600`；不返回浏览器、不写入浏览器存储。
- `PUT` 省略 `apiKey` 保留；`null` 清除。允许无密钥的本地兼容服务。
- Base URL 仅允许 HTTPS 或 loopback HTTP，不允许内嵌凭证、query、fragment；LLM 请求拒绝所有重定向。
- 歌曲和工具返回都是不可信数据。工具没有 Shell、任意 URL、文件或创建歌单能力。已有候选及工具返回的真实候选才可被选择；同名歧义不能作为艺人身份依据；明确录音版本冲突拒绝成功。
- 运行时任务锁覆盖匹配、重试、Agent、创建歌单；修改歌曲、人工改选、删除或覆盖导入返回 409。重复启动同一选择返回当前 runId。

## 运行边界与诊断

每批串行、每首最多 8 次 LLM HTTP 请求（主模型、独立复核及重试合计）、16 次查询、180 秒；其中最多 15 次用于探索（包括服务端预查），第 16 次留给账户区验证。独立复核最多用余下的 2 个 HTTP 槽位；没有槽位或剩余时间不超过 30 秒时不启动复核。单次请求 60 秒，输出上限 2048 tokens。每次上下文最大 128 KiB，超出时结束该曲而不裁剪历史。网络错误、429、5xx 最多重试一次，Retry-After 最多等待 10 秒。OpenAI 官方 GPT-5 系列直接使用 `max_completion_tokens`；其他组合优先 `max_tokens`，明确不支持时切换并按 endpoint/model 记忆。

工具选择使用 `tool_choice: auto`，兼容 DeepSeek 默认思考模式（该模式拒绝 `required`）；响应仍必须包含有效工具调用，纯文本不会视为成功。正常停止但只返回文字时，每首最多再提醒一次使用原生工具，计入请求预算，不执行或回放文字。拒绝、截断和畸形工具调用不适用。连接测试也使用 2048-token 上限，给思考模式留出空间。HTTP 错误仅展示和记录经过脱敏、限长的 message/code/type/param，不保存供应商回显的完整错误对象。

每批固定设置、原结果及本地别名快照，共用一个独立 Apple session 和查询缓存。取消中止后续请求和写回，不关闭其他任务的浏览器；重启标记 interrupted，不自动续跑。

日志位于 `<getDataDir()>/agent-runs/<runId>/`，目录权限 `0700`、文件 `0600`：

- `manifest.json`：参数、选择、状态、prompt 版本/前缀 SHA-256/字节数、用量。
- `track-<index>/trace.jsonl`：请求体、响应、工具调用及结果、重试、验证错误和耗时。`origin: specialist` 区别于主模型发起的查库；`artist_review`、`recovery_search`、`specialist_review`、`independent_review` 分别标记署名核查、补查、复核启动和复核结论。新记录附带日志观察时间 `recordedAt`；原有历史文件不回填。
- `track-<index>/result.json`：脱敏原结果、结论和应用结果。

macOS 默认数据目录：`~/Library/Application Support/nq2am/`，可用 `NQ2AM_DATA_DIR` 覆盖。启动前日志写盘失败不会调用 LLM；中途日志或任务持久化失败停止后续处理。

共享前缀是固定版本 system prompt 和固定顺序工具定义；动态数据仅在 user/tool 消息，历史只追加。`cachedTokens: null` 表示供应商未提供统计，`0` 表示实际报告为零；真实命中率取决于供应商，不承诺固定命中率。

## v2：结论纠正、收束与证据门槛

协议为 `song-match-agent-v2.7`。不修改旧日志，也不自动重跑旧结果；新协议仅用于之后手动发起的运行。

启用原生地区搜索时，识别为日文的歌曲先建议查询日区，再按需查账户区。网易云纯汉字曲目如果有已知日本艺人署名，也会优先查日区；默认来源模式下，其他纯汉字曲目仍优先查中国区。地区提示只决定搜索顺序，不证明录音身份或账户区可用性。

**允许明确说没有合适匹配。** `no_match` 是正常完成，不是执行失败：在允许地区做合理搜索后结果为空，或只有明确不兼容的录音，可以直接提交，不必硬选候选，也不必耗尽预算。理由应限定为「当前检索范围内未找到合适录音」，不是断言歌曲在任何地方都不存在。存在可能候选但身份未明、调查未完成时用 `uncertain`；仅仅预算耗尽不能作为不存在的证据。两种结论都保留原选择，不会自动清空已有匹配。

- 日本声优、组合、同人社团、制作人和客串歌手可能在不同平台采用不同署名。`server/agent/releaseCredits.ts` 只在官方曲目表支持、专辑和曲名相符、版本一致、时长差不超过 750 毫秒时使用限定发行的署名证据。必要时按已核实的专辑和社团补查账户区；同批次已查过的专辑若出现同发行、时长相近的候选，也会在本曲预算内复用并重新出示证据。这些线索不能证明没有，不能单凭时长确认歌手。不会把组合成员、角色或单曲中的署名关系登记成通用别名。
- 同一翻唱企划中，源专辑明示翻唱、Apple 另标 `(Cover)` 时，要求曲名、艺人、专辑和毫秒时长全部吻合，仍需排除现场等其他版本。连续混音和未确认的独立版本不自动互认。无明确版本冲突时，若时长差不超过 500 毫秒，且归一化曲名或专辑相符，署名未解决也不能单凭模型拒绝判空。这项保护只能保留待确认，不允许自动选歌。
- 普通检索成功、未提前终止且没有可信线索时，先核对原生区和账户区的精准检索。若结果全部为空或只有版本、时长冲突，直接生成 `no_match`，不消耗模型请求。只要存在未解决的可信候选，就不能用该路径判空。普通检索中未展示的候选不会因此获得可引用的候选键。
- 完整的「曲名 + 主艺人」查询可支持 `catalog`。对大量分页的查询，按上游 offset 继续，或在普通检索也有满页结果时另查「曲名 + 主艺人 + 专辑」。后者完整返回时只能报告 `release`（指定发行范围），不能声称已翻完所有页。未知分页、无关查询、缺失地区或只有模型自述都不能证明没有。模型结论同样经过这些校验；单凭 `uncertain` 不会强制判空。
- 账户区按 ISRC 成功返回空时，不再把外区 ID 当成本区 ID。没有其他可信录音时，Agent 不复用旧的空缓存，复查仍为空才报告 `storefront_isrc`（外区有、账户区未找到该 ISRC）。没有 ISRC、元数据矛盾和网络故障不是空结果。每次验证均保留查询引用，中文报告会区分上述三种范围。

1. **结论纠正**：`complete_match` 的 JSON/schema、非法引用或跨字段错误会返回配对的 tool result，包含错误字段、字符上限及可复制的证据引用。最多给一次重提机会，消耗原来的 HTTP/时间预算；传输重试仍计入 8 次。再次无效、没有剩余额度或纠正轮又要求搜索则失败。不会静默裁剪理由、改写引用或放宽校验。未知工具、混合结论调用、取消、认证与持久化故障不走此纠错流程。模型未返回工具调用仍按原有致命能力错误处理。
2. **预算可见**：初始输入和新 tool result 附带 `runtime`，记录剩余 HTTP/查询/时间以及 `finishRequired`。剩余 HTTP 不超过 2 次、探索已用完 15 次或时间不足 30 秒时收束；已进入收束阶段的查询返回拒绝，不执行 Apple 请求。纠正机会不保证预留成功：HTTP 重试也消耗额度，绝不额外发送第 9 次。查询被拒绝不是搜索无结果，不自动生成 `no_match`。
3. **证据可复制**：模型发起的查询成功后返回 `evidenceRef`（真实 tool_call_id），服务端预查则使用 `catalog-地区` 等引用，账户区复查使用 `account-isrc`；候选仍使用 `candidateKey`。失败、被拒绝的调用不成为合法证据。`matched` 必须引用已展示的候选；`no_match / uncertain` 必须省略 candidateKey。理由建议一至两句、硬上限 600（JS 字符串长度口径）。
4. **保守身份检查**：程序基于本批冻结的别名快照检查名称关系，而不依赖模型是否主动引用歧义查询。通常要求明确归一化名称或非歧义别名关系；例外必须有上述限定本曲的身份或发行证据。联合署名拆分后要求每一项都有支持，不能从乐队名字的片段推断成员。仅标题中的共同客串艺人不够。显式版本冲突、未解决的艺人身份、异常时长不能被“可能是艺名/合集版本”等自由文本豁免，服务端降为 `uncertain`，保留原选择。时长沿用普通评分模块的强一致边界 `durationSimilarity >= 0.96`（约 3.12 秒以内）；缺少时长标记 unknown，不伪造零值或自动认定冲突。外区映射还会校验 ISRC、艺人、版本和时长，复用的可添加 ID 必须属于同一账户区。结果链接打开经核实的账户区曲目，原区链接仍保留在候选上；人工选择只记下目标录音，未验证的外区 ID 不直接作为可添加 ID。已验证日文原曲的本地化例外仅限相同 Apple ID、相同 ISRC、精确相同时长和相容版本，并核对客串署名；不会因此创建通用艺人别名。完整 `assessment` 随最终结论保存，模型侧候选页只提供精简状态，版本或时长冲突的项不重复发送专辑等冗余信息。此门槛不是匹配正确性的证明，也不是重新套用旧候选的总分阈值；异名组合关系未知时可能增加 uncertain，仍需人工标注评估。
5. **搜索分页**：`search_apple_music` 可传可选 offset（默认 0），保留上游顺序，返回 `hasMore / nextOffset`。只有供应商明确给出总数时才填 total，否则 null。正常 Apple session 支持上游分页；旧注入适配器只有 `search()` 时，只能翻已取得的缓存页，缓存末尾 hasMore 为 null，不冒充目录遍历完成。任何 next URL 仅用于提取受限 offset，不直接访问其主机；每次翻页计入探索预算。普通匹配的 `search()` 仍保持原有 15 条接口。

`v2.7` 对一次超过 5 个名字的 `lookup_artist_aliases` 请求提供一次有界反馈：拒绝整批、提示实际数量和上限，不截断、不产生引用，不追加请求额度。重复超限或其他非法参数仍失败。若只有已查过的署名争议、没有具体新线索，提示主模型尽早给出 `uncertain`，不由服务器冒充模型选歌。主模型上下文中的 `agreeingCandidates` 只索引已展示并通过标题、艺人、版本、时长校验的候选。同一会话中重复返回的相同候选视图可简写为 `candidateKey` 和 `unchanged`；有变化时重新发送，完整工具结果仍保留在日志中。独立复核会区分歌曲演唱者与发行署名团体。

所有合法历史消息及 provider 必需字段保持不变，只追加反馈。输出截断时不执行残缺工具参数，也不自动调高 2048 上限。Studio 中被拒绝的工具节点保留错误，纠正后的最终结果单独显示；完成状态不代表中间没有错误。

## Mastra Studio 观测

`pnpm studio` 启动独立的本地观测界面；打开/刷新 Traces 会自动发现所有批次的新日志，无需 `pnpm studio:sync`。当前原生 Auto refresh 在 LibSQL 模式下不会自动重拉列表，查看新批次时直接刷新页面即可。它只读日志，不接管 Agent、不重跑匹配。旧日志缺少时间戳时会跳过并报告，不能直接绘制时间轴。详见 [启动、限制与安全说明](mastra-studio.md)。

## 验证

离线测试：`tests/agent-core.test.ts`、`tests/agent-settings.test.ts`、`tests/agent-service.test.ts`，均使用假 LLM/Apple session，不消耗 LLM 配额。新增 `tests/agent-quality.test.ts` 用合成数据复现真实故障边界，不提交整份私人日志，也不把旧 matched 当作人工真值；`tests/agent-pagination.test.ts` 检查实际 Apple session 的分页协议和普通匹配兼容性。Studio 集成测试验证真实 runner 的拒绝/纠正日志投影。

`tests/agent-catalog-review.test.ts`、`tests/apple-account-mapping.test.ts` 和 `tests/jp-*.test.ts` 覆盖有证据的否定、日文查询与别名、分页、漏署名、跨区映射、错误处理及前缀大小。`tests/agent-multi-review.test.ts`、`tests/agent-conditional-holdout.test.ts`、`tests/agent-{artist,localized}-review.test.ts` 和 `tests/release-index.test.ts` 覆盖复核隔离、否决、共享预算、发行索引和错配反例。这些测试证明控制流程与安全边界，不证明模型准确率提高。真实模型对照需要单独授权，记录正确匹配、正确弃权、错误替换、执行失败、token 和耗时；没有标注集时不报告“准确率”。

**同条件实测**（禁用人工特例、四库、`tr`，详见[变更与实测](agent-matching-changes.md)）：356 首中普通匹配稳定为 253 首。对同一批 103 首问题曲，`v2.5` 的 Agent 匹配 2 首，`v2.6` 匹配 13 首、2 首执行失败；`v2.7` 匹配 15 首、40 首在已查范围无匹配、48 首待确认，执行失败为零。最后一轮共 96 次模型 HTTP（主模型 83、复核 13）、167,682 Token；54 次别名查询均由本地专家发起，不能记作主模型主动调用。最终 268 条均通过账户区在线目录、`playParams` 和 ISRC 校验，不代表经过音频比对或实际播放。

运行：

```sh
pnpm run typecheck
pnpm --dir web exec tsc --noEmit
pnpm test
pnpm run build:web
```

上线前人工验收：保存设置 → 测试连接 → 勾选两首 → Agent 匹配 → 人工改选 → 查看本地上下文。真实服务的工具兼容性和连续请求缓存命中需用自己的服务单独核验，这会产生可能的费用。
