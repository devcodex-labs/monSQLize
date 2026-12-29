# 四库适配实施步骤与状态 / Implementation plan

这是已确认 52 项实施计划的精简状态索引，与 [暂停交接](README.md) 配套。状态按最后确认的实施基线保留；整体执行已暂缓。细粒度 caseId、fixture、精确参数/断言和原始验收义务以维护者保存的 A04 v1.0 等冻结材料为准，不能由本索引重新推导或替换。恢复策略如未单独说明：停止当前写集后分别保留失败与实际副作用报告。由对应 owner 回退最小候选变更；真实业务/CDC/恢复需按技术条件对账，不覆盖历史证据。

## B01

### W01 — 基线与环境 / C+T；兼容

- 状态：PASS
- 依赖：无
- 实施文件集：有效A04；现有scripts/config/CI只读核对，新增test/fixtures/sqlite和scripts/validation/sqlite环境清单；实际基线运行记录在任务目录
- 退出条件：E01现有门禁及完整测试基线，记录失败；逐一确认编译器/SDK、20个平台格、Mongo/Redis/Search可用性；未运行项明确blocked
- 验证层/恢复策略：E01

### W02 — 表面与测试合同 / C+T；漏项

- 状态：PASS
- 依赖：W01
- 实施文件集：W01；新增test/contracts、test/utils/backend-fixture.ts、能力schema草稿；消费本A04《参数与断言规格》及精确JSON规格，将437方法、313声明/1608成员、113DSL、原生输入、NS01—16和error分类接线到真实测试任务
- 退出条件：A04已有参数/条件/fixture规格；本项实现对应caseId/fixture/runner，不能另起一轮替代A04规格设计；手工强断言不从registry生成expected；E02初始harness可加载，尚未具备产品实现的条款保留待实现
- 验证层/恢复策略：E02

### W03 — 原生与部署 / N；ABI/安装

- 状态：PASS
- 依赖：W01
- 实施文件集：W01；新增packages/sqlite-native（源码、binding、构建/资产manifest、NOTICE、patch）；C串行补root opaque类型及optional安装/pack最小清单，使基础类型消费无未来W07依赖；新增scripts/validation/sqlite-probes.cjs、test/fixtures/sqlite/native-clients
- 退出条件：P01/P02可重复底座，SQLite3.54.1+N-API8锁源码/编译flag/补丁hash；五平台四Node基础native包open/CRUD/取消/close与可加载探针扩展；root Mongo及opaque类型真实包消费（SQLite公共adapter功能仍待W07）；Mongo缺optional仍导入；不能把本机构建当平台矩阵
- 验证层/恢复策略：E06, E10

### W04 — 存储与捕获证明 / N+Q；原生语义

- 状态：PASS
- 依赖：W02, W03
- 实施文件集：W02/W03；新增test/fixtures/sqlite/oracle、observer补丁/guard、临时探针schema、P03/P04/P06脚本
- 退出条件：标准simple与匹配complex正例、错ABI零业务写反例；触发器/FK/REPLACE/IGNORE/FAIL/RETURNING/presence/计数及clone/恢复有独立预期；纯原生读取不使用被测codec
- 验证层/恢复策略：E03, E04

### W05 — 治理与扩展可行性 / R+N；竞争/近似

- 状态：PASS
- 依赖：W03, W04
- 实施文件集：W03/W04；P05与P07/P08切片fixture、原生扩展构建和中断接口；不提前构造全量业务模块
- 退出条件：单写者同lease日志、lease到期提交前校验、distinct event去重、原子receipt最小证明；Search快照/同DB段、ANN/geo/ICU/PCRE/JS关键非等价反例与预算；完整P07/08留W23—27
- 验证层/恢复策略：E04, E07, E08, E11

### W06 — 工具合同 / D+T；假支持

- 状态：PASS
- 依赖：W02
- 实施文件集：W02；新增config/capabilities的schema/ID/条件AST草稿、测试证据schema、双语模板，核对现有website/rspress.config.ts、theme导航和scripts，形成实际路由/版本迁移清单
- 退出条件：DOC-01—18每项有正反fixture设计；第三库条件不硬编码两库；snippet/实际包/独立报告指纹；冻结P01—10脚本接口及门线，不把初始schema当工具已实现
- 验证层/恢复策略：E02, E05, E12

