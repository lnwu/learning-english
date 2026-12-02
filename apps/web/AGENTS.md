# Learning English Web

本文件包含 `apps/web` 范围内必须遵守的规则与架构入口。深入设计见仓库根目录 `docs/`：`architecture/word-sync.md`（词库同步）、`architecture/sentence-ai.md`（造句/AI 集成）、`WORD_FAMILIARITY_ALGORITHM.md`（熟练度）、`DEPLOYMENT.md`（部署与环境变量）。

本文中的 `app/`、`components/`、`hooks/`、`lib/` 等源码路径默认相对 `apps/web/src/`；其他路径均相对仓库根目录。仅当公共行为、数据格式、架构约束或项目不变量变化时，同步更新相关设计文档与本文件，纯实现细节调整无需机械更新。

## 硬规则

- API Key 只允许在服务端使用，禁止加 `NEXT_PUBLIC_` 前缀或下发到前端。
- `NEXT_PUBLIC_*` 必须用字面量 `process.env.NEXT_PUBLIC_X` 读取，不要用 `process.env[name]` 动态访问：Next 只在构建期内联字面量，动态访问在浏览器端恒为 undefined。
- 新增 `/api/*` 统一走 `lib/apiRoute.ts` 的 `handleApiPost`（内部依次完成 `serverAuth`、JSON 解析与输入校验、`await checkRateLimit`、AI 错误映射；限额可按请求体选择），限额加进 `API_RATE_LIMITS`；输入校验用 `lib/apiInput.ts` 的 `parseBody` + 字段解析器（`requiredText`/`optionalText`/`wordToken`/`wordList`/`sentenceWordList`/`optionalBoolean`/`optionalAiModelId`/`aiModelIdList`）声明式描述形状与上限，缺省错误码由 `badRequest` 统一生成；不要手写守卫三段、取字段/过滤/限长或错误尾巴。
- `/api/*` 错误响应统一为 `{ code, error, requestId? }`：`code` 取自 `lib/apiErrors.ts` 的 `ApiErrorCode` 闭集并决定 i18n key，`error` 是中文兜底文案（供 curl 与日志）；界面文案一律经 `postApi` 或 `apiErrorText(code, locale)` 渲染，不直接展示 `error`，新增错误分支要同时补 `ApiErrorCode` 与中英文案。
- 带登录态调用 `/api/*` 统一使用 `lib/apiClient.ts` 的 `postApi<T>(url, payload, fallbackError)`，不要手写 token 与 fetch。
- Firestore 客户端访问统一经 `lib/wordsRepo.ts`（`WordsProvider` 按 effective uid 构造并注入），页面与组件不直接 import `firebase/firestore`；订阅仍只在 `WordsProvider` 中发生一次。
- 练习计时不能伪造：只有拼写练习写入记忆模型，粘贴或联想补全等整段插入的输入因计时失效不产生复习；造句不写入熟练度数据。统计用的本地日期按客户端时区生成 `YYYY-MM-DD`，不存 ISO 时间戳。
- 造句重新批改只更新反馈，不写任何持久化数据。
- i18n 插值使用 `t(key, params)` 的 `{name}` 占位符，不要手写 `.replace`；英文表保持 `Record<TranslationKey, string>`，key 一致性由 `lib/i18n.test.ts` 守护。
- 中文不要通过 `next/font` 引入 Noto Sans SC，使用 `app/index.css` 中维护的系统字体栈。
- 不要删除 `app/error.tsx` 与 `app/global-error.tsx`。
- 日志统一走 `lib/log.ts` 的 `createLogger`，不直接 `console.*`（oxlint 的 `no-console` 守护，只放行 `lib/log.ts` 与 `scripts/`）；`event` 只用 `LOG_EVENTS` 闭集里的名字，字段用 camelCase，日志里不得出现单词原文、用户句子、prompt 与任何凭据。
- 客户端 `warn`/`error` 由 `lib/log.ts` 批量上报到 `/api/log`，落到同一条日志流；该路由走 `handleApiPost` + `API_RATE_LIMITS.logs`，输入只用 `lib/apiInput.ts` 的 `clientLogEntries` 校验，服务端补 `uid` 与 `origin: "client"`；匿名登录失败发生在拿到 uid 之前，这类错误只留浏览器控制台。
- 外部调用必须记耗时与结果：模型调用用 `ai.call`（每次尝试）与 `ai.call.summary`（汇总），来源检索用 `source.search`，ID token 校验用 `auth.token.verify`，缓存读写用 `cache.lookup`，释义挑选回退用 `sense.select.failed`；`AiServiceError` 保留上游 `statusCode`/`responseBody`/`url` 供 `errorFields` 输出，仅用于日志，不改对外文案与状态码语义。
- `handleApiPost` 每个请求记一条 `api.request` 并下发 `x-request-id` 与错误体里的 `requestId`，`handle` 的 context 是 `{ uid, requestId }`；不要在路由里重复记请求级日志。
- 线上排查用 `bun run logs`（包装 `vercel logs --json`，Hobby 只保留 1 小时），用法见 `docs/DEPLOYMENT.md`「日志与可观测性」。
- 修改翻译 prompt 或默认模型时，必须同步提升 `lib/translationCache.ts` 的缓存 key 前缀，避免长期复用旧释义。
- 修改 `lib/masteryModel.ts` 的 FSRS 权重时必须提升 `MODEL_VERSION`，并用 `bun run calibrate:replay` 通过 `docs/DEPLOYMENT.md`「熟练度校准」的应用级回放门槛后再发布。

