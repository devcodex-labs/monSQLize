# 本机安装批准

本页说明四库开发候选，不表示四库已完成整体验收，也不代表早期已发布版本具备这些能力。业务方法继续使用同一套 `MonSQLize` API，由 `type` 选择适配器。管理准备与业务配置分开。

## PostgreSQL 适用条件

普通 PostgreSQL 连接提供 connection-local 身份保证。显式批准的本机安装额外核对真实 Windows 服务端进程、程序映像、数据目录、原生系统身份及登记的来源对象。仅凭服务端返回的目录或相同连接串不能取得这项批准。

当前本机资格限 Windows x64、PostgreSQL 18.7 和匹配的受控 guard 模块。普通模式的受保护当前元数据路径也需要该模块，本机批准模式额外要求显式 OS 批准。空 schema 且无显式 mapping 的连接，或尚未访问受保护对象的 session，并非一律要求模块。管理员必须按模块部署说明显式安装、验证，并授予所需普通 marker 权限。`connect()` 与 CRUD 不会安装模块、加载服务端代码或授权角色。禁止部署所需模块的托管环境不能默认取得这些保证。

## MySQL 必要写保护条件

MySQL 开发候选的必要保护路径允许采用配套服务端原生组件，以验证同一实际业务连接上受保护对象的当前间接副作用。服务器必须允许安装匹配版本的组件，并维护其 ABI、分发与升级恢复；禁止安装且没有等价证明的托管环境不能无条件取得相关完整写保护。普通连接不会因此获得强物理身份。

开发中的配套组件已纳入 `packages/mysql-guard`，提供离线构建和管理员显式安装脚本。当前有限资格只覆盖一个精确的 Windows x64 MySQL 8.4.13 官方构建及固定元数据表 `__msq_scope_catalog`、`__msq_row_counters`，不代表完整适配器或通用 SQL 保护已完成。包内 README 记录精确输入散列、ABI 推导、调用协议、升级与恢复条件。`connect()` 和业务 CRUD 不会安装组件、加载服务端代码、授权或替换服务器。已证无业务写及无未审间接副作用的只读路径可独立验证；任意 SELECT、VIEW 或 routine 不因此自动获准。业务方法和 `type` 配置选择保持统一。

### MySQL raw 访问