### X01 — scripts/validation/{server-matrix-config,run-real-server-matrix}.cjs;test/fixtures/four-backends;config/test profiles

- 状态：PASS
- 依赖：W01, W02, W06
- 实施文件集：scripts/validation/{server-matrix-config,run-real-server-matrix}.cjs;test/fixtures/four-backends;config/test profiles
- 退出条件：环境表锁定 DB/OS/Node/TLS/driver/权限与独立实例；资源从试验配置注册，不记录凭据；baseline 失败和环境缺失可复查。
- 验证层/恢复策略：E01, E06, E10 / 恢复实验配置，停止自启动资源并释放测试端口。

### X04 — src/core/{runtime,query};test/contracts/import-boundaries;types 内部编译守卫

- 状态：PASS
- 依赖：X01
- 实施文件集：src/core/{runtime,query};test/contracts/import-boundaries;types 内部编译守卫
- 退出条件：固定核心端口草案、依赖 guard 和 I/O 编排。负例实测跨 adapter、核心导入 driver 和循环，B02 真切片后才冻结。
- 验证层/恢复策略：E02, E06 / 回退单独公共边界改动并重跑 Mongo-only root；不回退各库临时实验证据。

### X02 — test/fixtures/postgresql/probes;test/postgresql/{unit,integration,fault};scripts/validation/probe-postgresql.cjs

- 状态：PASS
- 依赖：X01
- 实施文件集：test/fixtures/postgresql/probes;test/postgresql/{unit,integration,fault};scripts/validation/probe-postgresql.cjs
- 退出条件：独立连接实测 TLS、pgoutput、导出快照与 LSN、TOAST/ACL、failover、cancel/unknown、目标 fence 和 File receipt 最小切片。
- 验证层/恢复策略：E03, E04, E07 / 隔离并保留临时快照输入，按真实所有权收尾槽及失败会话。

### X03 — test/fixtures/mysql/probes;test/mysql/{unit,integration,fault};scripts/validation/probe-mysql.cjs

- 状态：PASS
- 依赖：X01
- 实施文件集：test/fixtures/mysql/probes;test/mysql/{unit,integration,fault};scripts/validation/probe-mysql.cjs
- 退出条件：独立观察 prepared/精度/DDLs 隐式提交、实际 FULL/file/GTID、可复制迟到写、级联、两连接 fence 与文件原子和回执；合法失联及错误配置分开。
- 验证层/恢复策略：E03, E04, E07 / 释放测试用锁和专用复制会话，恢复实际测试库初始快照。

## B02

### W07 — 适配分派与生命周期 / C+R；Mongo回归

- 状态：NOT_STARTED
- 依赖：W02, W03, W04, W05, W06, X04
- 实施文件集：W02—06；src/entry、src/types/internal、types，新增src/core/runtime、src/adapters/sqlite/connection；Mongo adapter端口接入
- 退出条件：LIF基础、owner/borrowed、单连接/内存/只读/排队/取消关闭、旧兼容属性；P02/P06，E02/E03/E04；root类型不引用缺失optional包
- 验证层/恢复策略：E02, E03, E04

### W08 — 存储、codec与迁移 / N+Q；损坏/回退

- 状态：NOT_STARTED
- 依赖：W07
- 实施文件集：W07；新增sqlite/storage、codec、identity、migrations、capture及query/write基础切片；复用W04 observer；共享错误
- 退出条件：先交付真实公共collection.insertOne/findOne纵向切片：document/table、_id/字段相等、缺失/null/undefined/typed值、原返回/错误；本项无session，使用14.2手工表与独立原生SQL oracle核映射/codec。单源SQL/事务组合在W09/W10完成MAP-01/02/SQL-07的B02全部条件；14.1非默认池完整业务例归W22，不作为W08退出前提。再完成MAP/VAL基础，immutable event old/new presence与mapping descriptor；UUID+真实file identity、clone拒绝、未知格式拒绝；P04/P06/P09基础，E03/E04
- 验证层/恢复策略：E03, E04

### W09 — SQL与事务 / Q+R；注入/未知提交