## TypeScript 7

- `typescript` 使用原生 TypeScript 7，`bun x tsc` 与 `tsc --noEmit`（`bun run typecheck`）都是它；`next build` 的构建期类型检查走 Next 的 TypeScript CLI 模式（`experimental.useTypeScriptCli` 默认启用）。不要关闭该选项：TS7 不提供 JS API，关闭后会报 E1467。
- `apps/web/tsconfig.json` 必须保留 `"types": ["bun", "node"]`，否则测试文件无法解析 `bun:test`。

## UI 组件与性能

- `apps/web/components.json` 是 shadcn/ui 配置来源；标准组件优先通过 `bun x shadcn@latest add <组件>` 添加，项目自有组件保留现有 API。添加后检查 import 使用 `@/lib/utils`、依赖 diff 与非标准改动，不把 CLI 的临时修补当作长期约定。
- Base UI 多态使用 `render` prop，不用 `asChild`；render 到非 button 元素时传 `nativeButton={false}`；动画使用 `data-open:animate-in` / `data-closed:animate-out`。
- toast 统一通过 `hooks/useToast.ts` 的 `toast({ title, variant })`；`<Toaster>` 保持经 `components/ui/toaster.tsx` 惰性加载，`WordPicker` 保持经 `word-picker/WordPickerLazy.tsx` 惰性加载。
- 非组件代码需要当前 locale 文案时，使用 `lib/i18n.ts` 的 `tNow(key, params)`。

## UI 风格

- 全站采用中性极简风格：白底平铺、1px 描边分层、普通卡片无阴影，彩色仅用于状态语义；浮层组件与 `StatTile` 的既有轻微阴影例外保留。样式只用语义 token，不使用原始调色板类、`bg-white` 或普通卡片阴影；具体 token 以 `app/index.css` 为准。
- 页面骨架统一使用 `PageContainer` 与 `PageHeader`；加载态使用 `LoadingState`，空态使用 `Empty`，危险操作使用 `Button variant="destructive"`。
- 数据可视化是彩色例外：熟练度条形色值用 `MASTERY_BAR_COLORS`（键为 `MasteryLevel`，新增等级时类型会强制补齐），热力图使用 `--heatmap-1..4`；不要在普通界面新增装饰色。等级门槛、顺序与文案 key 只有 `lib/masteryLevels.ts` 一份来源，页面与图表都从 `MASTERY_LEVELS` 取。
- 图标统一使用 lucide，按钮内图标使用 `data-icon="inline-start|inline-end"`；列表分隔使用 `divide-y` 或 `Separator`，间距使用 `gap-*`，不用 emoji、`space-x-*` 或 `space-y-*`。

## 词库状态管理

### 模块边界

