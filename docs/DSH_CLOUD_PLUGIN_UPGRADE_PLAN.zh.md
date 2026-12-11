# DSH 云端插件升级计划

[English](DSH_CLOUD_PLUGIN_UPGRADE_PLAN.md) | 中文

状态：架构方向已批准。实施将分阶段进行，尚未开始仓库提取。

本计划将当前 DSH 云端集成从 DSH monorepo 中的 workspace 包升级为独立发布的插件。服务继续作为独立部署的 dsh-server 运行。DSH 应用保留通用插件加载、Remote 传输、UI slot 和 Desktop 插件生命周期 API。

## 目录

- [决策](#decision)
- [当前基线](#current-baseline)
- [目标架构](#target-architecture)
- [范围](#scope)
- [兼容性策略](#compatibility-policy)
- [升级阶段](#upgrade-phases)
- [技术迁移](#technical-migration)
- [安全与隔离](#security-and-isolation)
- [升级与回滚](#upgrade-and-rollback)
- [测试矩阵](#test-matrix)
- [可观测性](#observability)
- [风险登记](#risk-register)
- [发布检查清单](#release-checklist)
- [验收证据](#acceptance-evidence)
- [相关资料](#related-sources)

<a id="decision"></a>
## 决策

DSH 云端集成将以 `@deepseek-ai/dsh-cloud-plugin` 发布。当前的 `@deepseek-ai/dsh-cloud-server` 包保留一个发布周期，作为兼容别名。新安装使用插件名称，已有安装可以先通过别名更新，再切换到新包名。

`@dsh/server` 包继续作为服务端部署产物。它负责 Fastify 路由、OIDC 服务端配置、PostgreSQL、RustFS、Sandbox Worker、私有桌面服务、迁移、管理控制台和服务端 SDK。DSH 不会把服务进程或其基础设施依赖加载到 Desktop 或 Web 运行时中。

插件负责 DSH 侧的云端体验。它包含 Host 云端服务、OIDC 客户端流程、令牌传输、本地执行准入守卫、Client 面板、云端对话界面、Bot 展示、资源选择器、Desktop 凭据适配器和协议客户端。

协议将成为独立版本化的 `@dsh/cloud-contracts` 包。它包含从 OpenAPI 派生的类型、请求和响应解析器、错误码、能力记录以及协议版本。dsh-server 和插件都按各自声明的兼容版本使用这个包。

DSH 核心增加一个通用 Desktop 插件运行时。该运行时发现已安装的适配器，在 Desktop Host 生命周期中启动适配器，转发有界 IPC 消息，并在关闭或卸载插件时释放适配器。它不包含云端业务规则。

<a id="current-baseline"></a>
## 当前基线

云端功能已经具有类似插件的入口。`packages/cloud/server/src/index.ts` 导出 `apply(ctx)` 函数，通过 Cordis 注册 Host 和 Client 贡献，并使用现有 DSH slot 挂载云端 UI。`packages/cloud/server/src/client` 包含资源面板、云端对话、Bot 侧栏、模型设置、任务历史、对象浏览器、上传恢复和会话投影。

当前包仍作为 DSH workspace 包编译。`apps/desktop/package.json`、`packages/bundle/web-app/package.json` 和 `packages/api/remotes/package.json` 使用 `workspace:*` 依赖。Web bundle patch 直接引用 workspace 包。Desktop Host 代码直接从该包导入 `DesktopCloudOwner` 和 `serveDesktopCloud`。Desktop 凭据库实现仍位于 `apps/desktop/src/cloud-vault.ts`。

当前云端包还通过 workspace TypeScript 项目引用导入 DSH 包源码。这能保持源码测试速度，但会把插件发布节奏绑定到 DSH monorepo，也使外部插件无法针对干净安装的 DSH profile 进行验证。

当前运行时行为是本次升级的参考行为。云端登录使用 Host 持有的凭据和 PKCE。渲染器接收可安全展示的状态和有界业务结果。云端会话绑定服务端管理的 Sandbox、模型凭据、可选私有桌面以及可选的已发布 Bot revision。云端模式通过 Host 准入守卫阻断本地 Agent、工具、任务、终端、文件、浏览器和计算机操作。本地模式保持现有 DSH 行为。

<a id="target-architecture"></a>
## 目标架构

目标版本包含四个独立版本化的表面。

| 表面 | 负责人 | 内容 | 发布单元 |
| --- | --- | --- | --- |
| DSH 核心 | DSH | Cordis、Session、通用 Remote 传输、UI slot、通用 Desktop 插件运行时 | DSH 发布 |
| 云端协议契约 | 云平台 | OpenAPI 投影、有类型标记的 ID、错误、能力、协议版本 | `@dsh/cloud-contracts` |
| 云端插件 | 云平台 | Host 服务、Client UI、Desktop 适配器、云端协议客户端、本地准入守卫 | `@deepseek-ai/dsh-cloud-plugin` |
| 云端服务 | 云平台 | API、Worker、PostgreSQL、RustFS、私有桌面、控制台、迁移 | `@dsh/server` 部署 |

运行时流程是由 DSH 核心加载云端插件，插件注册 Host Remote 和 Client slot，Host 持有 OIDC 凭据，插件通过 Host 传输向 dsh-server 发送 HTTPS 请求。服务端随后授权租户和 Workspace，并向选定的远程资源派发工作。

DSH profile 包含云端插件的安装记录。Web 和 Desktop bundle 通过插件加载器使用已安装的包。profile 不会把 dsh-server 运行时依赖加入 DSH 进程。

插件包包含以下入口表面。

| 表面 | 入口 | 职责 |
| --- | --- | --- |
| Cordis Host | `./lib/index.js` | 注册 `dshCloud`、守卫、本地只读操作和生命周期清理 |
| Client | `./lib/client.js` | 注册云端面板、右侧栏标签、对话、编辑器栏、Bot 侧栏和设置区域 |
| Remote 声明 | `./lib/remote.js` | 导出类型化的 `dshCloud` Remote 命名空间 |
| Desktop 适配器 | `./lib/desktop-adapter.js` | 负责操作系统凭据存储、PKCE 回调状态、令牌轮换和有界 IPC |
| 协议客户端 | `@dsh/cloud-contracts` | 校验服务端响应和协议能力 |

DSH 核心只使用通用表面。它不会导入 `CloudPanel`、`DshCloudService`、`DesktopCloudOwner`、RustFS 类型或 dsh-server 路由名称。

<a id="scope"></a>
## 范围

本次升级包含以下工作。

- 从当前客户端和服务端表面提取协议类型和错误模型。
- 将云端 Host、Client、Remote 和 Desktop 适配器移动到独立插件仓库。
- 为 DSH 增加通用 Desktop 插件运行时和有界适配器接口。
- 通过插件发现或包元数据，替换 Desktop、API remotes 和 bundle manifest 中的直接云端导入。
- 将插件以 tarball 和 registry 包发布，并提供兼容性矩阵。
- 验证 Web、源码 Desktop、已安装的 Windows Desktop、本地模式、云端模式、退出登录、重新加载、插件卸载和回滚。
- 保持 dsh-server 部署及其数据库、Worker、RustFS 和桌面生命周期独立。

本次升级不包含以下工作。

- 替换 Fastify、PostgreSQL、RustFS、OIDC 或 Sandbox Worker。
- 将云端执行移动到 DSH Host 进程中。
- 让本地 DSH 工具或本地 Agent 实例与云端会话共享。
- 将云端文件、云端历史、云端凭据或私有 Bot 指令复制到本地存储。
- 修改云端会话绑定模型。
- 增加与插件边界无关的知识库、本体、记忆或存储产品功能。

<a id="compatibility-policy"></a>
## 兼容性策略

第一个外部插件版本使用协议版本 1，并保留当前服务端 API 路径。插件必须先调用 `/server-info`，再启用云端控件。它检查服务端 ID、协议版本、最低客户端版本、执行模式、本地回退策略和所需能力。

插件应用以下兼容性策略。

| 条件 | 插件行为 |
| --- | --- |
| 协议受支持 | 启用登录和云端资源 |
| 协议超出支持范围 | 显示升级消息，并明确本地执行策略 |
| 服务端报告云端执行已禁用 | 显示服务端能力状态，并保持云端操作不可用 |
| Worker 不可用 | 保留资源导航，并报告受影响的操作失败 |
| 缺少云端凭据 | 启动已配置的 OIDC 流程，或报告已存储会话状态 |
| 缺少云端插件 | DSH 按普通本地组合启动 |
| 插件卸载时撤销未确认 | 保持本地执行围栏，直到适配器确认清理完成 |

包兼容性使用 DSH 表面的 peer 范围，以及云端契约的精确协议主版本。插件在发布清单中记录 DSH 构建标识和协议版本。服务端在 `/server-info` 中记录兼容所需的最低协议和客户端版本。

旧包名 `@deepseek-ai/dsh-cloud-server` 作为转发包保留一个发布周期。它暴露相同的表面，并通过插件管理器输出迁移诊断。转发包不包含第二套实现。

<a id="upgrade-phases"></a>
## 升级阶段

各阶段按顺序执行。每个阶段都有交付物和退出条件，后续阶段不能替代前一阶段缺失的证据。

### U0. 冻结当前行为

记录当前 DSH 分支、dsh-server 版本、协议版本、插件包校验和、Worker 镜像、数据库迁移级别和已安装的 Desktop 构建。改变包位置前，记录当前 Web 和 Desktop 入口流程。

本阶段交付基线清单、当前 API 兼容性报告、当前云端插件归档和用户可见流程清单。退出条件要求云端插件测试、DSH Client 和 Host 类型检查以及现有 Web 冒烟流程通过。如果无法运行已安装的 Windows Desktop，还必须记录 Windows 验收缺口。

### U1. 提取云端协议契约

创建 `@dsh/cloud-contracts`，包含当前请求类型、响应解析器、有类型标记的资源 ID、错误码、能力记录和协议版本。从服务端路由 schema 生成 OpenAPI 投影，并与当前 Client 请求路径进行对比。

在消费者迁移期间，旧包导出保留为类型别名或转发导出。增加成功响应、格式错误响应、不支持的能力、过期 epoch、绑定 revision 不匹配和未知操作状态的契约测试。

退出条件要求 dsh-server API 测试使用新契约包，插件测试通过包导出使用该契约包，并且干净的包安装能够在无效响应进入 UI 状态前拒绝它。

### U2. 构建外部云端插件

创建独立仓库 `@deepseek-ai/dsh-cloud-plugin`。在保持公共包表面的前提下，移动当前 Host 和 Client 实现。保留现有云端 UI slot 和本地化字典。将 Desktop owner、传输、本地只读适配器和导出适配器置于插件 Desktop 入口之后。

插件仓库获得独立的 Host 和 Client TypeScript 项目、浏览器 fixture、Desktop 适配器测试、包构建、tarball 打包测试，以及针对 DSH fixture profile 的兼容性测试。源码导入使用 DSH 公共包导出和 peer 依赖。

退出条件要求打包后的插件能够加载到干净的 DSH profile，注册云端入口，并在插件移除时释放所有注册。

### U3. 增加通用 Desktop 插件运行时

增加由 DSH 拥有的 Desktop 运行时，通过包元数据发现插件适配器。运行时负责适配器启动顺序、有界 IPC 信封、请求取消、进程断开处理、插件重新加载围栏和适配器释放。

通用运行时接收适配器 ID、版本、启动函数、有界消息通道和释放函数。它不理解 OIDC、云端 origin、服务端会话、RustFS 或任何云端错误码。

退出条件要求使用伪适配器测试启动、重新加载、取消、格式错误消息、子进程断开、关闭和释放。没有安装云端适配器时，现有 Desktop 行为必须保持不变。

### U4. 替换 DSH 直接导入

将 `apps/desktop/src/host-process.ts` 中的直接云端导入替换为通用适配器发现。把云端凭据库实现移出 `apps/desktop/src/cloud-vault.ts`，由插件通过适配器上下文提供自己的 `DesktopStore` 实现。

将 `packages/api/remotes/src/client/index.ts` 中固定的云端 Remote 导入替换为插件 Remote 注册。Web bundle manifest 从 profile 解析已安装的插件包。Desktop 和 Web 包 manifest 将插件声明为可选 profile 能力或已安装插件，不再引用云端 workspace 源码。

退出条件是分别使用已打包插件和不安装插件构建 DSH。两种构建都必须启动。安装插件的构建暴露云端 UI，未安装插件的构建启动并运行本地模式，且不加载云端模块。

### U5. 执行双包迁移

同时发布新插件包和旧包名的转发别名。更新 profile catalog，优先使用新包名。让现有 `dsh-cloud-server` 安装通过别名继续可加载，并在诊断中记录解析出的包身份。

本阶段验证更新、降级、插件卸载、profile 重新加载、Web Host 重新加载、Desktop Host 重新加载和旧包缓存行为。同时验证旧插件从新服务端收到明确的协议兼容性响应。

退出条件要求完成从 tarball 的干净 profile 安装、registry 风格安装模拟、失败安装回滚以及从旧别名成功更新。

### U6. 验证完整云端流程

针对测试 dsh-server 部署运行云端流程。验证 OIDC 登录、租户和 Workspace 选择、Sandbox 分配、已停止 Sandbox 启动、模型凭据选择、云端 Bot 创建、云端会话创建、云端对话、任务轮询、文件操作、RustFS 上传、私有桌面控制、退出登录、令牌过期、网络暂停和本地模式恢复。

本阶段还验证活动会话中的云端插件重新加载。适配器必须隔离旧客户端，保留安全清理标记，并阻止过期响应修改新插件代次。

退出条件要求有 Web 和已安装 Windows Desktop 证据、完整契约测试集、插件包校验和、服务端兼容性报告，以及明确列出的未验证生产专属控制项。

### U7. 切换 profile

将受支持的 DSH profile 改为安装 `@deepseek-ai/dsh-cloud-plugin`。在所有消费者和测试 fixture 使用已打包插件产物后，从 DSH workspace 图中移除云端 workspace 包。在兼容周期内，继续从插件 registry 提供转发别名。

profile 切换包含发布说明、升级说明、包校验和、兼容性矩阵和回滚包。当协议范围兼容时，服务端发布仍可独立部署和回滚，无需重新安装 DSH。

退出条件要求完成全新的 profile 安装、从上一版 DSH 升级、回滚到上一版插件，以及仅本地 profile 运行。

### U8. 移除兼容别名

兼容周期结束后，发布最终的别名移除通知。更新文档、包目录、诊断信息和支持说明，统一使用 `@deepseek-ai/dsh-cloud-plugin`。

只有在安装遥测、支持记录和验收结果表明没有受支持的部署仍解析旧包名后，才能移除旧包名。此次移除是包级变更，不会改变云端会话数据或 dsh-server 资源。

<a id="technical-migration"></a>
## 技术迁移

### Host 和 Remote

将 `DshCloudService`、`CloudConnection`、`CloudApiError`、本地只读操作、本地 Bot 导出和兼容性检查移动到插件中。迁移期间保持 Remote 命名空间稳定，让 Client 和 Host 可以分别更新。

插件 Host 通过通用 DSH gateway 和工具扩展点注册守卫。它负责本地排空、云端 epoch、过期响应检查、任务回执索引和清理状态。通用运行时只控制插件生命周期和 IPC。

Remote 响应继续保持可安全展示。它不会返回 access token、refresh token、私钥材料、数据库凭据、RustFS 凭据、未明确请求的本地文件字节或不受限制的 Host 句柄。

### Client 和 UI slot

将 `CloudPanel`、`CloudChat`、`CloudSessionTimeline`、`CloudBotSidebar`、`CloudModels`、`CloudObjectBrowser`、`CloudTaskHistory`、上传恢复、会话事件投影、视图存储和本地化字典移动到插件仓库。

保持 slot ID 和资源语义稳定。插件注册右侧栏标签、主对话、编辑器栏、Bot 目录、设置区域、底部操作和资源面板。DSH 核心继续提供共享视觉原语和对话容器。

### Desktop 适配器

将 `DesktopCloudOwner`、`serveDesktopCloud`、OIDC discovery、令牌轮换、撤销跟踪和操作系统凭据存储适配器移动到插件。适配器从 DSH 接收 profile 路径、有界 IPC 通道、中止信号和通用日志记录器。

适配器使用带有 `ready`、`blocked` 和 `revocationPending` 状态的 profile journal。撤销失败或凭据清理失败时，继续保持本地执行围栏。插件卸载会关闭挂起请求并释放适配器，不会重放云端操作。

### API remotes 和 bundle 组合

DSH Remote 聚合器暴露通用插件贡献点。云端插件通过该贡献点提供生成的 `dshCloud` 命名空间。bundle patch 从 profile manifest 引用已安装插件的身份和版本。

Web Host 在启动时检查插件产物身份。Desktop bundle 在启动云端适配器前检查相同身份。包不匹配时报告插件兼容性失败，并提供恢复操作。

### dsh-server

服务端仓库继续拥有现有 API、Worker、控制台、部署和迁移职责。服务端发布 OpenAPI 文档和协议能力报告。它不会导入 DSH Client 组件，也不会加载云端插件包。

仅进行源码提取本身不需要数据库迁移。只有后续服务端版本改变服务端拥有的数据时才需要数据库迁移，该迁移仍由 dsh-server 发布流程负责。

<a id="security-and-isolation"></a>
## 安全与隔离

插件使用由 Host 拥有的传输。Client 渲染器通过 Remote 请求有界操作。Host 附加访问令牌，并在返回结果前校验当前云端 epoch。

云端模式继续阻断本地 Agent 步骤、本地工具、任务、终端、文件操作、浏览器操作、计算机操作，以及明确只读允许列表之外的本地 HTTP 路径。插件必须在包加载、插件重新加载、令牌过期、网络暂停和退出登录失败期间保持这一行为。

服务端继续执行租户、Workspace、角色、资源所有权、运行时状态、Bot revision、对象范围、配额和操作授权。客户端禁用控件只提供引导，服务端授权仍是执行许可的来源。

插件包以 SHA-256 校验和及包发布者身份记录分发。发布自动化校验 tarball 内容、包导出、生成的契约版本以及是否包含服务端基础设施依赖。profile 安装记录包名、版本、校验和和 DSH 构建标识。

<a id="upgrade-and-rollback"></a>
## 升级与回滚

升级会改变 DSH 包图和插件产物，但不会重写云端会话、Bot revision、Sandbox 文件、RustFS 对象或本地 Session 数据。

支持的更新顺序如下。

1. 检查 DSH 构建版本、已安装插件身份、插件校验和和服务端协议报告。
2. 确认活动云端操作已经结束，或可以通过操作 ID 查询到。
3. 将新插件包安装到 profile 暂存区中当前包的旁边。
4. 校验包导出、契约版本、DSH peer 范围和 Desktop 适配器元数据。
5. 通过正常插件生命周期重新加载 Host 和 Client。
6. 重新连接云端源，并重新读取 `/server-info`、`/me`、选定租户、Workspace、资源列表和活动会话绑定。
7. 只有新代次通过兼容性检查后，才恢复用户可见流程。

回滚顺序是恢复上一版插件产物和 profile manifest，重新加载 Host 和 Client，重新读取兼容性状态，并保持服务端操作不变。结果未知的操作通过原始操作 ID 对账。客户端不会在更新或回滚期间重新提交该操作。

服务端更新流程保持独立。如果服务端更新改变协议范围，先部署服务端并运行兼容性检查，再更新插件。如果必须回滚服务端，恢复到协议范围包含已安装插件的服务端版本。

<a id="test-matrix"></a>
## 测试矩阵

| 区域 | 必需检查 | 证据 |
| --- | --- | --- |
| 包 | 导出、peer 范围、tarball 内容、校验和、转发别名 | 打包测试和 manifest 报告 |
| Host | 登录、刷新、请求、退出登录、epoch、过期响应、本地排空 | Host 单元测试和协议 fixture |
| Client | 面板、对话、Bot、Sandbox、凭据、桌面、文件、上传、错误 | Client 测试和浏览器 fixture |
| Desktop | 操作系统凭据库、轮换、撤销、清理标记、IPC、重新加载、关闭 | Desktop 适配器测试和已安装构建运行记录 |
| DSH 集成 | 安装插件、未安装插件、profile 重新加载、包更新 | 干净 profile 冒烟测试 |
| 服务端 | `/server-info`、OpenAPI、授权、绑定、操作状态 | dsh-server 契约测试和集成测试 |
| Web | 登录、云端面板、右侧栏、对话、退出登录、本地模式 | 浏览器验收记录 |
| Windows | 安装、启动、PKCE 回调、云端对话、插件更新、回滚 | Windows Desktop 验收记录 |
| 恢复 | 网络丢失、令牌过期、服务端暂停、撤销失败、结果未知 | 故障矩阵和恢复报告 |
| 安全 | 渲染器无令牌、租户隔离、Workspace 隔离、包发布者身份和 tarball 校验和 | 安全测试报告 |

插件测试套件针对带有已打包产物的 DSH fixture profile 运行。workspace 源码解析只保留给插件开发和单元测试使用。发布条件必须执行已安装产物路径。

<a id="observability"></a>
## 可观测性

每次云端插件加载都记录包名、包版本、校验和、DSH 构建标识、协议版本和服务端身份，不记录令牌。登录、退出登录、协议拒绝、插件重新加载、适配器释放和本地执行围栏变化都会发出结构化诊断。

每个请求在协议提供时保留服务端操作 ID 或幂等键。结果未知时保留该引用，供显式对账使用。日志会脱敏 access token、refresh token、模型 API key、私有 Bot 指令、文件内容和预签名存储 URL。

插件管理器暴露已解析的插件包和兼容性结果。云端面板提供面向用户的恢复操作，用于处理协议不匹配、Worker 不可用、缺少 Sandbox、认证过期和清理未确认。

<a id="risk-register"></a>
## 风险登记

| 风险 | 影响 | 缓解措施 | 发布条件 |
| --- | --- | --- | --- |
| DSH peer API 漂移 | 插件加载失败或丢失 UI 贡献 | peer 范围、fixture profile、公共扩展契约 | 干净 profile 加载 |
| Desktop 适配器生命周期不匹配 | 令牌或本地执行围栏处于不安全状态 | 通用运行时、代次围栏、适配器测试、故障日志 | 撤销和卸载测试 |
| Remote 契约不匹配 | 云端控件显示过期或无效状态 | 生成契约、`/server-info`、严格响应解析 | 协议矩阵 |
| 包缓存解析到旧产物 | 用户看到旧 UI 或旧行为 | 校验和、包身份诊断、干净 profile 测试 | 产物身份检查 |
| 服务端和插件版本错位 | 请求失败或功能不可用 | 协议范围、分阶段更新顺序、回滚矩阵 | 跨版本测试 |
| 过早移除别名 | 现有 profile 无法更新 | 一个周期的转发别名和安装遥测 | 别名使用审查 |
| 操作执行期间卸载插件 | 用户失去对操作进行对账的能力 | 保留操作 ID、中止本地查看器、绝不重放 | 重新加载和未知结果测试 |
| 渲染器收到敏感状态 | 凭据暴露 | 仅由 Host 处理令牌，以及有界 Remote 值 | 渲染器检查测试 |

<a id="release-checklist"></a>
## 发布检查清单

首次发布外部插件前，完成以下每一项。

- 契约包具有版本、变更日志条目、生成的 OpenAPI 投影和兼容性测试。
- 插件包具有独立的 Host、Client、Desktop 和 Remote 入口导出。
- 插件包不包含对 DSH 私有源码路径的导入。
- 插件包不包含 PostgreSQL、RustFS 服务端凭据、Docker、Worker 或服务进程依赖。
- DSH 能够从已打包产物安装插件并启动。
- DSH 在未安装插件时能够启动并执行现有本地流程。
- Desktop 适配器测试覆盖令牌轮换、撤销失败、清理标记、重新加载和关闭。
- Web 和已安装 Windows Desktop 的验收记录已经存在。
- 服务端兼容性报告与插件兼容性矩阵一致。
- 旧包别名解析到新实现，并带有移除通知。
- 已记录 tarball 内容、SHA-256 校验和、包发布者身份和包导出。
- 已在一次性 profile 上执行升级和回滚说明。
- 除非存在服务端拥有的 schema 变更，否则不能声称源码提取需要数据库迁移。

<a id="acceptance-evidence"></a>
## 验收证据

当评审人可以从全新 profile 重现以下结果时，升级才算完成。

1. 安装云端插件包，不将 dsh-server 服务包安装到 DSH 中。
2. 在加载插件的情况下启动 DSH Web 和 Desktop。
3. 确认 DSH 云端入口、右侧栏资源标签、云端对话、Bot 侧栏和设置区域都通过插件注册加载。
4. 登录测试 dsh-server，并创建绑定到就绪 Sandbox 和模型凭据的云端会话。
5. 发送云端提示词，并观察服务端拥有的操作及其响应。
6. 关闭并重新打开面板，重新加载插件，并在不重放原操作的情况下对账原始操作。
7. 退出登录，并确认只有在清理和撤销得到确认后，本地 DSH 执行才恢复。
8. 移除插件，并确认 DSH 以本地模式启动且没有加载云端模块。
9. 安装上一版插件产物，并确认回滚恢复上一版兼容行为。

证据集包括已打包插件校验和、干净 profile manifest、协议报告、Host 和 Client 测试结果、Web 记录、Windows 记录、回滚记录，以及明确标记为未验证的平台或生产控制项。

<a id="related-sources"></a>
## 相关资料

- [云端插件包](../packages/cloud/server/README.zh.md)
- [云端客户端集成指南](https://github.com/alayai/dsh-server/blob/main/docs/DSH_CLIENT_INTEGRATION.md)
- [云端原生集成报告](https://github.com/alayai/dsh-server/blob/main/docs/DSH_NATIVE_INTEGRATION_REPORT.md)
- [云端插件与 Bot 集成计划](https://github.com/alayai/dsh-server/blob/main/docs/DSH_CLOUD_PLUGIN_AND_BOT_INTEGRATION_PLAN.md)
- [DSH 服务端包](https://github.com/alayai/dsh-server/blob/main/README.md)
- [DSH 服务端包清单](https://github.com/alayai/dsh-server/blob/main/package.json)