- 状态：NOT_STARTED
- 依赖：W07, W08
- 实施文件集：W07/W08；新增sqlite/sql(parser/authorizer/prepare/script)、transaction及src/capabilities/transaction桥接、相关types
- 退出条件：绑定/多余缺失参数、CTE/DDL/PRAGMA、prepared重编译、atomic脚本/savepoint、outcome/receipt、cancel迟到不误伤下一操作；P02/P03/P05、E03/E04；与W08公共切片完成单源session+SQL混用，W10集成核验，MAP-01/02/SQL-07保持B02完整；Model/缓存组合留后续
- 验证层/恢复策略：E03, E04

### W10 — 共享测试与文档工具 / T+D；自证/漏跑

- 状态：NOT_STARTED
- 依赖：W06, W07, W08, W09
- 实施文件集：W06—09；test/contracts、test/unit/sqlite、test/integration/sqlite、test/fault/sqlite、test/types，test/run-tests.cjs与compile-tests、config/capabilities、scripts/validation/check-capabilities.cjs/check-capability-evidence.cjs、docs双语模板与website/rspress.config.ts、website/scripts及现有站点检查器的生成/版本守卫接线
- 退出条件：E02—05 runner接线和坏fixture真实失败；公共简单业务双库；独立原生三向oracle、第三库fixture、snippet内容/上下文/版本ref检查；不改写旧Mongo期望掩盖回归
- 验证层/恢复策略：E02, E03, E04, E05

### X05 — src/adapters/postgresql/{connection,catalog,mapping,codec,sql};types/postgresql.d.ts;test/postgresql

- 状态：NOT_STARTED
- 依赖：X02, X04
- 实施文件集：src/adapters/postgresql/{connection,catalog,mapping,codec,sql};types/postgresql.d.ts;test/postgresql
- 退出条件：有实际 table/document 表，独立 PG 第二客户端见唯一键与 native codec；断言同租约 rollback、close、owned/borrowed。
- 验证层/恢复策略：E02, E03 / 连接 lease 弃用和 replay 温和关闭；目标实验回滚，仅恢复候选变更。

### X06 — src/adapters/mysql/{connection,catalog,mapping,codec,sql};types/mysql.d.ts;test/mysql

- 状态：IN_PROGRESS
- 依赖：X03, X04
- 实施文件集：src/adapters/mysql/{connection,catalog,mapping,codec,sql};types/mysql.d.ts;test/mysql
- 退出条件：同一连接回滚及 ID/Decimal/rowMode，真实 InnoDB 读回，最小权角色错误与借用返回。
- 验证层/恢复策略：E02, E03 / 取消会话并二次查状态；重置实验 DB，保留断链前后记录。

### X07 — src/entry/{runtime-core,runtime-options-validation,runtime-capability-factories,runtime-db-facade}.ts;src/core/runtime;types;package/构建配置

- 状态：IN_PROGRESS
- 依赖：X05, X06, W10
- 实施文件集：src/entry/{runtime-core,runtime-options-validation,runtime-capability-factories,runtime-db-facade}.ts;src/core/runtime;types;package/构建配置
- 退出条件：四库同一业务函数，选真实部署逐端入写；坏 type 零 I/O，Mongo 省 type 旧池特例，跨源 scope 与别名、CJS/ESM/类型可执行。用切片锁接口。 同步 raw 预认证真实独立句柄，立即拒绝缺资源/只读不合和旧世代，不返回 Promise。借用、归还及 raw close 不关闭业务事务租约分别验证。
- 验证层/恢复策略：E02, E06 / 单写者整合，恢复原导出布局并证明缺 SQL optional 仍正常。

## B03

### W11 — 条件与结果 / Q；类型/NULL

- 状态：NOT_STARTED
- 依赖：W08, W09, W10, X07
- 实施文件集：W08—10；在W08真实insertOne/findOne切片上扩全src/adapters/sqlite/query、typed IR/evaluator，src/core/expression受影响公共逻辑
- 退出条件：QRY基础/原生query输入全域、projection/排序/identity/explain；错误和参数细分；E02/E03及原生oracle，全文地理挂W25
- 验证层/恢复策略：E02, E03