- `lib/wordsLedger.ts` 的 `WordsLedger` 是练习旅程的唯一写入口：记分入队、快照合并、过期清理、分片提交、增删改/重置与同步状态都在这里；构造时注入模块级 `words` 单例、按 effective uid 构造的 `WordsRepo` 与 `QueueStorage`，不依赖 React 即可测试。
- `hooks/useFirestoreWords.tsx` 是 context 组合层：构造 ledger、用 `useSyncExternalStore` 订阅其状态、接线 30s 定时 / `visibilitychange` / `online` 触发与 toast，提供 `WordsProvider`、`useFirestoreWords`、`useSyncStatus`、`useWordsRepo`。
- `lib/queueStorage.ts` 是同步队列的存储端口（`load`/`get`/`save`/`removeByIds`/`clear`）：`createLocalStorageQueueStorage` 按 `sync_queue:{uid}:{wordId}` 每词一条，`createNoopQueueStorage` 供未登录。去重、重试上限与过期判定属于 ledger 的策略，不要下沉进存储适配器。
- 纯逻辑位于 `lib/wordsStore.ts`、`lib/wordSync.ts`、`lib/chunkedCommit.ts` 并配有测试；`lib/wordsRepo.ts` 是唯一接触 Firestore SDK 的模块（订阅、批量写、practiceTime），按 effective uid 构造并通过 `batchLimit` 暴露单次批量上限，`lib/firebase.ts` 惰性创建 app/db/auth（`getDb()`/`getAuthInstance()`）。动机与细节见 `docs/architecture/word-sync.md`。
- 单词文档的字段投影与解析集中在 `lib/wordDoc.ts`（`translationFields`/`newWordDocFields`/`practiceFields`/`attemptUpdateFields`/`resetPracticeFields`/`parseWordDoc`）：新增同步字段时只改 `WordData`、`SyncableWordData` 与这个文件，不要在调用方内联字段清单。`translation` 的字符串形态由 `lib/wordSenses.ts` 的 `encodeSenses`/`decodeSenses` 负责，写路径经 `translationFields` 编码，调用方只传结构化 `WordSense[]`；结构化含义展示统一用 `components/word/WordSenses.tsx`（纯文本场景仍用 `encodeSenses`），不要在页面里重复拼装。

### 必须保持的行为