符合条件的 SDK 自有可写来源会先预留一条独立 MySQL 连接，供 `db.raw()` 和 `collection.raw()` 同步取得。两个入口都会核对已配置的 raw 规则，因为表授权会影响已连接的账号，definer 对象也可能访问其他 schema。显式允许 raw 的规则按原有写路径策略判断。 [MySQL 权限变更](https://dev.mysql.com/doc/refman/8.4/en/privilege-changes.html)

## 显式准备与新业务进程

管理入口是 `monsqlize/administration`，同时支持 `require` 和 `import`，导出 `installLocalPostgreSQL`、`resumeLocalPostgreSQL`、`bootstrapLocalInstallations`。

```ts
import { installLocalPostgreSQL } from 'monsqlize/administration';

await installLocalPostgreSQL({
  endpoint: {
    host: '127.0.0.1', port: 5432, database: 'app', user: 'administrator',
    tls: { mode: 'disable' }
  },
  schema: 'app', businessRole: 'app_user',
  approvedDataDirectory: 'D:/PostgreSQL/data',
  approvedExecutable: 'D:/PostgreSQL/bin/postgres.exe',
  manifestPath: 'D:/app-approvals/postgresql.json',
  grantInstalledAuthorization: true,
  connectTimeoutMS: 30000
});
```

目录、schema、业务角色必须预先存在。管理连接须有本次显式准备所需权限。`grantInstalledAuthorization` 默认 `false`；显式设为 `true` 时额外授予独立的 installed-attestation marker。恢复时必须保持原规范化决定。

安装进程可以退出。在业务进程中：

```ts
import MonSQLize from 'monsqlize';
import { bootstrapLocalInstallations } from 'monsqlize/administration';

const db = new MonSQLize({
  type: 'postgresql', database: 'app',
  config: {
    schema: 'app',
    source: { endpoint: {
      host: '127.0.0.1', port: 5432, database: 'app', user: 'app_user',
      tls: { mode: 'disable' }
    } }
  }
});
await bootstrapLocalInstallations(db, {
  installations: [{ type: 'postgresql',
    manifestPath: 'D:/app-approvals/postgresql.json',
    scopes: [{ pool: null, database: 'app' }]
  }],
  timeoutMS: 30000
});
await db.connect();
await db.collection('items').insertOne({ _id: 'example', value: 1 });
await db.close();
```

`scopes.database` 是逻辑数据库别名；`pool: null` 指默认池。必须在准入前声明完整适用范围。Root 与 bootstrap 函数须来自同一个实装包、同一种模块格式。CJS Root 不能借用 ESM Root 的批准或事务 session。不会自动搜索用户级批准目录。

PostgreSQL 物理 database、user、schema、publication 保留引用后的空白和精确 UTF-8，当前合格名称上限 63 字节。显式声明的逻辑别名仍不得全空白。省略别名时，缺省作用域继续使用真实数据库名，包括空白；bootstrap scopes 和已有作用域选择器使用该精确名称。注入 Client 在准入时先观察实际名称再登记，选择器不能借此创建别名。构造配置与管理入口都拒绝以 `__msq_` 为保留前缀的受管 schema，大小写不能绕过。

## 参数与生命周期

安装和恢复必填 `endpoint`、`schema`、`businessRole`、`approvedDataDirectory`、`approvedExecutable`、`manifestPath`；恢复另需 `installationId`。可选 `signal` 必须是真实 `AbortSignal`。`connectTimeoutMS` 默认 10000，范围为整数 1..300000 毫秒，约束整个调用。

Bootstrap 必须传入真实 PostgreSQL Root 和非空 `installations`。每项必填 `type: 'postgresql'`、`manifestPath`、非空 `scopes`；每个 scope 必填 `pool`、`database`。可选 `timeoutMS` 的默认值和范围相同。最多 64 项安装、合计 256 个 scope。未知字段、Proxy 和访问器会被拒绝，不执行其代码。

完整验证后原子登记批准。显式 bootstrap 失败后不会静默退回普通模式。准入前，相同完整批准及 scope 集合可幂等重复；冲突替换被拒绝。首次准入开始即冻结初始化，即使随后连接失败。close 未完成的初始化会取消发布，该 Root 仍要求批准，不能重试 bootstrap 或以普通模式重连；新初始化须创建新的 Root。成功初始化的 Root 正常 close/reconnect 保留批准事实，重新连接仍重新核对实际来源。named pool、动态池准入及授权更新仍属本次完整需求的未完义务，不能因初始化冻结删出范围。

## 恢复、错误与保留文件

失败可含 `details.recovery.manifestPath`、`details.recovery.installationId`，用于定位原 intent，不授予权限。若进程退出前未返回错误，固定的 `<manifestPath>.pending` 日志包含定位材料。使用原参数和该 `installationId` 调用 `resumeLocalPostgreSQL`。不要修改 manifest/journal 来接管其他安装。

恢复先证明旧 owner、服务端会话锁已停止，再检查原生模块、OS 批准、角色 OID、源代际及已登记对象。已提交且完整匹配时保留原代际/OID。只有证明确实全部缺失，才允许新的 attempt/generation，并且先记录后 DDL。部分存在或冲突一律拒绝。已有最终 manifest 原字节不覆盖。

| 条件 | 结果 |
| --- | --- |
| 前 owner、连接或 I/O 仍活跃 | `INVALID_OPERATION`，reason 为 `INSTALLATION_BUSY` |
| 数据库已提交，最终文件发布失败 | `context.phase: 'post'`、`context.outcome: 'committed'`，显式恢复 |
| COMMIT 应答无法证明 | `context.phase: 'commit'`、`context.outcome: 'unknown'`，不盲目重建 |
| intent、计划或保留对象冲突 | `MAPPING_INVALID` 或 `MAPPING_STALE`，保留原材料 |
| guard 缺失、错版或无权限 | `EXTENSION_UNAVAILABLE` 及相应部署 reason |
| JSON 或 staging 容量耗尽 | `RESOURCE_LIMIT`，保材料并保持实际提交结果 |

事务结果已确认后连接再失效，仍保留已确认结果，同时隔离连接。来源认证使用只读 SQL 事务，因此认证后错误可报告 `post/committed`，并带 `details.authenticationTransaction: 'read-only'` 和 `details.sourceAdmission: 'not-admitted'`。这不表示安装或业务写入已提交，也不会返回可用来源。COMMIT 确认缺失仍报告 `commit/unknown`。

单份 JSON 上限 1MiB；同次调用累计实际 JSON 读取上限 16MiB，加一个溢出探针字节，包含保留 staging 校验。journal 最多 64 个完整版本。每个最终文件或 journal 版本各有八个固定 staging 名：`.tmp-000001` 至 `.tmp-000008`。完整精确匹配内容经验证后可复用；半写入、其他或冲突内容占槽保留。SDK 成功后也保留这些硬链，避免按路径删除时误删被替换文件。新建目录对象 DDL 前会检查容量。不支持不覆盖硬链发布的文件系统返回实际错误。

取消或超时不代表原生 I/O 已停止。错误上冻结的 `details.cleanupReceipt` 只提供 `id`、当前 `state`、`ownerClosed` 和保留的 `failures`，不包含恢复或来源能力。调用返回后清理仍可能 pending。owner、服务端锁或 I/O 活跃时不得删除保留文件。SDK 不自动清理整个目录。

这些管理保证不能替代未完成的 table、SQL、捕获或其他数据库验收。MySQL、PostgreSQL、SQLite 与 MongoDB 回归都属于本次同一个完整需求。MySQL 的准备条件及未来其他新增数据库适配器，都必须在统一配置和能力契约下逐库说明。