### W12 — 分页、流与队列 / Q+R；资源/稳定性

- 状态：NOT_STARTED
- 依赖：W11
- 实施文件集：W11；sqlite/query cursor/stream/bookmarks、src/capabilities/count-queue及兼容消费者
- 退出条件：PAG全部、QRY链/计数/背压、签名与source generation、total/流互斥；提前destroy/慢消费者无锁泄漏；E02/E03/E04
- 验证层/恢复策略：E02, E03, E04

### W13 — 写入完整语义 / Q；部分失败

- 状态：NOT_STARTED
- 依赖：W09, W11
- 实施文件集：W09/W11；在W08 insertOne切片上扩全src/adapters/sqlite/writes、mutation coordinator、batch/pipeline
- 退出条件：WRT全部基础，操作符/版本冲突/同值modifiedCount/UPSERT/批次回调；间接写计数与事件区分；E02/E03/P04；失效链挂W19
- 验证层/恢复策略：E02, E03

### W14 — 聚合与表达式 / Q；缺算子/溢出

- 状态：NOT_STARTED
- 依赖：W11, W12, W13
- 实施文件集：W11—13；sqlite/aggregate与src/core/expression、spill执行器
- 退出条件：113DSL与原生stage/expression/window/accumulator逐参数，lookup/union/graph/window/group/写阶段、64MiB结果/1GiB spill；E02/E03/E04，写治理挂W19—21，Search诊断挂W25
- 验证层/恢复策略：E02, E03, E04

### X08 — src/core/query;src/adapters/{postgresql,mysql}/{mapping,codec,compiler,queries,writes};test/contracts

- 状态：NOT_STARTED
- 依赖：X07
- 实施文件集：src/core/query;src/adapters/{postgresql,mysql}/{mapping,codec,compiler,queries,writes};test/contracts
- 退出条件：实际表/文档 CRUD、批写冲突与 matched/modified、组合键/NULL/missing/bigint/Decimal/JSON。覆盖每库真实写结果，不能用一个驱动返回伪造等价。
- 验证层/恢复策略：E02, E03, E04 / 关被测映射，保留失败暂态数据证据；库级隔离后恢复初始种子。

### X09 — src/adapters/{postgresql,mysql}/{sql,connection};src/core/runtime;src/capabilities/transaction;types/transaction.d.ts

- 状态：NOT_STARTED
- 依赖：X07, X08
- 实施文件集：src/adapters/{postgresql,mysql}/{sql,connection};src/core/runtime;src/capabilities/transaction;types/transaction.d.ts
- 退出条件：原生/受管 SQL、prepared/脚本、依赖及写策略、绑定元数据、取消、post/partial/unknown。先以 Mongo 复验挂起 B/终态 C 与会话 scope，同样代码跑四库。
- 验证层/恢复策略：E02, E03, E04, E07 / session 不确认复用时隔离丢弃；unknown 对账，保留业务效果及失败历史。

### X10 — src/core/query;src/adapters/{postgresql,mysql}/{compiler,queries};test/contracts/expressions

- 状态：NOT_STARTED
- 依赖：X08, X09
- 实施文件集：src/core/query;src/adapters/{postgresql,mysql}/{compiler,queries};test/contracts/expressions
- 退出条件：分页、排序、native 参数、流、聚合及 113 DSL 注册，每条 literal 使用锁定的 positive/negative oracle；预算和取消独立。
- 验证层/恢复策略：E02, E03, E04 / 结束流及临时溢写并校验回收；错误域以独立测试结果回溯。

## B04

### W15 — Model公共入口 / C+Q；规则绕过

- 状态：NOT_STARTED
- 依赖：W11, W12, W13, W14
- 实施文件集：W11—14；src/capabilities/model及entry/runtime-model、model types
- 退出条件：注册/实例隔离、schema-dsl/strict/default/hooks/soft-delete/version、自定义方法/文档入口；Model+Collection+SQL事务真实读己写；E02/E03，缓存及高级入口挂后批
- 验证层/恢复策略：E02, E03

### W16 — 关系与并发 / Q+R；竞态