- `useFirestoreWords()` 只返回稳定 context；高频变化的 `syncing` 与 `pendingCount` 只通过 `useSyncStatus()` 暴露。`Words` 的 `wordData` / `userInputs` 是私有字段，外部一律走 `wordCount`、`knownWords()`、`hasWord()`、`getWordData()`（只读 `WordData`）以及 `getUserInput()`、`setUserInput()`、`clearUserInputs()`；字段使用 TypeScript `private`，不要使用 `#private`，否则 MobX observer 可能无法响应变化。
- 同步指示器在根 `layout.tsx` 内只渲染一次，组件（`components/ui/sync-indicator.tsx`）自行订阅 `useSyncStatus()` 并取 `syncToFirestore`；有待同步或正在同步时在所有页面显示，页面不要各自渲染。
- 派生数据使用 `Words` computed getter；写入口只通过 `Words` 的具名命令修改数据。练习数据重置走 `resetPracticeRecords()`，由 store 完成重置并返回待落库清单，不要在调用方原地修改 `WordData`；重置先等进行中的同步落地，期间不启动新的同步，并在写库前清空同步队列（队列里的旧复习也属于被删的数据，写库失败或只写成功一部分时不能被下一次同步写回）。
- `mergeSnapshotIntoStore` 必须保持增量合并及现有支配判定，不得改成全量替换 store 内容；支配判定按 `memory.lastReviewAt`，stale 判定统一使用 `collectStaleQueueItemIds(merged, queue)`，不要混用快照与 `byId` 视图。
- 复习时间取客户端真实时刻写入 `memory.lastReviewAt`，不得改用同步时刻。
- 分片提交使用 `commitInChunks`（纯执行器，`chunkSize` 取自 `WordsRepo.batchLimit`），Firestore 写入统一走 `lib/wordsRepo.ts` 的 `commitWordOperations`（按 `batchLimit` 分片、一次调用一个批次序列）；同步载荷、失败分类、过期队列和队列处置集中在 `lib/wordSync.ts` 的 `runWordSync`，由 `WordsLedger.sync()` 调用，不要内联回 hook。队列超过重试上限必须跨片汇总后只提示一次 `sync.dataLost`（ledger 递增 `dataLostCount`，provider 提示），localStorage 写失败回退内存必须提示 `sync.storageFailed`（存储适配器暴露 `usingMemoryFallback`，ledger 置 `storageFailed`）。
- 调整快照合并或上限语义时同步 `lib/masteryModel.ts` 中的上限常量。`updateTranslations` 先即时更新 store，再 batch 写 `translation`，由 `onSnapshot` 幂等合并兜底。
- 练习页输入判定使用 `lib/practiceInput.ts` 与单个 `inputStatesRef`：只有计时有效的逐字输入由 `resolveReview` 写入复习，粘贴/联想补全不产生复习；输入恰好命中词库内另一个单词（`Words.hasWord`，且不是本题单词的前缀，见 `isOtherLibraryWord`）时练习页只显示提示、不改评分：答错照常记 Again，之后改对仍按独立答对记 Good，只有 `onHintReveal`（悬停或点击提示按钮）才把本轮降为 Hard；`WordRow` 保持独立 observer，父组件渲染路径不读 `words.userInputs`。
- `PracticeHeatmap` 保持 `memo`、只接收 `practiceTime`，网格构建使用 `useMemo`；纯网格、分档与记账逻辑（`PracticeTimeRecorder`）都位于 `lib/practiceTime.ts`。
- 练习时间由 `lib/practiceTime.ts` 的 `PracticeTimeRecorder` 记账（注入 `writeSeconds` 与时钟）：只在 visible + focus 时累计，每 60 秒把整秒用 `increment` 写入 `practiceTime/{YYYY-MM-DD}` 的 `seconds`，失败时把秒数放回池中重试，不足一秒的结余留到下次；`usePracticeTimeTracker` 接线事件与定时器并返回当天秒数（基数取 `loadPracticeSeconds`，写入成功后通过 `onFlushed` 累加）。当日进度只按练习时长展示：`components/practice/DailyProgress.tsx` 用 `getDailyPracticeProgress` 算「今日秒数 ÷ 每日目标」的百分比，以 `components/ui/progress-ring.tsx` 的圆环放在练习页标题右侧，不显示数字与词数，含义只通过 `title` 与 `aria-label` 给出；目标存 `users/{uid}.dailyGoalMinutes`（`lib/dailyGoal.ts` 默认 30 分钟，`ProfileDailyGoalRow` 用预设档位修改）。
- `lib/firebase.ts` 惰性创建实例（首次 `getDb()`/`getAuthInstance()` 时才校验 env 并初始化），Firestore 使用 `initializeFirestore`、`persistentLocalCache` 与 `persistentMultipleTabManager`；不要在服务端组件直接读写 `db`。

## 双击选词添加

- 任意页面双击英文单词打开 `AddWordDialog`；取词与校验逻辑位于 `lib/wordSelection.ts`。监听跳过 `input` / `textarea` / `select` / `[contenteditable]` 与 `[data-slot="dialog-content"]`，未登录时忽略。
- `AddWordDialog` 与 `/add-word` 共用，不复制“调用 `/api/translate` + 确认弹窗”流程；调用方先通过 `hooks/useAddableWordCheck` 校验（内部用 `checkWordAddable` 并统一弹 toast），客户端不推断原形。
- 默认保存 `lemma` 原形；切换按钮只在两者不同时出现。原形已存在时进入 `exists` 状态，确认后才调用 `onFinished`；`handleConfirmAdd` 必须按最终选词再次校验。

## Profile 与批量 AI 操作