- 状态：NOT_STARTED
- 依赖：W15
- 实施文件集：W15；model relations/populate、SQLite writer participation
- 退出条件：Q1：SQLite同源关系锁/事务保护及竞争反例；Mongo旧行为回归和已知count-before-delete限制明确，禁止暗增部署前提；VAL-03/MOD-07，E02/E03/E04
- 验证层/恢复策略：E02, E03, E04

### W17 — 索引与集合管理 / N+Q；外部DDL

- 状态：NOT_STARTED
- 依赖：W13, W14, W15, W16
- 实施文件集：W13—16；新增sqlite/management、indexes、maintenance；Model自动索引桥接
- 退出条件：unique/multikey/null/collation、TTL/capped/view/validator真实维护；hint/管理隔离、管理统计；P03/P09、E02/E03/E04；Search生命周期端口供W25
- 验证层/恢复策略：E02, E03, E04

### W18 — 类型与入口整合 / C+T；兼容

- 状态：NOT_STARTED
- 依赖：W15, W16, W17
- 实施文件集：W15—17；types/index及领域d.ts、entry/compat、exports/type tests
- 退出条件：SQL-04/TXN-01/MAP-07/SEC-01.index/QRY-08闭合；root/raw联合正确收窄；已支持入口不因Model移植被删；E01受影响guard/E02/E03/E06
- 验证层/恢复策略：E01, E02, E03, E06

### X11 — src/capabilities/model;src/adapters/{postgresql,mysql}/management;src/entry/runtime-model.ts;types/model*

- 状态：NOT_STARTED
- 依赖：X10, W18
- 实施文件集：src/capabilities/model;src/adapters/{postgresql,mysql}/management;src/entry/runtime-model.ts;types/model*
- 退出条件：关系并发、软删除/OCC、管理/TTL、索引、validator、legacy Model 错源和钩子错误真实结果。坏描述零注册/索引。
- 验证层/恢复策略：E02, E03, E04 / 撤下错误 pool 仅回收自有资源，清理由 fixture 逆序，保留各别名快照。

## B05

### W19 — 缓存一致性 / R；陈旧回填

- 状态：NOT_STARTED
- 依赖：W09, W13, W14, W18
- 实施文件集：W09/W13/W14/W18；src/capabilities/cache/function-cache/lock/saga、src/entry缓存兼容、sqlite依赖epoch/ticket
- 退出条件：L1/L2/Redis、事务屏障/同源别名/外部lag、聚合和trigger依赖；SQL脚本partial/unknown真实失效；E02/E03/E04/E07；外部/多池在W22—23闭合
- 验证层/恢复策略：E02, E03, E04, E07

### W20 — 写策略 / R；绕过

- 状态：NOT_STARTED
- 依赖：W13, W14, W17, W19
- 实施文件集：W13/W14/W17/W19；src/capabilities/write-path-policy、SQL authorizer/write intent
- 退出条件：精确入口×规则×上下文、warn/throw、不允许写零业务副作用；prepared重用重验，implicit trigger/aggregate写检查；E02/E03/E04；Files在W26闭合
- 验证层/恢复策略：E02, E03, E04

### W21 — 慢日志与同文件调度 / R；自等待/错误时点

- 状态：NOT_STARTED
- 依赖：W09, W19, W20
- 实施文件集：W09/W19/W20；src/capabilities/slow-query-log、SQLite存储/队列、共享执行context
- 退出条件：P05完整、LOG全部、SQL-01.log/SQL-05/06/TXN-05/08、Model hooks/soft-delete/populate缓存组合；同lease/savepoint/outcome、throw持久时点、绑定脱敏、close/flush；E02/E03/E04/E07
- 验证层/恢复策略：E02, E03, E04, E07

### X12 — src/capabilities/{cache,function-cache};src/entry/runtime-cache-normalizer.ts;src/core/runtime;test/contracts/cache

- 状态：NOT_STARTED
- 依赖：X09, X11, W19
- 实施文件集：src/capabilities/{cache,function-cache};src/entry/runtime-cache-normalizer.ts;src/core/runtime;test/contracts/cache
- 退出条件：L1/L2、namespace/epoch、Redis 真两实例、角色/映射隔离、事务失效、D08 双向迁移和迟到回填阻断。
- 验证层/恢复策略：E02, E04, E07 / 关闭测试 namespace 命中后按业务回填，不清理共享 Redis 其他域。