- `profile/page.tsx` 只保留账号、语言、每日练习目标、热力图、统计、熟练度、单词列表及删除/重置确认；批量 AI 操作放在 `profile/ProfileAiSection.tsx`。
- 单词列表（`profile/WordPerformanceSection.tsx`）点击单词打开 `profile/WordDefinitionDialog.tsx` 查看该词含义与来源；弹窗里的「重新生成释义」先用当前生效模型走 `/api/translate`（`refresh: true`）刷新并立即落库，再展开多模型对比，选定后写入该模型的含义与它自己配对的来源（单词 key 不变）。对比面板与 `AddWordDialog` 共用 `components/word/SenseComparePanel.tsx`。
- 添加单词与重新生成释义共用 `hooks/useDefinitionFlow.ts`（一次 `/api/translate` 同时拿含义与来源），两个入口的行为必须保持一致：先当前模型、立即写库、再可选对比。`senses: null` 的词保留原释义与来源；只改 `translation`/`sources`，不触碰练习数据。含义字段由 `lib/wordLookup.ts` 的 `buildMeaningMessages` 直接约束，不回到「把所有规则塞进 prompt」的写法。
- 重新生成释义的批量流程逐词串行调 `/api/translate { refresh: true }` 并显示进度；部分失败必须提示（`profile.regeneratePartial`），不要静默当成全部成功。熟练度均值与分布用 `lib/masteryStats.ts`，热力图月份文案用 `lib/practiceTime.ts` 的 `formatPracticeMonthLabel`。

## 单词来源

- 来源是含义的真实用法摘录，只来自 Wikipedia、Stack Exchange（english.stackexchange）与 Urban Dictionary 三个免 Key 的公开接口；`lib/wordSourceSearch.ts` 负责检索与句子抽取，摘录必须包含目标词的完整句子才会保留，每来源最多两条，单个来源失败只记日志。
- 来源由独立的配对步骤产出（translate 四步流水线的最后一步，见 `docs/architecture/sentence-ai.md`）：prompt 只给编号候选与含义列表，模型只从候选中挑选并标注所属含义（存储为 `senseIndex`），不生成或改写来源文本；无候选时跳过该步骤，无合适项时 `sources` 为空数组，界面不显示「未找到」。`/api/translate/compare` 也只抓一次候选（同一 Promise 共享给所有模型），逐模型返回各自的 `sources`，所以对比选定的结果不会丢来源。
- 每个含义、每种来源至多一条，存为 `WordData.sources`（Firestore 字段 `sources`）；字段投影与解析只在 `lib/wordDoc.ts`（`definitionFields`、`parseWordDoc`），清洗统一用 `lib/wordSources.ts` 的 `sanitizeWordSources`。
- 来源没有独立写路径：随含义在同一次 `WordsLedger.addWord` / `updateTranslations` 里写入，`updateTranslations` 的 `sources` 是必填项，不要新增单独写来源的接口或 hook，也不要留“只改含义”的分支。
- 来源只在 `profile/WordDefinitionDialog.tsx` 经 `components/word/WordDefinition.tsx` 展示；练习页的 `components/word/WordSenses.tsx` 只接收 `translation`、不接收来源，双击选词的 `AddWordDialog` 也不展示来源——来源句子必然包含目标词，出现在练习页就是直接给答案。

## 多语言

- locale 持久化在 `locale=zh|en` cookie；`layout.tsx` 服务端读取 cookie，缺失时回退 `accept-language`，再通过 `LocaleProvider` 下发初始值。`useLocale` 的 `getServerSnapshot` 使用同一值保证 SSR/客户端一致，不使用 localStorage。
- `useLocale` 返回的 `t(key, params)` 支持占位符插值；locale 版本签名为 `t(key, locale, params)`。

## 造句与 AI 集成