### X13 — src/capabilities/{slow-query-log,write-path-policy,lock,saga};src/adapters/{postgresql,mysql}/management;test/contracts

- 状态：NOT_STARTED
- 依赖：X12, W21
- 实施文件集：src/capabilities/{slow-query-log,write-path-policy,lock,saga};src/adapters/{postgresql,mysql}/management;test/contracts
- 退出条件：prepared 授权重验、间接原子性、日志时机/cause 与脱敏、慢日志保存点、失租旧 owner、锁和 Saga。
- 验证层/恢复策略：E02, E04, E07 / 隔离已提交与失败日志，回收真实自有订阅和租约；必要时按对账重跑。

## B06

### W22 — 池与身份 / R；跨源串用

- 状态：NOT_STARTED
- 依赖：W07, W08, W09, W19, W20, W21
- 实施文件集：W07—09/W19—21；src/capabilities/pool、runtime-health/compat、sqlite/connection
- 退出条件：使用契约14.1非默认池业务例完整执行；POO全部、重连初始化、跨池session拒绝、lease独占、同源失效与异源隔离；E02/E03/E04/E07；LIF-07/TXN-03.pool/CAC-04.pool
- 验证层/恢复策略：E02, E03, E04, E07

### W23 — Watch与捕获运行 / N+R；丢事件/旧世代

- 状态：NOT_STARTED
- 依赖：W08, W17, W22
- 实施文件集：W08/W17/W22；sqlite/changes、Watch返回协议、维护worker
- 退出条件：持久token/保留窗口/外部DDL探测、旧token拒绝、presence不可变、内部表不递归、外部标准/配套客户端真写；P04/P06/P09、E02/E03/E04；MAP-05/08/IDX-06/CAC-07闭合
- 验证层/恢复策略：E02, E03, E04

### W24 — Sync四方向 / R；去重/回环

- 状态：NOT_STARTED
- 依赖：W23, W19, W20, W21
- 实施文件集：W23/W19—21；src/capabilities/sync、Mongo公开commandStarted origin sidecar桥接
- 退出条件：SQLite↔Mongo及各自同库、初启窗口/多目标/checkpoint；root因果与实际event去重分域，自定义keyBuilder、apply→mark窗口；启用origin的Mongo事务/monitorCommands条件，失败预检；P07完整Sync、E02/E03/E04/E07
- 验证层/恢复策略：E02, E03, E04, E07

### X14 — src/capabilities/pool;src/entry/{runtime-core,runtime-health,runtime-model}.ts;src/adapters/{postgresql,mysql}/connection

- 状态：NOT_STARTED
- 依赖：X07, X09, X13, W22
- 实施文件集：src/capabilities/pool;src/entry/{runtime-core,runtime-health,runtime-model}.ts;src/adapters/{postgresql,mysql}/connection
- 退出条件：跨物理池同名反例、撤下重建后旧 Model、归还和 on/off/health、错误用户源、取消后不错误复用。
- 验证层/恢复策略：E02, E04, E07 / 失联连接分开做退役对账，保留借用物理资源。

### X15 — src/adapters/{postgresql,mysql}/changes;src/core/runtime;src/capabilities/cache;test/fixtures/four-backends/capture

- 状态：NOT_STARTED
- 依赖：X02, X03, X14, W23
- 实施文件集：src/adapters/{postgresql,mysql}/changes;src/core/runtime;src/capabilities/cache;test/fixtures/four-backends/capture
- 退出条件：真正 Watch、业务/复制权限分开，D07 资源/争用/链原因与阶段，真实源/日志/有效位点/独立缓存。PG/MY 各自发生点及 Q2/旧 Mongo 对照按 03。
- 验证层/恢复策略：E03, E04, E07 / 安全关闭自有连接，按真实所有权保留槽/日志。断链时暂停命中，不伪造重基线。

### X16 — src/capabilities/sync;src/adapters/{postgresql,mysql}/{changes,writes};types/sync.d.ts;test/contracts/directions/sync