- 浏览器只请求本站 `/api/*`，由服务端代理调用各模型服务商；`serverAuth` token 缓存、`await checkRateLimit` 与 `lib/aiClient.ts` 的重试/错误映射语义受测试保护，修改时同步测试。
- 模型清单、baseUrl 与协议（`openai-compatible`/`anthropic`/`google`）都属于代码里的常量（`lib/aiProviders.ts`），环境变量只提供 API Key；不要为 baseUrl 或模型列表新增环境变量，也不要把 Key 下发到前端。每个模型的思考档位（取各自最低档 `reasoning: "low"`；MiMo 无分档、不传参数）与是否支持 `temperature` 也写在注册表里（`reasoning`/`supportsTemperature`）。单次调用可以用 `chatCompletionJson` 的 `reasoning: "none"` 覆盖默认档位，但未声明 `reasoning` 的模型不会下发该参数。
- 新增模型一律先加进 `lib/aiProviders.ts` 的注册表（复合 ID `provider/model`），不是先改路由；未配置 Key 的服务商在页面上不出现在可选列表，直接用它的模型 ID 请求返回 500。
- 用户选定模型存在 Firestore `users/{uid}` 文档的 `aiModel` 字段，已启用模型的清单由根 layout 服务端计算并经 `hooks/useAiModel.tsx` 下发；`postApi` 自动注入 `model` 字段，各路由用 `optionalAiModelId()` 解析，不要在各调用点手写模型参数。
- 路由骨架统一 `handleApiPost`；translate 的 prompt 与解析在 `lib/wordLookup.ts`（分词形、含义、挑选、来源配对四步串行调用，来源候选以 Promise 传入、与词形/含义步骤并行抓取；含义超过 `MAX_SENSES` 条时按「学习者最可能遇到」挑出 `MAX_SENSES` 条、保留一条专业语域含义并排除含义重复的两条，挑选失败或输出非法时回退前 `MAX_SENSES` 条并记 `sense.select.failed`，这一步不抛错），造句生成/批改的 prompt 与解析在 `lib/sentenceMessages.ts`（生成响应会校验目标词为候选词子集并限制数量，批改响应会夹取 `score`、截断超长字段、过滤 `issues`），批改结果（含「完全相同直接满分」快路径）都由该文件构造，路由只做取参与返回。
- 造句抽词为从词库中均匀随机抽取至多 `SENTENCE_WORD_POOL_SIZE` 个候选词，由模型从中挑出 2-3 个能自然共现的词作为本题目标词并随响应返回，逻辑在 `lib/sentenceWords.ts`（纯函数 + 测试）；单词数下限统一用 `MIN_SENTENCE_WORDS`，不足时 hook 置 `insufficientWords` 布尔状态，错误文案走 `tNow`。
- translate 共用的 prompt 片段（lemma 还原规则）在 `lib/aiPrompts.ts`，修改片段等同修改 translate prompt，需提升缓存 key 前缀；翻译缓存按模型区分（默认模型沿用原前缀，其他模型在 key 中带模型 ID），不要把不同模型的结果写进同一个 key；进程内有上限的缓存/计数 Map 统一用 `lib/boundedMap.ts` 的 `setBounded` 淘汰。
- 限流与缓存的 Redis 客户端统一使用 `lib/redis.ts` 的 `getRedis()`；未配置 Upstash 时仅在本地开发回退进程内实现。
- 含义清洗统一使用 `lib/wordSenses.ts` 的 `sanitizeWordSenses`（上限 `MAX_CANDIDATE_SENSES`，这只是防异常输出的上限，含义条数由挑选步骤收敛到 `MAX_SENSES`；`pos` 全称映射为标准缩写），来源清洗统一用 `lib/wordSources.ts` 的 `sanitizeWordSources`；`WordSense` 类型、编码（`encodeSenses`）与解析（`decodeSenses`，兼容中英两种字段顺序）也都在 `wordSenses.ts`。
- 批改前判等与满分快路径统一走 `lib/sentenceMessages.ts` 的 `isExactMatchAnswer` + `buildExactMatchResult`（内部复用 `lib/sentenceCompare.ts` 的 `normalizeForComparison`），与模型批改路径产出同一份 `CheckResult`。
- 造句不写入熟练度数据；答案输入使用 `Textarea`，Enter 提交、Shift+Enter 换行，`onKeyDown` 必须检查 `isComposing`。
- 纯函数测试使用 `bun:test`；跨测试复用的夹具与环境变量/fetch 还原辅助放在 `lib/testSupport.ts`，不要在各测试文件里重复实现。熟练度、翻译解析、句意判定、日期、同步合并等核心算法修改时同步补测试；统一验证入口为仓库根目录 `bun run test`。
- 调用模型的测试要按真实消息形态覆盖（`system` + `user` 两段：AI SDK 不接受 `messages` 里的 system 消息），只测单条 user 消息会漏掉整条链路。

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