- 状态：NOT_STARTED
- 依赖：X15, W24
- 实施文件集：src/capabilities/sync;src/adapters/{postgresql,mysql}/{changes,writes};types/sync.d.ts;test/contracts/directions/sync
- 退出条件：16 方向与异构目标，先增量后显式 snapshot，112 快照恢复、D06 真实 file/Redis 与 D10 各源容量，origin 与目标 markers 同域证明。
- 验证层/恢复策略：E02, E04, E07 / 持久 T0 安全重开；有部分应用的目标先按业务与 marker 对账，不盲清除。

## B07

### W25 — 扩展与 Search / N+Q；假等价/耐久

- 状态：NOT_STARTED
- 依赖：W05, W14, W17, W23
- 实施文件集：W05/W14/W17/W23；sqlite/extensions/search-indexes、native依赖构建、Search统一端口与类型
- 退出条件：真实FTS/向量/地理/JS/regex/collation全输入域；同DB staging快照短事务/持续写追赶/段BLOB原子manifest、所有ready/builder/recovery水位GC；P08/P09完整、E02/E03/E04/E08；capture off不关闭Search自己的delta
- 验证层/恢复策略：E02, E03, E04, E08

### W26 — Files全入口 / R；发布丢失/损坏

- 状态：NOT_STARTED
- 依赖：W13, W20, W21, W24
- 实施文件集：W13/W20/W21/W24；src/capabilities/gridfs存储端口、SQLite chunks/files/upload/receipt
- 退出条件：14方法/Readable/背压/range/sha256/续传/终结竞争/重启；7d receipt、cleanup失败不撤销成功、同事务metadata+event；P07/P09 Files、E02/E03/E04/E07；FIL及POL-01闭合
- 验证层/恢复策略：E02, E03, E04, E07

### W27 — DataTasks与CLI / R+N；失租/恢复

- 状态：NOT_STARTED
- 依赖：W16, W21, W24, W25, W26
- 实施文件集：W16/W21/W24—26；src/capabilities/data-tasks、src/cli、sqlite fencedWrite/backup/restore
- 退出条件：4任务方法、CLI preview/apply/restore/批准四hash、四方向、SQLite lease/business/receipt原子防旧owner新提交；Mongo Q1既有弱边界保留；P07/P09完整，E02/E03/E04/E07/E09
- 验证层/恢复策略：E02, E03, E04, E07, E09

### W28 — 跨批语义收口 / C+T；遗漏

- 状态：NOT_STARTED
- 依赖：W25, W26, W27
- 实施文件集：W25—27；既有模块必要修复及全类型/文档/示例
- 退出条件：LIF-05/08、VAL-04/05/07、QRY-01、AGG-05、MOD-08、POL-01、TXN-09、SEC-03及追踪表completeBatch=B07全部闭合；E02—09，close/大值/原生界限反向审查
- 验证层/恢复策略：E02, E03, E04, E05, E06, E07, E08, E09

### X17 — src/adapters/{postgresql,mysql}/search-indexes;src/capabilities/search;types/search-index.d.ts;test/contracts/search

- 状态：NOT_STARTED
- 依赖：X10, X11, X15, W25
- 实施文件集：src/adapters/{postgresql,mysql}/search-indexes;src/capabilities/search;types/search-index.d.ts;test/contracts/search
- 退出条件：11 对原生 profile 精确异常与四库比较，真实结果、组件缺失、quantized BSON、新状态不同等待、真实世代和断线恢复。
- 验证层/恢复策略：E02, E04, E08 / 保留在用 generation 及提交前证据，清理仅失败临时索引及资源。

### X18 — src/capabilities/gridfs;src/adapters/{postgresql,mysql}/files;types/gridfs.d.ts;test/contracts/files

- 状态：NOT_STARTED
- 依赖：X02, X03, X13, X16, W26
- 实施文件集：src/capabilities/gridfs;src/adapters/{postgresql,mysql}/files;types/gridfs.d.ts;test/contracts/files
- 退出条件：14 个 File 方法，流、背压、两动作竞争、七天回执、回包丢失、D02 参数及策略分类、已提交发布只触发一次。
- 验证层/恢复策略：E02, E04, E07 / 未知发布先读真实 receipt/fileId/generation，不覆盖、删现存或重发。

### X19 — src/capabilities/data-tasks;src/adapters/{postgresql,mysql}/tasks;src/cli;types/data-tasks.d.ts;test/contracts/directions/data-tasks

- 状态：NOT_STARTED
- 依赖：X02, X03, X16, X17, X18, W27
- 实施文件集：src/capabilities/data-tasks;src/adapters/{postgresql,mysql}/tasks;src/cli;types/data-tasks.d.ts;test/contracts/directions/data-tasks
- 退出条件：16 方向和四方法/CLI，批准重验窗口、事务和例外管理 DDL、失租、CAS、备份恢复及真实输出 ENOENT 或等价故障。
- 验证层/恢复策略：E02, E04, E07, E09 / 旧/新 owner 已受理动作分开清点，备份与批准保留。写入结果未证时禁止靠重跑猜测。

## B08

### X20 — package.json;构建、config、CI 和 scripts/validation/run-four-backend-contracts.cjs 与 scripts/validation/verify-four-backend-acceptance.cjs;docs/{en,zh};examples;types

- 状态：NOT_STARTED
- 依赖：X17, X18, X19, W28
- 实施文件集：package.json;构建、config、CI 和 scripts/validation/run-four-backend-contracts.cjs 与 scripts/validation/verify-four-backend-acceptance.cjs;docs/{en,zh};examples;types
- 退出条件：生成单一完整候选、档案清单与证据接线，最终整体验收在 W30–W32 实际执行。
- 验证层/恢复策略：E05, E06, E10, E12 / 恢复最后可重复候选，A06/A07证据只按相关新 hash 复验。

### W29 — 集成候选 / C+T；版本混用

- 状态：NOT_STARTED
- 依赖：W28, X20
- 实施文件集：W28；package/build/CI、所有测试接线/coverage、交付文件清单与候选manifest
- 退出条件：A05出口：B01—07增量实现/验证及审查通过；登记源码/锁文件/构建/包hash，冻结A06验证方案，不要求A06先完成
- 验证层/恢复策略：E12

### W30 — 全量合同与故障 / T；未测算过

- 状态：NOT_STARTED
- 依赖：W29
- 实施文件集：W29；只在缺陷时返回所属A05写集
- 退出条件：A06：E01—09中适用必做链、COM-01—04、COM-05技术子条件、P01—09及P10测试/工具子条件、原Mongo全部回归；全部方法/字段/原生输入的运行时责任有实际报告。DOC读者/页面交付及COM-05最终汇总显式待W32，不提前通过父场景
- 验证层/恢复策略：E01, E02, E03, E04, E05, E06, E07, E08, E09

### W31 — 平台/包/性能 / T+N；安装伪证

- 状态：NOT_STARTED
- 依赖：W29
- 实施文件集：W29；平台runner/真实pack/registry、性能fixture
- 退出条件：A06：E06/E10/E11及E12 --stage=technical；20格基本消费、每OS关键风险、真实optional缺失/离线/外部复杂writer、预算/许可、Node18运行保留；DOC-18的包执行子条件可验证，页面/读者证据待W32；fullfault代表版本见第6节 W31 只提交本项平台、安装、性能和工具证据。W30 与 W31 均完成后才运行 E12 technical 全局聚合。
- 验证层/恢复策略：E06, E10, E11, E12

### W32 — 文档与交付 / D+T；读者误判

- 状态：NOT_STARTED
- 依赖：W30, W31
- 实施文件集：W30/W31；docs/zh、docs/en、website/rspress.config.ts、website/theme、website/scripts、website/package*.json及site-budget.json、README*、MIGRATION/CHANGELOG/SECURITY/支持矩阵及site候选
- 退出条件：A07：E05、npm --prefix website run verify、E12 --stage=final及DOC18全量，真实包示例、中英文/移动读者任务、旧链接/stable/next、全入口一致；在本项首次汇总原 176 父场景作为继承子集，另闭合全部 256/457 累计矩阵及冻结公开、参数、原生、32 方向和文档义务，不反过来要求W30/W31先获得本项证据；交付清单审查和最终人工整体验收。发布另需真实授权
- 验证层/恢复策略：E05, E12

